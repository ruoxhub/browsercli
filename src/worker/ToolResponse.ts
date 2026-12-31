/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import {appendFileSync, mkdirSync} from 'node:fs';
import {mkdir, writeFile} from 'node:fs/promises';
import path from 'node:path';

import {
  SessionConfig,
  type ResolvedToolResultRecordingConfig,
} from '../config/SessionConfig.js';
import {formatCollectorEnvelope} from '../formatters/collectorFormatter.js';
import {formatConsoleEnvelope} from '../formatters/consoleFormatter.js';
import {formatDebuggerEnvelope} from '../formatters/debuggerFormatter.js';
import {buildToolEnvelope} from '../formatters/envelopeFormatter.js';
import {
  formatHookDataEnvelope,
  formatHookEnvelope,
} from '../formatters/hookFormatter.js';
import {formatNetworkEnvelope} from '../formatters/networkFormatter.js';
import {
  formatSnapshotDelta,
  formatSnapshotInline,
  formatSnapshotSavedFile,
} from '../formatters/snapshotFormatter.js';
import {formatWasmEnvelope} from '../formatters/wasmFormatter.js';
import {formatScreencastStopEnvelope} from '../formatters/ScreencastFormatter.js';
import {
  formatWebSocketAnalysisEnvelope,
  formatWebSocketConnectionsEnvelope,
  formatWebSocketMessageEnvelope,
  formatWebSocketMessagesEnvelope,
} from '../formatters/websocketFormatter.js';
import type {WaitForEventsResult} from '../modules/browser/WaitForHelper.js';
import type {
  AnalyzeWebSocketMessagesData,
  GetWebSocketMessageData,
  GetWebSocketMessagesData,
  NetworkMethodResult,
} from '../modules/network/NetworkTypes.js';
import {
  buildObservation,
  type ObservationPayload,
} from '../modules/observation/actionObservation.js';
import type {TextSnapshotResult} from '../modules/snapshot/PageSnapshotManager.js';
import type {ReadbackWarning} from '../modules/snapshot/readback.js';
import type {ConsoleMessage, Page} from '../third_party/index.js';
import type {
  ImageContentData,
  ObservationAttachOptions,
  Response,
  ResponseIntent,
  SnapshotParams,
} from '../tools/ToolDefinition.js';
import {enforceDirectoryQuota} from '../utils/artifactQuota.js';
import {
  ArtifactStorage,
  type ArtifactStorageConfig,
} from '../utils/ArtifactStorage.js';
import type {ToolError} from '../utils/errors.js';
import {validateOutputPath} from '../utils/fsSafe.js';
import {logger} from '../utils/logger.js';
import {safeStringify} from '../utils/safeJson.js';

import type {BrowserPage} from './BrowserPage.js';
import type {SessionContext, ToolTabContext} from './SessionContext.js';

const MAX_CONSECUTIVE_REPEATS = 3;

export function materializeResponseIntent(
  intent: ResponseIntent,
): Record<string, unknown> {
  switch (intent.kind) {
    case 'screencast':
      return intent.payload;
    case 'network':
      return formatNetworkEnvelope(intent) as unknown as Record<
        string,
        unknown
      >;
    case 'websocket':
      switch (intent.tooltype) {
        case 'list_websocket_connections':
          return formatWebSocketConnectionsEnvelope(intent.result);
        case 'analyze_websocket_messages':
          return formatWebSocketAnalysisEnvelope(
            intent.result as NetworkMethodResult<AnalyzeWebSocketMessagesData>,
          );
        case 'get_websocket_messages':
          return formatWebSocketMessagesEnvelope(
            intent.result as NetworkMethodResult<GetWebSocketMessagesData>,
            intent.rawFrames,
            intent.filteredIndices,
          );
        case 'get_websocket_message':
          return formatWebSocketMessageEnvelope(
            intent.result as NetworkMethodResult<GetWebSocketMessageData>,
            intent.rawFrame,
          );
      }
      break;
    case 'console':
      return formatConsoleEnvelope(intent) as unknown as Record<
        string,
        unknown
      >;
    case 'collector':
      return formatCollectorEnvelope(intent) as unknown as Record<
        string,
        unknown
      >;
    case 'wasm':
      return formatWasmEnvelope(intent) as unknown as Record<string, unknown>;
    case 'debugger':
      return formatDebuggerEnvelope(intent) as unknown as Record<
        string,
        unknown
      >;
    case 'hook':
      return formatHookEnvelope(intent) as unknown as Record<string, unknown>;
    case 'hook_data':
      return formatHookDataEnvelope(intent.payload) as unknown as Record<
        string,
        unknown
      >;
    case 'navigation':
    case 'script':
      return buildToolEnvelope(intent) as unknown as Record<string, unknown>;
  }
}

