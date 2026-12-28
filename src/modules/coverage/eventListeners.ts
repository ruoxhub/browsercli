/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * CDP DOMDebugger.getEventListeners 结果投影（纯逻辑，便于单测）。
 */

export interface EventListenerRecord {
  type: string;
  useCapture: boolean;
  passive: boolean;
  once: boolean;
  scriptId?: string;
  lineNumber?: number;
  columnNumber?: number;
  handlerName?: string;
  backendNodeId?: number;
  originalHandler?: {
    scriptId?: string;
    lineNumber?: number;
    columnNumber?: number;
  };
}

export interface EventListenerSummary {
  total: number;
  captureCount: number;
  passiveCount: number;
  onceCount: number;
  byType: Record<string, number>;
  listenerCount: number;
}

export interface EventListenerProjection {
  listeners: EventListenerRecord[];
  summary: EventListenerSummary;
  truncated: boolean;
}

export interface EventListenerProjectionOptions {
  maxListeners?: number;
  types?: string[];
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function mapLocation(
  raw: unknown,
): {scriptId?: string; lineNumber?: number; columnNumber?: number} | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const location = raw as Record<string, unknown>;
  const scriptId = asString(location.scriptId);
  const lineNumber = asNumber(location.lineNumber);
  const columnNumber = asNumber(location.columnNumber);
  if (
    scriptId === undefined &&
    lineNumber === undefined &&
    columnNumber === undefined
  ) {
    return undefined;
  }
  return {scriptId, lineNumber, columnNumber};
}

/** 将单个 CDP listener 对象投影为稳定字段（忽略 handler 远程对象）。 */
export function projectEventListener(raw: unknown): EventListenerRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const listener = raw as Record<string, unknown>;
  const type = asString(listener.type);
  if (!type) return null;
  const handler = listener.handler;
  let handlerName: string | undefined;
  if (handler && typeof handler === 'object') {
    const h = handler as Record<string, unknown>;
    handlerName = asString(h.description) ?? asString(h.className);
  }
  const record: EventListenerRecord = {
    type,
    useCapture: Boolean(listener.useCapture),
    passive: Boolean(listener.passive),
    once: Boolean(listener.once),
  };
  const scriptId = asString(listener.scriptId);
  if (scriptId !== undefined) record.scriptId = scriptId;
  const lineNumber = asNumber(listener.lineNumber);
  if (lineNumber !== undefined) record.lineNumber = lineNumber;
  const columnNumber = asNumber(listener.columnNumber);
  if (columnNumber !== undefined) record.columnNumber = columnNumber;
  if (handlerName !== undefined) record.handlerName = handlerName;
  const backendNodeId = asNumber(listener.backendNodeId);
  if (backendNodeId !== undefined) record.backendNodeId = backendNodeId;
  const originalHandler = mapLocation(listener.originalHandler);
  if (originalHandler) record.originalHandler = originalHandler;
  return record;
}

export function summarizeEventListeners(
  listeners: EventListenerRecord[],
): EventListenerSummary {
  const byType: Record<string, number> = Object.create(null);
  let captureCount = 0;
  let passiveCount = 0;
  let onceCount = 0;
  for (const listener of listeners) {
    byType[listener.type] = (byType[listener.type] ?? 0) + 1;
    if (listener.useCapture) captureCount += 1;
    if (listener.passive) passiveCount += 1;
    if (listener.once) onceCount += 1;
  }
  return {
    total: listeners.length,
    captureCount,
    passiveCount,
    onceCount,
    byType,
    listenerCount: listeners.length,
  };
}

export function projectEventListeners(
  rawListeners: unknown,
  options: EventListenerProjectionOptions = {},
): EventListenerProjection {
  const maxListeners = options.maxListeners ?? 200;
  const typeFilter =
    options.types && options.types.length > 0
      ? new Set(options.types)
      : undefined;
  const list = Array.isArray(rawListeners) ? rawListeners : [];
  const mapped: EventListenerRecord[] = [];
  for (const raw of list) {
    const record = projectEventListener(raw);
    if (!record) continue;
    if (typeFilter && !typeFilter.has(record.type)) continue;
    mapped.push(record);
  }
  const truncated = mapped.length > maxListeners;
  const listeners = truncated ? mapped.slice(0, maxListeners) : mapped;
  return {
    listeners,
    summary: summarizeEventListeners(mapped),
    truncated,
  };
}
