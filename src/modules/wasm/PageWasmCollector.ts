/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * PageWasmCollector — BrowserPage 独占的页级 WASM 采集与存储（ADR-0008）。
 *
 * 浏览器/CDP 依赖全部收敛在 WasmPageAdapter seam 后：生产使用
 * createPlaywrightWasmPageAdapter(page)，测试可替换为纯内存实现。
 * collect() 以单一总截止时间 + AbortSignal 贯穿导航、加载等待、响应排空与运行时读取，
 * 超时、外部取消或 dispose() 时立即卸载网络监听与预注入句柄并丢弃迟到数据。
 */
import {createHash} from 'node:crypto';

import type {HTTPResponse, Page} from '../../third_party/index.js';
import {createToolError, ErrorCodes} from '../../utils/errors.js';
import {logger} from '../../utils/logger.js';
import {withTimeout} from '../../utils/withTimeout.js';
import {evaluateInPageRuntime} from '../debugger/evaluateInPageRuntime.js';

import {buildPreloadScript} from './WasmPreloadScript.js';
import {analyzeWasmRecord, isWasmBinary} from './WasmStaticAnalyzer.js';
import type {
  WasmDetectionResult,
  WasmLoadMethod,
  WasmModuleRecord,
  WasmRuntimeEvent,
  WasmRuntimeModuleCapture,
} from './WasmTypes.js';

export interface CollectWasmOptions {
  url: string;
  timeout?: number;
  waitAfterLoadMs?: number;
  includeRuntimeEvents?: boolean;
  maxModules?: number;
  captureBase64?: boolean;
  clearPrevious?: boolean;
}

export interface WasmNetworkBinaryEntry {
  url: string;
  contentType?: string;
  bytes: Uint8Array;
  timestamp: number;
}

export interface WasmRuntimeCaptureSnapshot {
  installed: boolean;
  modules: WasmRuntimeModuleCapture[];
  events: Array<Omit<WasmRuntimeEvent, 'moduleId'> & {moduleId?: string}>;
  evaluationError?: string;
}

export interface WasmPageAdapter {
  installPreload(
    script: string,
    signal: AbortSignal,
  ): Promise<{dispose(): Promise<void>}>;
  subscribeNetworkBinaries(onBinary: (entry: WasmNetworkBinaryEntry) => void): {
    unsubscribe(): void;
    drain(timeoutMs: number, signal: AbortSignal): Promise<void>;
  };
  navigate(url: string, timeoutMs: number, signal: AbortSignal): Promise<void>;
  readRuntimeCapture(
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<WasmRuntimeCaptureSnapshot>;
}

export interface WasmRefreshResult {
  preloadInstalled: boolean;
  addedModules: number;
  addedEvents: number;
  evaluationError?: string;
}

const DEFAULT_TIMEOUT_MS = 30000;
const DEFAULT_WAIT_AFTER_LOAD_MS = 1000;
const DEFAULT_MAX_MODULES = 20;
const PRELOAD_CLEANUP_TIMEOUT_MS = 1000;

interface RegisterBinaryOptions {
  sourceUrl?: string;
  contentType?: string;
  loadMethod: WasmLoadMethod;
  timestamp: number;
  runtimeModuleId?: string;
  source: 'network' | 'runtime';
  captureBase64?: boolean;
}

function uniqueValues<T>(values: T[]): T[] {
  return [...new Set(values)];
}

function cloneModuleRecord(record: WasmModuleRecord): WasmModuleRecord {
  return {
    ...record,
    loadMethods: [...record.loadMethods],
    imports: record.imports.map(entry => ({...entry})),
    exports: record.exports.map(entry => ({...entry})),
    memories: record.memories.map(entry => ({...entry})),
    sections: record.sections.map(entry => ({...entry})),
    runtimeModuleIds: [...record.runtimeModuleIds],
    fingerprints: record.fingerprints.map(entry => ({...entry})),
    styleHints: [...record.styleHints],
    riskTags: [...record.riskTags],
    purposeHints: [...record.purposeHints],
  };
}

function cloneRuntimeEvent(event: WasmRuntimeEvent): WasmRuntimeEvent {
  return {
    ...event,
    importKeys: event.importKeys ? [...event.importKeys] : undefined,
    exportKeys: event.exportKeys ? [...event.exportKeys] : undefined,
    requestHeaders: event.requestHeaders
      ? event.requestHeaders.map(entry => ({...entry}))
      : undefined,
    bodySegments: event.bodySegments
      ? event.bodySegments.map(entry => ({...entry}))
      : undefined,
    argsPreview: event.argsPreview ? [...event.argsPreview] : undefined,
    stackSummary: event.stackSummary ? [...event.stackSummary] : undefined,
    memory: event.memory ? event.memory.map(entry => ({...entry})) : undefined,
    resultEntries: event.resultEntries
      ? event.resultEntries.map(entry => ({...entry}))
      : undefined,
    sideEffectHints: event.sideEffectHints
      ? [...event.sideEffectHints]
      : undefined,
  };
}

/** 让 work 在 signal 中止时立即以 signal.reason 拒绝；被放弃的 work 的后续拒绝已被吸收。 */
function raceAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener('abort', onAbort, {once: true});
    }
    work.then(
      value => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return raceAbort(
    new Promise<void>(resolve => {
      const timer = setTimeout(resolve, ms);
      signal.addEventListener('abort', () => clearTimeout(timer), {
        once: true,
      });
    }),
    signal,
  );
}

