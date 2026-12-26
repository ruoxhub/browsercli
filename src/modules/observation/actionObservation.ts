/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * 动作后观测（spec #29 增量 4）：与协议无关的窗口观测逻辑，不依赖 page 对象。
 *
 * 复用常驻 request/pageerror 采集器：动作前打标记（`mark`），动作结束后用
 * `collect` 取回窗口内新增的条目，只保留 xhr/fetch/document 请求，并最多再等
 * {@link OBSERVATION_SETTLE_TIMEOUT_MS} 让这些请求结束；结果按
 * requests / pending / failed 汇总，与页面错误一起组成 observation 负载。
 */

import type {SnapshotDeltaPayload} from '../snapshot/delta.js';

/** observation.snapshot 的负载形态：与快照格式化器的 delta 负载同构。 */
export type ObservationSnapshotDelta = SnapshotDeltaPayload;

/** 动作结束后等待窗口内请求结束的最长时间。 */
export const OBSERVATION_SETTLE_TIMEOUT_MS = 1500;

/** 等待期间重新扫描窗口内新增请求的轮询间隔。 */
const OBSERVATION_POLL_INTERVAL_MS = 50;

/**
 * 窗口内还没有任何请求时的宽限期：动作结束后异步触发的请求（如 setTimeout 里的
 * fetch）需要一点时间才会出现在采集器里，空窗口立即返回会漏掉它们。
 */
const OBSERVATION_EMPTY_WINDOW_GRACE_MS = 250;

/** 参与动作窗口观测的请求类型。 */
export const OBSERVED_RESOURCE_TYPES = ['xhr', 'fetch', 'document'] as const;

export function isObservedResourceType(resourceType: string): boolean {
  return (OBSERVED_RESOURCE_TYPES as readonly string[]).includes(
    resourceType.toLowerCase(),
  );
}

/** 请求的最小鸭子类型（Playwright Request 的子集）。 */
export interface ObservedRequestLike {
  method?(): string;
  url?(): string;
  resourceType?(): string;
  response?(): Promise<{status?(): number} | null>;
  failure?(): {errorText?: string} | null;
}

export interface ObservedRequestEntry {
  /** 采集器稳定 ID（没有时省略）。 */
  id?: number;
  request: ObservedRequestLike;
}

export interface ObservedRequestSummary {
  id?: number;
  method: string;
  url: string;
  resourceType: string;
  status?: number;
  /** 请求失败原因（网络失败，或 HTTP >= 400 时的状态文本）。 */
  error?: string;
}

export interface ObservationPayload {
  /** 动作结束后实际等待请求结束的毫秒数。 */
  waitedMs: number;
  /** 窗口内所有被观测请求是否都已结束。 */
  settled: boolean;
  requests: ObservedRequestSummary[];
  pending: ObservedRequestSummary[];
  failed: ObservedRequestSummary[];
  pageErrors: string[];
  /** 快照 delta 结果；弹窗打开时省略。 */
  snapshot?: ObservationSnapshotDelta;
}

/**
 * 采集器适配：由 worker 层实现（复用常驻 request/pageerror 订阅，只读）。
 */
export interface ActionWindowProbe {
  /** 动作开始前记录当前已采集条目的稳定 ID 基线。 */
  mark(): void;
  /** 动作结束后取回窗口内新增的采集条目与页面错误文本。 */
  collect(): {
    requests: ReadonlyArray<{stableId: number; request: ObservedRequestLike}>;
    pageErrors: readonly string[];
  };
}

function safeRead<T>(fn: (() => T) | undefined, fallback: T): T {
  try {
    return typeof fn === 'function' ? fn() : fallback;
  } catch {
    return fallback;
  }
}

interface RequestState {
  entry: ObservedRequestEntry;
  summary: ObservedRequestSummary;
  done: boolean;
  responseStatus?: number;
}

function createState(entry: ObservedRequestEntry): RequestState {
  const req = entry.request;
  return {
    entry,
    summary: {
      ...(entry.id !== undefined ? {id: entry.id} : {}),
      method: safeRead(req.method?.bind(req), 'GET'),
      url: safeRead(req.url?.bind(req), ''),
      resourceType: safeRead(req.resourceType?.bind(req), 'other'),
    },
    done: false,
  };
}

/** 同步收尾：读取 failure()/status 并给出 error 字段。 */
function finalize(state: RequestState): ObservedRequestSummary {
  const failure = safeRead(
    state.entry.request.failure?.bind(state.entry.request),
    null,
  );
  if (failure) {
    state.summary.error = failure.errorText ?? 'request failed';
  } else if (state.responseStatus !== undefined) {
    state.summary.status = state.responseStatus;
    if (state.responseStatus >= 400) {
      state.summary.error = `HTTP ${state.responseStatus}`;
    }
  }
  return state.summary;
}

/** 触发一次响应等待（不阻塞）：响应到达时标记 done 并记录状态码。 */
function watch(state: RequestState): Promise<void> {
  const req = state.entry.request;
  if (typeof req.response !== 'function') {
    state.done = true;
    return Promise.resolve();
  }
  return Promise.resolve()
    .then(() => req.response!())
    .then(
      response => {
        state.done = true;
        if (response && typeof response.status === 'function') {
          state.responseStatus = response.status();
        }
      },
      () => {
        state.done = true;
      },
    );
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, Math.max(0, ms)));
}