/**
 * ToolResponseAccumulator — DeclarativeResponse 统一物化器（ADR-0010）
 *
 * Tool handler 通过 `emit(intent)` 声明输出意图，或使用通用指令
 * （includeSnapshot / setIncludePages / setListExtensions / attachImage /
 * attachWaitForResult / includeConsoleErrorsFrom），由 materialize() / toJSON()
 * 统一经 src/formatters/* 物化为单一真值 structuredContent。
 */
export class ToolResponseAccumulator implements Response {
  private readonly intents: ResponseIntent[] = [];
  private intentsMaterialized = false;
  private structuredContent: unknown = null;
  private includePages = false;
  private includeExtensions = false;
  private readonly images: ImageContentData[] = [];
  private snapshotParams?: SnapshotParams;
  private waitForResult?: WaitForEventsResult;
  private observationOptions?: ObservationAttachOptions;
  private readbackWarnings: ReadbackWarning[] = [];
  private readonly capturedConsoleErrors: string[] = [];
  private readonly cleanupCallbacks: Array<() => void> = [];

  emit(intent: ResponseIntent): void {
    this.intents.push(intent);
    this.intentsMaterialized = false;
  }

  private flushIntents(): void {
    if (this.intentsMaterialized || this.intents.length === 0) {
      return;
    }
    const lastIntent = this.intents[this.intents.length - 1]!;
    this.structuredContent = materializeResponseIntent(lastIntent);
    this.intentsMaterialized = true;
  }

  setStructuredContent(content: unknown): void {
    this.structuredContent = content;
    this.intents.length = 0;
    this.intentsMaterialized = true;
  }

  getStructuredContent(): unknown {
    this.flushIntents();
    return this.structuredContent;
  }

  getAttachedImages(): readonly ImageContentData[] {
    return this.images;
  }

  setIncludePages(value: boolean): void {
    this.includePages = value;
  }

  setListExtensions(): void {
    this.includeExtensions = true;
  }

  includeSnapshot(params?: SnapshotParams): void {
    this.snapshotParams = params ?? {};
  }

  getSnapshotRequest(): SnapshotParams | undefined {
    return this.snapshotParams;
  }

  attachWaitForResult(result: WaitForEventsResult): void {
    this.waitForResult = result;
  }

  attachObservation(options?: ObservationAttachOptions): void {
    this.observationOptions = options ?? {};
  }

  getObservationRequest(): ObservationAttachOptions | undefined {
    return this.observationOptions;
  }

  attachReadbackWarnings(warnings: ReadbackWarning[]): void {
    if (warnings.length > 0) this.readbackWarnings.push(...warnings);
  }

  getReadbackWarnings(): readonly ReadbackWarning[] {
    return this.readbackWarnings;
  }

  /** 动作窗口内是否发生了主 frame 文档替换（回读判定用）。 */
  wasDocumentNavigated(): boolean {
    return this.waitForResult?.documentNavigated === true;
  }

  /** 已附加的等待结果（测试与诊断用；不属于 Response 公共契约）。 */
  getWaitForResult(): WaitForEventsResult | undefined {
    return this.waitForResult;
  }

  includeConsoleErrorsFrom(page: Page): void {
    if (!page || typeof page.on !== 'function') {
      return;
    }
    const onConsole = (msg: ConsoleMessage): void => {
      try {
        if (msg.type() === 'error') {
          this.capturedConsoleErrors.push(msg.text());
        }
      } catch {
        // 忽略已销毁消息读取异常
      }
    };
    const onPageError = (err: Error): void => {
      this.capturedConsoleErrors.push(err.message || String(err));
    };
    page.on('console', onConsole);
    page.on('pageerror', onPageError);
    this.cleanupCallbacks.push(() => {
      page.off('console', onConsole);
      page.off('pageerror', onPageError);
    });
  }

  getCapturedConsoleErrors(): readonly string[] {
    return this.capturedConsoleErrors;
  }

  cleanupListeners(): void {
    for (const cb of this.cleanupCallbacks.splice(0)) {
      try {
        cb();
      } catch {
        // 忽略监听清理异常
      }
    }
  }

  attachImage(value: ImageContentData): void {
    this.images.push(value);
  }