export class PageWasmCollector {
  private readonly modulesById = new Map<string, WasmModuleRecord>();
  private readonly moduleIdsByHash = new Map<string, string>();
  private readonly bytesByModuleId = new Map<string, Uint8Array>();
  private readonly runtimeEvents: WasmRuntimeEvent[] = [];
  private readonly seenRuntimeEventIds = new Set<string>();
  private readonly runtimeModuleIdMap = new Map<string, string>();
  private readonly activeCollections = new Set<AbortController>();
  private disposed = false;

  constructor(private readonly adapter: WasmPageAdapter) {}

  async collect(
    options: CollectWasmOptions,
    signal?: AbortSignal,
  ): Promise<WasmDetectionResult> {
    this.assertActive();
    const timeoutMs = options.timeout ?? DEFAULT_TIMEOUT_MS;
    const deadline = Date.now() + timeoutMs;
    // Playwright 把 timeout: 0 视为不限时，剩余时间至少保留 1ms。
    const remaining = () => Math.max(1, deadline - Date.now());

    const controller = new AbortController();
    const abortFromCaller = () => controller.abort(signal?.reason);
    if (signal?.aborted) abortFromCaller();
    signal?.addEventListener('abort', abortFromCaller, {once: true});
    const timer = setTimeout(
      () =>
        controller.abort(
          createToolError(
            ErrorCodes.TIMEOUT,
            `收集 WASM 超时 (${timeoutMs}ms)`,
            {toolName: 'collect_wasm'},
          ),
        ),
      timeoutMs,
    );
    this.activeCollections.add(controller);

    let subscription:
      | ReturnType<WasmPageAdapter['subscribeNetworkBinaries']>
      | undefined;
    let preload: {dispose(): Promise<void>} | undefined;
    // raceAbort 在中止瞬间拒绝，finally 随即卸载；挂起的子阶段被放弃，其迟到结果不会入库。
    // 监听同步卸载；预注入句柄的 CDP 清理由适配器保证有界完成。
    const release = async () => {
      subscription?.unsubscribe();
      subscription = undefined;
      const handle = preload;
      preload = undefined;
      await handle?.dispose().catch(() => undefined);
    };

    const runtimeEnabled = options.includeRuntimeEvents !== false;
    const waitAfterLoadMs =
      options.waitAfterLoadMs ?? DEFAULT_WAIT_AFTER_LOAD_MS;
    const abortSignal = controller.signal;
    const networkEntries: WasmNetworkBinaryEntry[] = [];
    let succeeded = false;

    const run = async (): Promise<WasmRuntimeCaptureSnapshot | undefined> => {
      if (runtimeEnabled) {
        const handle = await this.adapter.installPreload(
          buildPreloadScript(),
          abortSignal,
        );
        // 中止后才返回的句柄：finally 已执行完毕，由这里自行卸载。
        if (abortSignal.aborted) {
          await handle.dispose().catch(() => undefined);
          abortSignal.throwIfAborted();
        }
        preload = handle;
      }
      subscription = this.adapter.subscribeNetworkBinaries(entry => {
        networkEntries.push(entry);
      });
      await this.adapter.navigate(options.url, remaining(), abortSignal);
      if (waitAfterLoadMs > 0) {
        await sleep(Math.min(waitAfterLoadMs, remaining()), abortSignal);
      }
      await subscription?.drain(remaining(), abortSignal);
      return runtimeEnabled
        ? await this.adapter.readRuntimeCapture(remaining(), abortSignal)
        : undefined;
    };

    try {
      if (options.clearPrevious) this.clear();
      const runtimeState = await raceAbort(run(), abortSignal);
      abortSignal.throwIfAborted();
      this.assertActive();

      const captureBase64 = options.captureBase64 ?? false;
      for (const entry of networkEntries) {
        this.registerBinary(entry.bytes, {
          sourceUrl: entry.url,
          contentType: entry.contentType,
          loadMethod: 'network',
          timestamp: entry.timestamp,
          source: 'network',
          captureBase64,
        });
      }
      if (runtimeState) this.ingestRuntimeState(runtimeState, captureBase64);

      const modules = this.getModules();
      const selectedModules = modules.slice(
        0,
        options.maxModules ?? DEFAULT_MAX_MODULES,
      );
      const selectedIds = new Set(selectedModules.map(module => module.id));
      succeeded = true;
      return {
        modules: selectedModules,
        runtimeEvents: this.runtimeEvents
          .filter(event => !event.moduleId || selectedIds.has(event.moduleId))
          .map(event => cloneRuntimeEvent(event)),
        totalModules: modules.length,
        totalRuntimeEvents: this.runtimeEvents.length,
        collectedAt: new Date().toISOString(),
      };
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abortFromCaller);
      this.activeCollections.delete(controller);
      // 失败或中止时导航可能仍挂起并阻塞 CDP 清理：不等待，按期限立即拒绝，清理在后台有界完成。
      const cleanup = release();
      if (succeeded) await cleanup;
    }
  }

  /**
   * 从当前活体页面增量拉取预注入脚本捕获的模块与运行时事件（按 event.id 去重）。
   * preloadInstalled=false 表示该页当前文档未安装拦截器（未采集或已重新加载）。
   */
  async refresh(
    options: {timeoutMs?: number; signal?: AbortSignal} = {},
  ): Promise<WasmRefreshResult> {
    this.assertActive();
    const snapshot = await this.adapter.readRuntimeCapture(
      options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      options.signal,
    );
    options.signal?.throwIfAborted();
    this.assertActive();
    const modulesBefore = this.modulesById.size;
    const addedEvents = this.ingestRuntimeState(snapshot, false);
    return {
      preloadInstalled: snapshot.installed,
      addedModules: this.modulesById.size - modulesBefore,
      addedEvents,
      ...(snapshot.evaluationError
        ? {evaluationError: snapshot.evaluationError}
        : {}),
    };
  }

  getModules(): WasmModuleRecord[] {
    return [...this.modulesById.values()]
      .sort((a, b) => b.lastSeenAt - a.lastSeenAt || a.id.localeCompare(b.id))
      .map(module => cloneModuleRecord(module));
  }

  getModuleById(moduleId: string): WasmModuleRecord | undefined {
    const record = this.modulesById.get(moduleId);
    return record ? cloneModuleRecord(record) : undefined;
  }

  getModuleBytes(moduleId: string): Uint8Array | undefined {
    const bytes = this.bytesByModuleId.get(moduleId);
    return bytes ? Uint8Array.from(bytes) : undefined;
  }

  getRuntimeEvents(moduleId?: string): WasmRuntimeEvent[] {
    return this.runtimeEvents
      .filter(event => !moduleId || event.moduleId === moduleId)
      .map(event => cloneRuntimeEvent(event));
  }

  clear(): void {
    this.modulesById.clear();
    this.moduleIdsByHash.clear();
    this.bytesByModuleId.clear();
    this.runtimeEvents.length = 0;
    this.seenRuntimeEventIds.clear();
    this.runtimeModuleIdMap.clear();
  }

  /** 中止在途采集并释放全部缓冲；之后的 collect/refresh 直接拒绝。 */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const reason = createToolError(
      ErrorCodes.RUNTIME,
      '页面已关闭，WASM 采集已中止',
      {toolName: 'collect_wasm'},
    );
    for (const controller of this.activeCollections) controller.abort(reason);
    this.activeCollections.clear();
    this.clear();
  }

  private assertActive(): void {
    if (this.disposed) {
      throw createToolError(
        ErrorCodes.RUNTIME,
        '页面已关闭，WASM 采集器已释放',
        {toolName: 'collect_wasm'},
      );
    }
  }

  private registerBinary(
    bytes: Uint8Array,
    options: RegisterBinaryOptions,
  ): WasmModuleRecord {
    const hash = createHash('sha256').update(bytes).digest('hex');
    const base64 = options.captureBase64
      ? Buffer.from(bytes).toString('base64')
      : undefined;
    const existing = this.modulesById.get(this.moduleIdsByHash.get(hash) ?? '');

    if (existing) {
      const updated: WasmModuleRecord = {
        ...existing,
        lastSeenAt: Math.max(existing.lastSeenAt, options.timestamp),
        loadMethods: uniqueValues([
          ...existing.loadMethods,
          options.loadMethod,
        ]),
        origin: existing.origin === options.source ? existing.origin : 'hybrid',
        sourceUrl: existing.sourceUrl ?? options.sourceUrl,
        contentType: existing.contentType ?? options.contentType,
        runtimeModuleIds: options.runtimeModuleId
          ? uniqueValues([
              ...existing.runtimeModuleIds,
              options.runtimeModuleId,
            ])
          : existing.runtimeModuleIds,
        base64: existing.base64 ?? base64,
      };
      this.modulesById.set(updated.id, updated);
      return updated;
    }

    const id = `wasm_${hash.slice(0, 12)}`;
    const analysis = analyzeWasmRecord(
      {id, hash, size: bytes.byteLength},
      bytes,
      {includeFunctionSignatures: true},
    );
    const record: WasmModuleRecord = {
      id,
      hash,
      size: bytes.byteLength,
      sourceUrl: options.sourceUrl,
      contentType: options.contentType,
      loadMethods: [options.loadMethod],
      firstSeenAt: options.timestamp,
      lastSeenAt: options.timestamp,
      imports: analysis.imports,
      exports: analysis.exports,
      memories: analysis.memories,
      sections: analysis.sections,
      runtimeModuleIds: options.runtimeModuleId
        ? [options.runtimeModuleId]
        : [],
      origin: options.source,
      base64,
      fingerprints: analysis.fingerprints,
      styleHints: analysis.styleHints,
      riskTags: analysis.riskTags,
      purposeHints: analysis.purposeHints,
    };
    this.modulesById.set(id, record);
    this.moduleIdsByHash.set(hash, id);
    this.bytesByModuleId.set(id, Uint8Array.from(bytes));
    return record;
  }

  private ingestRuntimeState(
    runtimeState: WasmRuntimeCaptureSnapshot,
    captureBase64: boolean,
  ): number {
    for (const moduleCapture of runtimeState.modules) {
      if (!moduleCapture.base64) continue;
      const bytes = Uint8Array.from(
        Buffer.from(moduleCapture.base64, 'base64'),
      );
      if (!isWasmBinary(bytes)) continue;
      const record = this.registerBinary(bytes, {
        sourceUrl: moduleCapture.sourceUrl,
        loadMethod: moduleCapture.loadMethod,
        timestamp: moduleCapture.timestamp,
        runtimeModuleId: moduleCapture.runtimeModuleId,
        source: 'runtime',
        captureBase64,
      });
      this.runtimeModuleIdMap.set(moduleCapture.runtimeModuleId, record.id);
    }

    let addedEvents = 0;
    for (const event of runtimeState.events) {
      if (event.id && this.seenRuntimeEventIds.has(event.id)) continue;
      if (event.id) this.seenRuntimeEventIds.add(event.id);
      this.runtimeEvents.push(
        cloneRuntimeEvent({
          ...event,
          moduleId:
            event.moduleId ??
            (event.runtimeModuleId
              ? this.runtimeModuleIdMap.get(event.runtimeModuleId)
              : undefined),
        }),
      );
      addedEvents += 1;
    }

    this.applyExportCallCounts();
    return addedEvents;
  }

  /** 根据 export_call 事件回填每个模块导出的 callCount。 */
  private applyExportCallCounts(): void {
    const counts = new Map<string, number>();
    for (const event of this.runtimeEvents) {
      if (
        event.type !== 'export_call' ||
        !event.moduleId ||
        !event.exportName
      ) {
        continue;
      }
      const key = `${event.moduleId}::${event.exportName}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    for (const record of this.modulesById.values()) {
      this.modulesById.set(record.id, {
        ...record,
        exports: record.exports.map(entry => ({
          ...entry,
          callCount:
            counts.get(`${record.id}::${entry.name}`) ?? entry.callCount ?? 0,
        })),
      });
    }
  }
}

const RUNTIME_CAPTURE_EXPRESSION = `(() => {
  const installed = globalThis.__jshookWasmCaptureInstalled__ === true;
  const capture = globalThis.__jshookWasmCapture__;
  if (!capture) {
    return {installed, modules: [], events: []};
  }
  return {
    installed,
    ...JSON.parse(
      JSON.stringify({modules: capture.modules || [], events: capture.events || []}),
    ),
  };
})()`;

/**
 * 生产适配器：Patchright Page 的 response 事件 + CDP Page.addScriptToEvaluateOnNewDocument。
 */
export function createPlaywrightWasmPageAdapter(page: Page): WasmPageAdapter {
  return {
    async installPreload(script, signal) {
      signal.throwIfAborted();
      const session = await page.context().newCDPSession(page);
      let identifier: string;
      try {
        await session.send('Page.enable');
        ({identifier} = (await session.send(
          'Page.addScriptToEvaluateOnNewDocument',
          {source: script},
        )) as {identifier: string});
      } catch (error) {
        await session.detach().catch(() => undefined);
        throw error;
      }
      let disposed: Promise<void> | undefined;
      // 导航挂起时 removeScript 可能迟迟不返回：每步限时，超时仍 detach（会话断开即移除其注入脚本）。
      const bounded = (work: Promise<unknown>) =>
        withTimeout(
          work,
          PRELOAD_CLEANUP_TIMEOUT_MS,
          `WASM 预注入清理超时 (${PRELOAD_CLEANUP_TIMEOUT_MS}ms)`,
        ).catch(() => undefined);
      return {
        dispose: () =>
          (disposed ??= (async () => {
            await bounded(
              session.send('Page.removeScriptToEvaluateOnNewDocument', {
                identifier,
              }),
            );
            await bounded(session.detach());
          })()),
      };
    },

    subscribeNetworkBinaries(onBinary) {
      const pending = new Set<Promise<void>>();
      let active = true;
      const capture = async (response: HTTPResponse) => {
        try {
          const url = response.url();
          const header = response.headers()['content-type'];
          const contentType = typeof header === 'string' ? header : undefined;
          const looksLikeWasm =
            (contentType?.toLowerCase().includes('application/wasm') ??
              false) ||
            url.toLowerCase().endsWith('.wasm');
          if (!looksLikeWasm) return;
          const bytes = Uint8Array.from(await response.body());
          if (!active) return;
          if (!isWasmBinary(bytes)) {
            logger.debug(
              `[PageWasmCollector] Ignored non-wasm response body from ${url}`,
            );
            return;
          }
          onBinary({url, contentType, bytes, timestamp: Date.now()});
        } catch (error) {
          logger.warn(
            '[PageWasmCollector] Failed to capture wasm response',
            error,
          );
        }
      };
      const handleResponse = (response: HTTPResponse) => {
        const task = capture(response);
        pending.add(task);
        void task.finally(() => pending.delete(task));
      };
      page.on('response', handleResponse);
      return {
        unsubscribe() {
          if (!active) return;
          active = false;
          page.off('response', handleResponse);
        },
        async drain(timeoutMs, signal) {
          await withTimeout(
            Promise.allSettled([...pending]).then(() => undefined),
            timeoutMs,
            `等待 WASM 网络响应超时 (${timeoutMs}ms)`,
            signal,
          );
        },
      };
    },

    async navigate(url, timeoutMs, signal) {
      signal.throwIfAborted();
      const message = `导航超时 (${timeoutMs}ms)`;
      await withTimeout(
        page
          .goto(url, {waitUntil: 'domcontentloaded', timeout: timeoutMs})
          .then(
            () => undefined,
            (error: unknown) => {
              // Playwright 自身的导航超时与总期限超时同属 TIMEOUT；其他导航错误保持原样。
              if (error instanceof Error && error.name === 'TimeoutError') {
                throw createToolError(ErrorCodes.TIMEOUT, message, {
                  toolName: 'collect_wasm',
                });
              }
              throw error;
            },
          ),
        timeoutMs,
        message,
        signal,
      );
    },

    async readRuntimeCapture(timeoutMs, signal) {
      try {
        const value = await evaluateInPageRuntime<
          Partial<WasmRuntimeCaptureSnapshot> | undefined
        >(page.mainFrame(), RUNTIME_CAPTURE_EXPRESSION, {timeoutMs, signal});
        return {
          installed: value?.installed === true,
          modules: value?.modules ?? [],
          events: value?.events ?? [],
        };
      } catch (error) {
        signal?.throwIfAborted();
        logger.warn(
          '[PageWasmCollector] Failed to read runtime capture state',
          error,
        );
        return {
          installed: false,
          modules: [],
          events: [],
          evaluationError:
            error instanceof Error ? error.message : String(error),
        };
      }
    },
  };
}
