/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import {sha256Hex} from '../webStatic/scriptSources.js';

export type InspectPageSection =
  | 'snapshot'
  | 'scripts'
  | 'resources'
  | 'console'
  | 'network'
  | 'websockets'
  | 'storage'
  | 'workers';

export interface InspectPageConsoleRecord {
  type: string;
  text: string;
  url?: string;
  lineNumber?: number;
  timestamp?: number;
}

export interface InspectPageNetworkRecord {
  url: string;
  method: string;
  resourceType?: string;
  status?: number;
  failure?: string;
  timestamp?: number;
}

export interface InspectPageWebSocketFrame {
  direction?: string;
  size: number;
  timestamp?: number;
}

export interface InspectPageWebSocket {
  url: string;
  frames: InspectPageWebSocketFrame[];
}

export interface InspectPageScript {
  src?: string | null;
  inline: boolean;
  type?: string | null;
  id?: string | null;
  textLength: number;
  source?: string;
}

export interface InspectPageResource {
  name: string;
  initiatorType?: string | null;
  durationMs?: number;
  transferSize?: number;
}

export interface InspectPageWorker {
  kind: string;
  scope?: string;
  scriptUrl?: string | null;
}

export interface InspectPageCaptureInput {
  url: string;
  title?: string;
  snapshot?: {snapshotId?: string; formattedText: string; nodeCount: number};
  console?: InspectPageConsoleRecord[];
  network?: InspectPageNetworkRecord[];
  websockets?: InspectPageWebSocket[];
  scripts?: InspectPageScript[];
  resources?: InspectPageResource[];
  workers?: InspectPageWorker[];
  storage?: {
    cookies?: Record<string, string>;
    local?: Record<string, string>;
    session?: Record<string, string>;
  };
  unavailable?: string[];
}

export interface InspectPageLimits {
  maxConsole?: number;
  maxNetwork?: number;
  maxWebSockets?: number;
  maxWebSocketFrames?: number;
  maxScripts?: number;
  maxResources?: number;
  maxStorageEntries?: number;
}

export interface InspectPageCaptureOptions extends InspectPageLimits {
  includeScriptSources?: boolean;
  includeStorageValues?: boolean;
  observationMs?: number;
}

export interface InspectPageStorageEntry {
  key: string;
  bytes: number;
  fingerprint: string;
  value?: string;
}

export interface InspectPageStorageArea {
  count: number;
  keys: string[];
  entries: InspectPageStorageEntry[];
}

export interface InspectPageCapture {
  capturedAt: string;
  observationMs: number;
  url: string;
  title?: string;
  completeness: 'complete' | 'truncated' | 'partial';
  truncation: string[];
  excluded: Record<string, number>;
  unavailable: string[];
  snapshot?: {snapshotId?: string; nodeCount: number; formattedText: string};
  console: {
    total: number;
    included: number;
    messages: InspectPageConsoleRecord[];
  };
  network: {
    total: number;
    included: number;
    requests: InspectPageNetworkRecord[];
  };
  websockets: {
    total: number;
    totalFrames: number;
    totalBytes: number;
    connections: InspectPageWebSocket[];
  };
  scripts: {total: number; included: number; items: InspectPageScript[]};
  resources: {total: number; included: number; items: InspectPageResource[]};
  workers: {total: number; items: InspectPageWorker[]};
  storage: {
    cookies?: InspectPageStorageArea;
    localStorage?: InspectPageStorageArea;
    sessionStorage?: InspectPageStorageArea;
  };
  summary: {
    console: number;
    network: number;
    websockets: number;
    scripts: number;
    resources: number;
    workers: number;
    storageKeys: number;
    snapshotNodes?: number;
  };
}

const DEFAULT_LIMITS = {
  maxConsole: 200,
  maxNetwork: 200,
  maxWebSockets: 50,
  maxWebSocketFrames: 100,
  maxScripts: 200,
  maxResources: 200,
  maxStorageEntries: 200,
};

/**
 * 计算 WebSocket 帧的真实字节数：
 * - opcode === 2（二进制帧）：payloadData 为 base64 编码，按 base64 解码后的字节数计算；
 * - 其他（如 opcode === 1 文本帧）：按 UTF-8 字节数计算。
 */