  /**
   * 统一物化全部声明式响应指令（ADR-0010）：
   * 集中执行 intent 格式化与异步页面/会话数据采集，合并入单一真值 structuredContent。
   */
  async materialize(
    session: SessionContext,
    targetPage?: BrowserPage,
  ): Promise<void> {
    this.flushIntents();

    const hasEnrichment =
      Boolean(this.snapshotParams) ||
      Boolean(this.observationOptions) ||
      this.readbackWarnings.length > 0 ||
      Boolean(
        this.waitForResult && Object.keys(this.waitForResult).length > 0,
      ) ||
      this.capturedConsoleErrors.length > 0 ||
      this.includePages ||
      this.includeExtensions;

    if (!hasEnrichment) {
      return;
    }
    const bp = targetPage ?? session.getSelectedBrowserPage() ?? undefined;

    const base: Record<string, unknown> =
      this.structuredContent &&
      typeof this.structuredContent === 'object' &&
      !Array.isArray(this.structuredContent)
        ? {...(this.structuredContent as Record<string, unknown>)}
        : this.structuredContent !== null
          ? {value: this.structuredContent}
          : {success: true};

    if (this.waitForResult && Object.keys(this.waitForResult).length > 0) {
      base.events = this.waitForResult;
    }

    if (this.capturedConsoleErrors.length > 0) {
      base.consoleErrors = [...this.capturedConsoleErrors];
    }

    // `includeSnapshot` 与 `--observe` 同时开启时只拍一次快照（共享同一个 revision），
    // 否则会连拍两次、烧掉两个 revision（每个页面只保留 3 个）。
    const sharedSnapshot = await this.captureSharedSnapshot(bp);

    if (this.observationOptions) {
      base.observation = await this.materializeObservation(
        this.observationOptions,
        bp,
        sharedSnapshot,
      );
    }

    if (this.readbackWarnings.length > 0) {
      base.warnings = this.readbackWarnings.map(warning => ({...warning}));
    }

    if (this.snapshotParams && bp) {
      const snapshot =
        sharedSnapshot ??
        (await bp.captureSnapshot({
          mode: this.snapshotParams.mode ?? 'ax',
          verbose: this.snapshotParams.verbose ?? false,
        }));
      base.snapshot = await this.materializeSnapshotPayload(snapshot);
    }

    if (this.includePages) {
      const pages = session.getPages();
      const selected = session.getSelectedPage();
      base.pages = pages.map(page => ({
        pageId: session.getPageId(page),
        url: typeof page.url === 'function' ? page.url() : '',
        selected: page === selected,
      }));
    }

    if (this.includeExtensions) {
      const extMap = await session.listExtensions();
      base.extensions = Array.from(extMap.values());
    }

    this.structuredContent = base;
  }

  /**
   * `--observe` 与 `includeSnapshot` 同时请求时共用的那一次快照捕获。
   *
   * 仅在两者都需要、且是 AX 模式（VOM 不支持 delta）时返回共享结果；
   * 捕获失败时返回 undefined，两个分支各自降级。
   */
  private async captureSharedSnapshot(
    bp: BrowserPage | undefined,
  ): Promise<TextSnapshotResult | undefined> {
    if (!bp) return undefined;
    if (!this.observationOptions || this.observationOptions.skipSnapshot) {
      return undefined;
    }
    if (!this.snapshotParams) return undefined;
    if ((this.snapshotParams.mode ?? 'ax') !== 'ax') return undefined;
    try {
      return await bp.captureSnapshot({
        mode: 'ax',
        verbose: this.snapshotParams.verbose ?? false,
        delta: true,
      });
    } catch {
      return undefined;
    }
  }

  /** 将快照落盘或内联物化为 structuredContent.snapshot。 */
  private async materializeSnapshotPayload(
    snapshot: TextSnapshotResult,
  ): Promise<unknown> {
    if (this.snapshotParams?.filePath) {
      const resolved = validateOutputPath(this.snapshotParams.filePath);
      await mkdir(path.dirname(resolved), {recursive: true});
      await writeFile(resolved, snapshot.formattedText, 'utf-8');
      return formatSnapshotSavedFile(snapshot, resolved).payload;
    }
    return formatSnapshotInline(snapshot).payload;
  }

