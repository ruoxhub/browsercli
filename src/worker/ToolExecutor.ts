/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * ToolExecutor — 单一直线工具执行引擎（ADR-0008 / ADR-0009）
 *
 * 合并原 ToolHandlerLoader + ToolExecutionRouter + ToolExecutionPipeline：
 * 1. 从静态注册表（STATIC_TOOL_HANDLERS）O(1) 解析工具定义，消灭运行时二次 import()
 * 2. 参数校验 + 前置条件检查 + 按目标 BrowserPage 解析可选 pageId 路由
 * 3. 按 ToolConcurrency ('exclusive' | 'page' | 'none') 与目标 pageId 独立排队
 * 4. 编译期作用域分发：definePageTool 注入非空 BrowserPage，其余注入绑定目标页的 Context
 * 5. 统一 DeclarativeResponse 物化、错误包装、健康追踪与遥测记录
 */

import {STATIC_TOOL_HANDLERS} from '../tools/generated-tools-index.js';
import {ToolPrerequisiteChecker} from '../tools/prerequisites/ToolPrerequisiteChecker.js';
import {
  validateToolInput,
  type ValidationFailure,
} from '../tools/tool-arg-validator.js';
import {
  isPageToolDefinition,
  type AnyToolDefinition,
  type Response,
} from '../tools/ToolDefinition.js';
import type {ToolMeta} from '../types/tool-manifest.js';
import {createToolError, ErrorCodes, ToolError} from '../utils/errors.js';

import type {BrowserPage} from './BrowserPage.js';
import {ConcurrencyQueue} from './ConcurrencyQueue.js';
import type {PageHealthTracker} from './context/PageHealthTracker.js';
import type {SessionContext, ToolTabContext} from './SessionContext.js';
import {
  ToolResponseAccumulator,
  ToolResponseProcessor,
  ToolResultRecorder,
  ToolTelemetry,
} from './ToolResponse.js';

export {ConcurrencyQueue};

const CONTEXT_SENSITIVE_PREFIXES = [
  'page',
  'navigation',
  'dom',
  'debugger',
  'network',
  'hook',
  'script',
  'console',
  'input',
  'frames',
  'screenshot',
] as const;

export function isAnyToolDefinition(
  value: unknown,
): value is AnyToolDefinition {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as AnyToolDefinition).handler === 'function'
  );
}

export interface ToolExecutorOptions {
  session: SessionContext;
  processor?: ToolResponseProcessor;
  telemetry?: ToolTelemetry;
  prerequisiteChecker?: ToolPrerequisiteChecker;
  resultRecorder?: ToolResultRecorder;
  healthTracker?: PageHealthTracker;
  /** 可选自定义静态表（供单测注入 fake 工具） */
  staticHandlers?: Readonly<Record<string, AnyToolDefinition>>;
}

export class ToolExecutor {
  private readonly session: SessionContext;
  private readonly processor: ToolResponseProcessor;
  private readonly telemetry: ToolTelemetry;
  private readonly prerequisiteChecker: ToolPrerequisiteChecker;
  private readonly resultRecorder: ToolResultRecorder;
  private readonly healthTracker: PageHealthTracker;
  private readonly staticHandlers: Readonly<Record<string, AnyToolDefinition>>;
  private readonly concurrencyQueue = new ConcurrencyQueue();
  private readonly contextSensitiveCache = new Map<string, boolean>();
  private lastToolName: string | null = null;
  private consecutiveCount = 0;

  constructor(options: ToolExecutorOptions) {
    this.session = options.session;
    this.processor =
      options.processor ??
      new ToolResponseProcessor({
        maxSizeBytes: () =>
          options.session.sessionConfig.resolved.outputMaxSize,
      });
    this.telemetry = options.telemetry ?? new ToolTelemetry(options.session);
    this.healthTracker = options.healthTracker ?? options.session.healthTracker;
    this.prerequisiteChecker =
      options.prerequisiteChecker ??
      new ToolPrerequisiteChecker(options.session, this.healthTracker);
    this.resultRecorder =
      options.resultRecorder ??
      new ToolResultRecorder(() =>
        options.session.sessionConfig.toToolResultRecordingConfig(),
      );
    this.staticHandlers = options.staticHandlers ?? STATIC_TOOL_HANDLERS;
  }