export function computeWebSocketFrameByteSize(
  payloadData: string | undefined,
  opcode: number,
): number {
  if (!payloadData) return 0;
  if (opcode === 2) {
    return Buffer.byteLength(payloadData, 'base64');
  }
  return Buffer.byteLength(payloadData, 'utf8');
}

function limitList<T>(
  items: T[],
  limit: number,
  label: string,
  truncation: string[],
  excluded: Record<string, number>,
): T[] {
  if (items.length <= limit) return items;
  truncation.push(label);
  excluded[label] = items.length - limit;
  return items.slice(0, limit);
}

function buildArea(
  values: Record<string, string>,
  limit: number,
  includeValues: boolean,
  label: string,
  truncation: string[],
  excluded: Record<string, number>,
): InspectPageStorageArea {
  const allKeys = Object.keys(values);
  const sortedKeys = [...allKeys].sort();
  const limitedKeys = limitList(sortedKeys, limit, label, truncation, excluded);
  const entries: InspectPageStorageEntry[] = limitedKeys.map(key => {
    const value = values[key] ?? '';
    return {
      key,
      bytes: Buffer.byteLength(value, 'utf8'),
      fingerprint: sha256Hex(value).slice(0, 16),
      ...(includeValues ? {value} : {}),
    };
  });
  return {count: allKeys.length, keys: sortedKeys, entries};
}

/**
 * 组合采集数据，应用上限并计算完整性状态。
 */
export function buildInspectPageCapture(
  input: InspectPageCaptureInput,
  options: InspectPageCaptureOptions = {},
): InspectPageCapture {
  const limits = {
    maxConsole: options.maxConsole ?? DEFAULT_LIMITS.maxConsole,
    maxNetwork: options.maxNetwork ?? DEFAULT_LIMITS.maxNetwork,
    maxWebSockets: options.maxWebSockets ?? DEFAULT_LIMITS.maxWebSockets,
    maxWebSocketFrames:
      options.maxWebSocketFrames ?? DEFAULT_LIMITS.maxWebSocketFrames,
    maxScripts: options.maxScripts ?? DEFAULT_LIMITS.maxScripts,
    maxResources: options.maxResources ?? DEFAULT_LIMITS.maxResources,
    maxStorageEntries:
      options.maxStorageEntries ?? DEFAULT_LIMITS.maxStorageEntries,
  };
  const truncation: string[] = [];
  const excluded: Record<string, number> = {};
  const unavailable = input.unavailable ?? [];

  const consoleMessages = limitList(
    input.console ?? [],
    limits.maxConsole,
    'console',
    truncation,
    excluded,
  );
  const networkRequests = limitList(
    input.network ?? [],
    limits.maxNetwork,
    'network',
    truncation,
    excluded,
  );

  const allWebsockets = input.websockets ?? [];
  const limitedConnections = limitList(
    allWebsockets,
    limits.maxWebSockets,
    'websockets',
    truncation,
    excluded,
  );
  let totalFrames = 0;
  let totalBytes = 0;
  for (const socket of allWebsockets) {
    totalFrames += socket.frames.length;
    for (const frame of socket.frames) totalBytes += frame.size;
  }
  const websocketConnections = limitedConnections.map(socket => {
    const frames = limitList(
      socket.frames,
      limits.maxWebSocketFrames,
      `websockets.frames:${socket.url}`,
      truncation,
      excluded,
    );
    return {url: socket.url, frames};
  });

  const scriptItems = limitList(
    input.scripts ?? [],
    limits.maxScripts,
    'scripts',
    truncation,
    excluded,
  ).map(script => {
    if (options.includeScriptSources) return script;
    const {source: _source, ...rest} = script;
    return rest;
  });

  const resourceItems = limitList(
    input.resources ?? [],
    limits.maxResources,
    'resources',
    truncation,
    excluded,
  );
  const workerItems = input.workers ?? [];

  const storage: InspectPageCapture['storage'] = {};
  if (input.storage?.cookies) {
    storage.cookies = buildArea(
      input.storage.cookies,
      limits.maxStorageEntries,
      options.includeStorageValues ?? false,
      'storage.cookies',
      truncation,
      excluded,
    );
  }
  if (input.storage?.local) {
    storage.localStorage = buildArea(
      input.storage.local,
      limits.maxStorageEntries,
      options.includeStorageValues ?? false,
      'storage.localStorage',
      truncation,
      excluded,
    );
  }
  if (input.storage?.session) {
    storage.sessionStorage = buildArea(
      input.storage.session,
      limits.maxStorageEntries,
      options.includeStorageValues ?? false,
      'storage.sessionStorage',
      truncation,
      excluded,
    );
  }

  const storageKeys =
    (storage.cookies?.entries.length ?? 0) +
    (storage.localStorage?.entries.length ?? 0) +
    (storage.sessionStorage?.entries.length ?? 0);

  let completeness: InspectPageCapture['completeness'];
  if (unavailable.length > 0) {
    completeness = 'partial';
  } else if (truncation.length > 0) {
    completeness = 'truncated';
  } else {
    completeness = 'complete';
  }

  return {
    capturedAt: new Date().toISOString(),
    observationMs: options.observationMs ?? 0,
    url: input.url,
    ...(input.title ? {title: input.title} : {}),
    completeness,
    truncation,
    excluded,
    unavailable,
    ...(input.snapshot
      ? {
          snapshot: {
            ...(input.snapshot.snapshotId
              ? {snapshotId: input.snapshot.snapshotId}
              : {}),
            nodeCount: input.snapshot.nodeCount,
            formattedText: input.snapshot.formattedText,
          },
        }
      : {}),
    console: {
      total: (input.console ?? []).length,
      included: consoleMessages.length,
      messages: consoleMessages,
    },
    network: {
      total: (input.network ?? []).length,
      included: networkRequests.length,
      requests: networkRequests,
    },
    websockets: {
      total: allWebsockets.length,
      totalFrames,
      totalBytes,
      connections: websocketConnections,
    },
    scripts: {
      total: (input.scripts ?? []).length,
      included: scriptItems.length,
      items: scriptItems,
    },
    resources: {
      total: (input.resources ?? []).length,
      included: resourceItems.length,
      items: resourceItems,
    },
    workers: {total: workerItems.length, items: workerItems},
    storage,
    summary: {
      console: consoleMessages.length,
      network: networkRequests.length,
      websockets: limitedConnections.length,
      scripts: scriptItems.length,
      resources: resourceItems.length,
      workers: workerItems.length,
      storageKeys,
      ...(input.snapshot ? {snapshotNodes: input.snapshot.nodeCount} : {}),
    },
  };
}