  /**
   * 物化 observation：动作窗口的请求/页面错误汇总 + 相对最新 revision 的快照 delta。
   * 没有基线 revision 时 delta 为 `status=full, reason=no_baseline`；弹窗打开时跳过快照。
   */
  private async materializeObservation(
    options: ObservationAttachOptions,
    bp: BrowserPage | undefined,
    sharedSnapshot?: TextSnapshotResult,
  ): Promise<ObservationPayload> {
    const fromWait = this.waitForResult?.observation;
    const observation = buildObservation({
      waitedMs: fromWait?.waitedMs ?? 0,
      settled: fromWait?.settled ?? true,
      requests: fromWait?.requests ?? [],
      pending: fromWait?.pending ?? [],
      failed: fromWait?.failed ?? [],
      pageErrors: fromWait?.pageErrors ?? this.waitForResult?.pageErrors ?? [],
    });
    if (options.skipSnapshot || !bp) return observation;
    let snapshot = sharedSnapshot;
    if (!snapshot) {
      try {
        snapshot = await bp.captureSnapshot({delta: true});
      } catch {
        // 快照不可用（页面已关闭等）时仍汇报请求
        return observation;
      }
    }
    if (snapshot.delta) {
      observation.snapshot = formatSnapshotDelta(snapshot.delta).payload;
    }
    return observation;
  }

  toJSON({
    toolName,
    tabContext,
    consecutiveCount = 0,
  }: {
    toolName?: string;
    tabContext?: ToolTabContext;
    consecutiveCount?: number;
  } = {}): Record<string, unknown> {
    const content = this.getStructuredContent() ?? {};
    const result: Record<string, unknown> = {
      structuredContent: content,
      ...(this.images.length > 0 ? {images: [...this.images]} : {}),
    };

    // 仅在附加元数据时复制，避免污染 handler 复用的负载。标量沿用顶层提示。
    const metadata: Record<string, unknown> = {};
    if (
      toolName !== 'evaluate_script' &&
      consecutiveCount >= MAX_CONSECUTIVE_REPEATS
    ) {
      metadata.repeatWarning = `Tool "${toolName}" was called ${consecutiveCount} times consecutively. Check whether a different observation or navigation tool is needed.`;
    }
    if (
      tabContext &&
      (tabContext.pageId || tabContext.tabIndex !== null) &&
      !(typeof content === 'object' && '_tabContext' in content)
    ) {
      metadata._tabContext = tabContext;
    }
    if (!metadata.repeatWarning && !metadata._tabContext) return result;
    if (typeof content !== 'object') return {...result, ...metadata};
    result.structuredContent = Array.isArray(content)
      ? Object.assign([...content], metadata)
      : {...content, ...metadata};
    return result;
  }
}

export interface ToolResponseProcessorConfig extends ArtifactStorageConfig {
  autoOffload?: boolean;
}

/**
 * ToolResponseProcessor — 统一的响应处理器，支持规范化与大响应 Reference over Value 文件落盘
 */
export class ToolResponseProcessor {
  private readonly storage: ArtifactStorage;
  private readonly autoOffload: boolean;

  constructor(config?: ToolResponseProcessorConfig) {
    this.autoOffload = config?.autoOffload ?? false;
    this.storage = new ArtifactStorage(config);
  }

  /**
   * 将 handler 原始返回值规范化为标准 Tool 响应结构
   */
  normalize(result: unknown): unknown {
    if (this.isToolDefinitionResponse(result)) {
      return result;
    }

    return {structuredContent: result ?? {}};
  }

  /**
   * 统一处理响应。如果启用了 autoOffload 且内容超过阈值，
   * 自动落盘至 artifacts 目录并返回 Reference-over-Value 引用元数据。
   */
  process(response: unknown, toolName?: string): unknown {
    if (!this.autoOffload) {
      return response;
    }

    if (
      typeof response === 'object' &&
      response !== null &&
      'structuredContent' in response
    ) {
      const respObj = response as Record<string, unknown>;
      const content = respObj.structuredContent;
      const effectiveToolName =
        toolName ??
        (typeof respObj.toolName === 'string'
          ? respObj.toolName
          : 'tool_output');

      if (this.storage.shouldOffload(content)) {
        return {
          ...respObj,
          structuredContent: this.storage.createReference(
            effectiveToolName,
            content,
          ),
        };
      }
    }

    return response;
  }

  private isToolDefinitionResponse(result: unknown): boolean {
    return (
      typeof result === 'object' &&
      result !== null &&
      ('content' in result || 'structuredContent' in result || 'text' in result)
    );
  }
}

export interface ToolResultRecord {
  toolName: string;
  traceId: string;
  success: boolean;
  startedAt: string;
  durationMs: number;
  input?: Record<string, unknown>;
  request?: Record<string, unknown>;
  response?: unknown;
  error?: {
    code: string;
    message: string;
  };
}