  async execute(
    meta: ToolMeta,
    rawParams: unknown,
    signal?: AbortSignal,
  ): Promise<unknown> {
    return await this.session.activityCoordinator.runTool(async () => {
      if (!this.session.isBrowserConnected()) {
        await this.session.ensureConnectedBrowser().catch(() => undefined);
      }

      const startedAt = Date.now();
      const traceId = `tr_${startedAt.toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
      const toolName = meta.name;
      let params: Record<string, unknown> | undefined;

      try {
        const tool = await this.resolveTool(toolName, meta);
        params = this.validateParams(toolName, meta, tool, rawParams);
        const workerId =
          isPageToolDefinition(tool) &&
          tool.serviceWorkerHandler &&
          typeof params.serviceWorkerId === 'string'
            ? params.serviceWorkerId
            : undefined;
        if (workerId && params.pageId !== undefined) {
          throw createToolError(
            ErrorCodes.VALIDATION,
            'pageId 与 serviceWorkerId 互斥',
            {toolName},
          );
        }

        // 仅页级工具支持框架级 pageId 路由；浏览器级工具（如 select_page / close_page）
        // 自行处理其 pageId 参数，不在此处预解析。
        const rawPageId = params.pageId;
        const explicitPageId =
          isPageToolDefinition(tool) &&
          (typeof rawPageId === 'string' || typeof rawPageId === 'number') &&
          String(rawPageId).trim().length > 0
            ? String(rawPageId).trim()
            : undefined;

        const targetPage = workerId
          ? undefined
          : this.resolveTargetPage(toolName, tool, meta, explicitPageId);

        this.prerequisiteChecker.check(
          toolName,
          workerId ? {browser: 'connected'} : meta.requirements,
          meta.prerequisites,
          targetPage,
        );

        if (
          isPageToolDefinition(tool) &&
          !workerId &&
          tool.requirePage !== false &&
          !targetPage
        ) {
          throw createToolError(
            ErrorCodes.PAGE_REQUIRED,
            '当前没有选中的页面，请先调用 new_page 或 select_page',
            {toolName},
            {
              retryable: false,
              recovery: {
                tool: 'list_pages',
                command: 'browsercli list_pages',
                reason: 'List or open a page first.',
              },
            },
          );
        }

        this.checkDialogBlock(toolName, tool, targetPage);

        const pageKey =
          workerId ?? targetPage?.id ?? this.resolveSelectedPageKey();
        const response = await this.concurrencyQueue.run(
          workerId ? 'none' : tool.concurrency,
          pageKey,
          async () =>
            await this.runTool(
              tool,
              params!,
              toolName,
              targetPage,
              signal,
              workerId,
            ),
          signal,
        );

        this.recordSuccess(
          toolName,
          params,
          response,
          startedAt,
          traceId,
          workerId ? null : targetPage,
        );
        return response;
      } catch (error) {
        this.recordFailure(toolName, params, error, startedAt, traceId);
        throw this.wrapError(error, toolName);
      }
    }, signal);
  }

  private async resolveTool(
    toolName: string,
    meta: ToolMeta,
  ): Promise<AnyToolDefinition> {
    const cacheKey = `${meta.modulePath}:${meta.handlerName}`;
    const staticHit = this.staticHandlers[cacheKey];
    if (staticHit) {
      return staticHit;
    }

    throw createToolError(
      ErrorCodes.NOT_FOUND,
      `Tool handler 未找到: ${toolName}`,
      {toolName},
    );
  }

  private resolveTargetPage(
    toolName: string,
    tool: AnyToolDefinition,
    meta: ToolMeta,
    explicitPageId?: string,
  ): BrowserPage | undefined {
    if (explicitPageId) {
      if (
        meta.requirements?.browser === 'connected' &&
        !this.session.isBrowserConnected()
      ) {
        return undefined;
      }
      try {
        return this.session.resolveBrowserPage({pageId: explicitPageId});
      } catch (error) {
        throw createToolError(
          ErrorCodes.PAGE_NOT_FOUND,
          error instanceof Error ? error.message : String(error),
          {toolName, pageId: explicitPageId},
          {
            retryable: false,
            recovery: {
              tool: 'list_pages',
              command: 'browsercli list_pages',
              reason: 'List open tabs to obtain a valid pageId.',
            },
          },
        );
      }
    }
    if (isPageToolDefinition(tool)) {
      this.session.getPages();
      return this.session.getSelectedBrowserPage() ?? undefined;
    }
    return this.session.getSelectedBrowserPage() ?? undefined;
  }

  private resolveSelectedPageKey(): string {
    const selected = this.session.getSelectedBrowserPage();
    return selected?.id ?? 'default';
  }

  private checkDialogBlock(
    toolName: string,
    tool: AnyToolDefinition,
    targetPage?: BrowserPage,
  ): void {
    if (tool.blockedByDialog !== true) {
      return;
    }
    const dialog = targetPage?.getDialog();
    if (dialog) {
      throw createToolError(
        ErrorCodes.PREREQUISITE,
        `Page has an open "${dialog.type()}" dialog ("${dialog.message()}"). Handle it with handle_dialog before calling "${toolName}".`,
        {toolName, dialogType: dialog.type()},
        {
          retryable: false,
          recovery: {
            tool: 'handle_dialog',
            command: 'browsercli handle_dialog --action accept',
            reason: 'Accept or dismiss the open dialog before retrying.',
          },
        },
      );
    }
  }

  private validateParams(
    toolName: string,
    meta: ToolMeta,
    tool: AnyToolDefinition,
    rawParams: unknown,
  ): Record<string, unknown> {
    const validated = validateToolInput(
      {
        toolName,
        argSpecs: meta.argSpecs,
        schema: tool.schema,
      },
      (rawParams ?? {}) as Record<string, unknown>,
    );
    if (!validated.ok) {
      throw createToolError(
        ErrorCodes.VALIDATION,
        (validated as ValidationFailure).error,
        {toolName},
      );
    }
    return validated.value;
  }

  /**
   * 对工具 Zod schema 中包含 transform / refine / superRefine 的字段执行 Zod 解析，
   * 确保诸如 emulate --viewport / --geolocation / --extraHttpHeaders 与 mock_network --route 等
   * 声明式转换在 CLI → ToolExecutor 链路中实际生效。
   */
  private async runTool(
    tool: AnyToolDefinition,
    params: Record<string, unknown>,
    toolName: string,
    targetPage?: BrowserPage,
    signal?: AbortSignal,
    workerId?: string,
  ): Promise<unknown> {
    const accumulator = new ToolResponseAccumulator();
    const context = this.session.toToolContext(targetPage);

    try {
      if (workerId && isPageToolDefinition(tool)) {
        const history = await this.session.getServiceWorkerHistory(workerId);
        tool.serviceWorkerHandler(
          history,
          {...params, serviceWorkerId: workerId},
          accumulator as Response,
        );
      } else if (isPageToolDefinition(tool)) {
        await tool.handler(
          {params: params as never, page: targetPage, signal},
          accumulator as Response,
          context,
        );
      } else {
        await tool.handler(
          {params: params as never},
          accumulator as Response,
          context,
        );
      }

      await accumulator.materialize(this.session, targetPage);
    } finally {
      accumulator.cleanupListeners();
    }

    this.recordToolCall(toolName);
    let tabContext: ToolTabContext | undefined;
    if (!workerId && this.isContextSensitive(toolName)) {
      tabContext = targetPage
        ? this.session.getContextMetaForPage(targetPage)
        : this.session.getContextMeta();
    }
    return this.processor.process(
      accumulator.toJSON({
        toolName,
        tabContext,
        consecutiveCount: this.consecutiveCount,
      }),
      toolName,
    );
  }

  private recordToolCall(toolName: string): void {
    if (toolName === this.lastToolName) {
      this.consecutiveCount += 1;
    } else {
      this.lastToolName = toolName;
      this.consecutiveCount = 1;
    }
  }

  private isContextSensitive(toolName: string): boolean {
    const cached = this.contextSensitiveCache.get(toolName);
    if (cached !== undefined) return cached;

    const lower = toolName.toLowerCase();
    const result = CONTEXT_SENSITIVE_PREFIXES.some(prefix =>
      lower.startsWith(prefix),
    );
    this.contextSensitiveCache.set(toolName, result);
    return result;
  }

  private recordSuccess(
    toolName: string,
    params: Record<string, unknown> | undefined,
    response: unknown,
    startedAt: number,
    traceId: string,
    targetPage?: BrowserPage | null,
  ): void {
    const durationMs = Date.now() - startedAt;
    this.telemetry.success(
      toolName,
      params ?? {},
      response,
      durationMs,
      traceId,
    );
    this.resultRecorder.record({
      toolName,
      traceId,
      success: true,
      startedAt: new Date(startedAt).toISOString(),
      durationMs,
      input: params,
      request: params,
      response,
    });
    const bp =
      targetPage === undefined
        ? this.session.getSelectedBrowserPage()
        : targetPage;
    bp?.recordHealthy();
  }

  private recordFailure(
    toolName: string,
    params: Record<string, unknown> | undefined,
    error: unknown,
    startedAt: number,
    traceId: string,
  ): void {
    const toolError = this.wrapError(error, toolName);
    const durationMs = Date.now() - startedAt;
    this.telemetry.failure(toolName, toolError, durationMs, traceId);
    this.resultRecorder.record({
      toolName,
      traceId,
      success: false,
      startedAt: new Date(startedAt).toISOString(),
      durationMs,
      input: params,
      request: params,
      error: {code: toolError.code, message: toolError.message},
    });
  }

  private wrapError(error: unknown, toolName: string): ToolError {
    return error instanceof ToolError
      ? error
      : createToolError(
          ErrorCodes.RUNTIME,
          error instanceof Error ? error.message : String(error),
          {toolName},
        );
  }
}