export interface InspectPageSummary {
  capturedAt: string;
  url: string;
  title?: string;
  completeness: InspectPageCapture['completeness'];
  truncation: string[];
  excluded: Record<string, number>;
  unavailable: string[];
  summary: InspectPageCapture['summary'];
  scripts: {
    total: number;
    included: number;
    sources: Array<{src?: string | null; inline: boolean; textLength: number}>;
  };
  storage: {
    cookies?: {count: number; keys: string[]};
    localStorage?: {count: number; keys: string[]};
    sessionStorage?: {count: number; keys: string[]};
  };
}

/**
 * 生成 inspect_page 的 summary 投影（省略 DOM 快照文本与详细条目）。
 */
export function summarizeInspectPageCapture(
  capture: InspectPageCapture,
): InspectPageSummary {
  const areaSummary = (area?: InspectPageStorageArea) =>
    area ? {count: area.count, keys: area.keys} : undefined;
  return {
    capturedAt: capture.capturedAt,
    url: capture.url,
    ...(capture.title ? {title: capture.title} : {}),
    completeness: capture.completeness,
    truncation: capture.truncation,
    excluded: capture.excluded,
    unavailable: capture.unavailable,
    summary: capture.summary,
    scripts: {
      total: capture.scripts.total,
      included: capture.scripts.included,
      sources: capture.scripts.items.map(item => ({
        src: item.src,
        inline: item.inline,
        textLength: item.textLength,
      })),
    },
    storage: {
      ...(capture.storage.cookies
        ? {cookies: areaSummary(capture.storage.cookies)}
        : {}),
      ...(capture.storage.localStorage
        ? {localStorage: areaSummary(capture.storage.localStorage)}
        : {}),
      ...(capture.storage.sessionStorage
        ? {sessionStorage: areaSummary(capture.storage.sessionStorage)}
        : {}),
    },
  };
}