export interface ObserveActionWindowOptions {
  timeoutMs?: number;
  pollIntervalMs?: number;
  /** 空窗口宽限期（毫秒），默认 250。 */
  emptyWindowGraceMs?: number;
  now?: () => number;
}

/**
 * 观测动作窗口：轮询采集器增量，直到窗口内请求全部结束或超时。
 *
 * 结束时仍无响应且未上报失败的请求计入 `pending`；`settled` 表示是否全部结束。
 */
export async function observeActionWindow(
  probe: ActionWindowProbe,
  options: ObserveActionWindowOptions = {},
): Promise<Omit<ObservationPayload, 'snapshot'>> {
  const timeoutMs = options.timeoutMs ?? OBSERVATION_SETTLE_TIMEOUT_MS;
  const pollIntervalMs = options.pollIntervalMs ?? OBSERVATION_POLL_INTERVAL_MS;
  const emptyWindowGraceMs =
    options.emptyWindowGraceMs ?? OBSERVATION_EMPTY_WINDOW_GRACE_MS;
  const now = options.now ?? Date.now;
  const startedAt = now();
  const deadline = startedAt + Math.max(0, timeoutMs);
  const graceDeadline = startedAt + Math.min(emptyWindowGraceMs, timeoutMs);

  // 已观测到的请求状态（跨导航桶累积）：新桶里的 stableId 可能从未出现在旧桶中，
  // 也可能在导航前已被采集。两个集合都保留，避免导航后丢掉窗口前半段的请求。
  const states = new Map<number, RequestState>();
  let pageErrors: string[] = [];
  let settled = false;
  // 最后一次窗口内出现新请求或请求结束的时间：请求事件是异步到达的，
  // 已有请求都结束时仍需等一个静默期，否则稍晚登记的请求会被漏掉。
  let quietSince = startedAt;

  for (;;) {
    const collected = probe.collect();
    pageErrors = [...new Set([...pageErrors, ...collected.pageErrors])];
    let sawNewRequest = false;
    for (const item of collected.requests) {
      const resourceType = safeRead(
        item.request.resourceType?.bind(item.request),
        'other',
      );
      if (!isObservedResourceType(resourceType)) continue;
      if (!states.has(item.stableId)) {
        states.set(
          item.stableId,
          createState({id: item.stableId, request: item.request}),
        );
        sawNewRequest = true;
      }
    }
    if (sawNewRequest) quietSince = now();

    const pendingWatches = [...states.values()]
      .filter(state => !state.done)
      .map(state => watch(state));
    if (pendingWatches.length === 0) {
      const quietRemaining = quietSince + emptyWindowGraceMs - now();
      if (quietRemaining <= 0) {
        // 静默期结束：窗口内没有新请求，已观测到的请求也都已结束
        settled = states.size > 0 || now() >= graceDeadline;
        break;
      }
      const remaining = deadline - now();
      if (remaining <= 0) break;
      await sleep(Math.min(pollIntervalMs, quietRemaining, remaining));
      continue;
    }
    const pendingBefore = pendingWatches.length;
    const remaining = deadline - now();
    if (remaining <= 0) break;
    await Promise.race([
      Promise.all(pendingWatches),
      sleep(Math.min(pollIntervalMs, remaining)),
    ]);
    const pendingAfter = [...states.values()].filter(s => !s.done).length;
    if (pendingAfter !== pendingBefore) quietSince = now();
  }

  const requests: ObservedRequestSummary[] = [];
  const pending: ObservedRequestSummary[] = [];
  const failed: ObservedRequestSummary[] = [];
  for (const state of states.values()) {
    const summary = finalize(state);
    requests.push(summary);
    if (!state.done) pending.push(summary);
    if (summary.error !== undefined) failed.push(summary);
  }
  settled = settled || pending.length === 0;

  return {
    waitedMs: Math.max(0, now() - startedAt),
    settled,
    requests,
    pending,
    failed,
    pageErrors,
  };
}

export interface ObservationInput {
  waitedMs: number;
  settled: boolean;
  requests: ObservedRequestSummary[];
  pending: ObservedRequestSummary[];
  failed: ObservedRequestSummary[];
  pageErrors: string[];
  snapshot?: ObservationSnapshotDelta;
}

/**
 * 组装 observation 负载（字段顺序稳定，便于 CLI/脚本消费）。
 */
export function buildObservation(input: ObservationInput): ObservationPayload {
  return {
    waitedMs: input.waitedMs,
    settled: input.settled,
    requests: input.requests,
    pending: input.pending,
    failed: input.failed,
    pageErrors: [...input.pageErrors],
    ...(input.snapshot ? {snapshot: input.snapshot} : {}),
  };
}

/** structuredContent.observation 的形状守卫（替代盲 cast）。 */
export function isObservationPayload(
  value: unknown,
): value is ObservationPayload {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const candidate = value as Partial<ObservationPayload>;
  return (
    typeof candidate.waitedMs === 'number' &&
    typeof candidate.settled === 'boolean' &&
    Array.isArray(candidate.requests) &&
    Array.isArray(candidate.pending) &&
    Array.isArray(candidate.failed) &&
    Array.isArray(candidate.pageErrors)
  );
}