const RECORDER_PRUNE_EVERY_WRITES = 32;
const RECORDER_PRUNE_BYTE_CAP = 256 * 1024;

export class ToolResultRecorder {
  private writesSincePrune = 0;
  private bytesSincePrune = 0;
  private lastPrunedDir?: string;
  private lastPrunedMaxSize?: number;

  constructor(
    private readonly configProvider: () => ResolvedToolResultRecordingConfig = () =>
      SessionConfig.create({validate: false}).toToolResultRecordingConfig(),
    private readonly now = () => new Date(),
  ) {}

  record(record: ToolResultRecord): void {
    const config = this.configProvider();
    if (!config.enabled) return;

    try {
      this.write(config, this.normalizeRecord(record));
    } catch {
      // Tool result recording is diagnostic only; it must not affect tools.
    }
  }

  private normalizeRecord(record: ToolResultRecord): ToolResultRecord {
    const input = record.input ?? record.request;
    return input ? {...record, input: {...input}} : record;
  }

  private write(
    config: ResolvedToolResultRecordingConfig,
    record: ToolResultRecord,
  ): void {
    mkdirSync(config.outputDir, {recursive: true});
    const activeFile = this.fileName();
    const filePath = path.join(config.outputDir, activeFile);
    const line = safeStringify(record) + '\n';
    appendFileSync(filePath, line, 'utf-8');
    this.maybeEnforceQuota(
      config,
      activeFile,
      Buffer.byteLength(line, 'utf-8'),
    );
  }

  /**
   * Throttled synchronous LRU quota check (microbenchmark-justified):
   * avoids full top-level `readdir`+`lstat` on every high-frequency write
   * while pruning immediately on first write, config/quota change, every 32 writes,
   * or when accumulated written bytes reach min(256 KiB, 10% of quota).
   */
  private maybeEnforceQuota(
    config: ResolvedToolResultRecordingConfig,
    activeFile: string,
    writtenBytes: number,
  ): void {
    const maxSizeBytes = config.outputMaxSize;
    if (!Number.isFinite(maxSizeBytes) || maxSizeBytes <= 0) {
      this.writesSincePrune = 0;
      this.bytesSincePrune = 0;
      this.lastPrunedDir = config.outputDir;
      this.lastPrunedMaxSize = maxSizeBytes;
      return;
    }

    const configChanged =
      this.lastPrunedDir !== config.outputDir ||
      this.lastPrunedMaxSize !== maxSizeBytes;
    this.writesSincePrune += 1;
    this.bytesSincePrune += writtenBytes;

    const byteThreshold = Math.min(
      RECORDER_PRUNE_BYTE_CAP,
      Math.max(1, Math.floor(maxSizeBytes * 0.1)),
    );

    if (
      configChanged ||
      this.writesSincePrune >= RECORDER_PRUNE_EVERY_WRITES ||
      this.bytesSincePrune >= byteThreshold
    ) {
      enforceDirectoryQuota({
        directory: config.outputDir,
        maxSizeBytes,
        protectedFiles: [activeFile],
      });
      this.writesSincePrune = 0;
      this.bytesSincePrune = 0;
      this.lastPrunedDir = config.outputDir;
      this.lastPrunedMaxSize = maxSizeBytes;
    }
  }

  private fileName(): string {
    return `${this.now().toISOString().slice(0, 10)}.jsonl`;
  }
}

export interface ToolCallBudgetRecorder {
  recordToolCall(
    toolName: string,
    request: Record<string, unknown>,
    response: unknown,
  ): void;
}

export class ToolTelemetry {
  constructor(
    private readonly contextProvider: SessionContext,
    private readonly budgetManager?: ToolCallBudgetRecorder,
  ) {}

  success(
    toolName: string,
    request: Record<string, unknown>,
    response: unknown,
    durationMs: number,
    traceId: string,
  ): void {
    (
      this.budgetManager ?? this.contextProvider.getTokenBudgetManager()
    ).recordToolCall(toolName, request, response);
    this.contextProvider.eventBus.emit('tool:called', {
      name: toolName,
      durationMs,
      success: true,
      traceId,
    });
    logger.info('tool.completed', {toolName, durationMs, traceId});
  }

  failure(
    toolName: string,
    error: ToolError,
    durationMs: number,
    traceId: string,
  ): void {
    this.contextProvider.eventBus.emit('tool:error', {
      name: toolName,
      code: error.code,
      message: error.message,
      traceId,
    });
    logger.warn('tool.failed', {
      toolName,
      durationMs,
      code: error.code,
      traceId,
    });
  }
}
