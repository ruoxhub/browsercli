/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import type {CapturedRecord, NetworkCaptureInspection} from './har.js';

export interface ApiSurfaceGroup {
  method: string;
  origin: string;
  template: string;
  count: number;
  statuses: number[];
  mimeTypes: string[];
  queryParameterNames?: string[];
}

export interface ApiSurfaceOptions {
  offset?: number;
  limit?: number;
  includeQueryParameterNames?: boolean;
}

export interface ApiSurfaceResult {
  totalGroups: number;
  offset: number;
  limit: number;
  includeQueryParameterNames: boolean;
  groups: ApiSurfaceGroup[];
  warnings: string[];
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_RE = /^[0-9a-f]{8,}$/i;
const NUMERIC_RE = /^\d+$/;

/** 将路径段中的常见标识符替换为占位符，得到稳定的 path template。 */
export function templatizePath(pathname: string): string {
  const segments = pathname.split('/');
  return segments
    .map(segment => {
      if (!segment) return segment;
      if (UUID_RE.test(segment)) return '{uuid}';
      if (NUMERIC_RE.test(segment)) return '{id}';
      if (HEX_RE.test(segment)) return '{hex}';
      return segment;
    })
    .join('/');
}

function safeOrigin(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
}

function safePathname(url: string): string {
  try {
    return new URL(url).pathname || '/';
  } catch {
    return url.split(/[?#]/)[0] || '/';
  }
}

function safeQueryNames(url: string): string[] {
  try {
    const parsed = new URL(url);
    return [...new Set([...parsed.searchParams.keys()])].sort();
  } catch {
    return [];
  }
}

/**
 * 由采集记录派生 API surface（method + origin + path template 分组）。
 * 不复制 query 值、fragment、header 或 body。
 */
export function buildApiSurface(
  capture: NetworkCaptureInspection | CapturedRecord[],
  options: ApiSurfaceOptions = {},
): ApiSurfaceResult {
  const records = Array.isArray(capture) ? capture : capture.records;
  const warnings = Array.isArray(capture) ? [] : [...capture.warnings];
  const offset = options.offset ?? 0;
  const limit = options.limit ?? 50;
  const includeQueryParameterNames =
    options.includeQueryParameterNames ?? false;
  const map = new Map<
    string,
    {
      group: ApiSurfaceGroup;
      statuses: Set<number>;
      mimeTypes: Set<string>;
      queryNames: Set<string>;
    }
  >();

  for (const record of records) {
    const origin = safeOrigin(record.request.url);
    const template = templatizePath(safePathname(record.request.url));
    const method = record.request.method.toUpperCase();
    const key = `${origin}\u0000${template}\u0000${method}`;
    let entry = map.get(key);
    if (!entry) {
      entry = {
        group: {
          method,
          origin,
          template,
          count: 0,
          statuses: [],
          mimeTypes: [],
        },
        statuses: new Set(),
        mimeTypes: new Set(),
        queryNames: new Set(),
      };
      map.set(key, entry);
    }
    entry.group.count += 1;
    if (record.response.status) entry.statuses.add(record.response.status);
    if (record.response.mimeType) entry.mimeTypes.add(record.response.mimeType);
    if (includeQueryParameterNames) {
      for (const name of safeQueryNames(record.request.url)) {
        entry.queryNames.add(name);
      }
    }
  }

  const groups = [...map.values()]
    .map(entry => {
      const group: ApiSurfaceGroup = {
        ...entry.group,
        statuses: [...entry.statuses].sort((a, b) => a - b),
        mimeTypes: [...entry.mimeTypes].sort(),
      };
      if (includeQueryParameterNames) {
        group.queryParameterNames = [...entry.queryNames].sort();
      }
      return group;
    })
    .sort((a, b) => {
      if (a.origin !== b.origin) return a.origin < b.origin ? -1 : 1;
      if (a.template !== b.template) return a.template < b.template ? -1 : 1;
      return a.method < b.method ? -1 : a.method > b.method ? 1 : 0;
    });

  return {
    totalGroups: groups.length,
    offset,
    limit,
    includeQueryParameterNames,
    groups: groups.slice(offset, offset + limit),
    warnings,
  };
}

export interface CaptureSummary {
  format: string;
  recordCount: number;
  origins: Array<{origin: string; count: number}>;
  methods: Record<string, number>;
  statusClasses: Record<string, number>;
  mimeTypes: Array<{mimeType: string; count: number}>;
  totalResponseBytes: number;
  unknownResponseSizeCount: number;
  metadata?: Record<string, unknown>;
  warnings: string[];
}

export function summarizeCapture(
  capture: NetworkCaptureInspection,
): CaptureSummary {
  const origins = new Map<string, number>();
  const methods: Record<string, number> = {};
  const statusClasses: Record<string, number> = {};
  const mimeTypes = new Map<string, number>();
  let totalResponseBytes = 0;
  let unknownResponseSizeCount = 0;
  for (const record of capture.records) {
    const origin = safeOrigin(record.request.url) || '(invalid)';
    origins.set(origin, (origins.get(origin) ?? 0) + 1);
    const method = record.request.method.toUpperCase();
    methods[method] = (methods[method] ?? 0) + 1;
    const status = record.response.status;
    const key =
      status >= 100 && status < 600
        ? `${Math.floor(status / 100)}xx`
        : 'unknown';
    statusClasses[key] = (statusClasses[key] ?? 0) + 1;
    const mime = record.response.mimeType ?? 'unknown';
    mimeTypes.set(mime, (mimeTypes.get(mime) ?? 0) + 1);
    const size = record.response.contentSize;
    if (typeof size === 'number' && Number.isFinite(size) && size >= 0) {
      totalResponseBytes += size;
    } else {
      unknownResponseSizeCount += 1;
    }
  }
  return {
    format: capture.format,
    recordCount: capture.recordCount,
    origins: [...origins.entries()]
      .map(([origin, count]) => ({origin, count}))
      .sort((a, b) => b.count - a.count || (a.origin < b.origin ? -1 : 1)),
    methods,
    statusClasses,
    mimeTypes: [...mimeTypes.entries()]
      .map(([mimeType, count]) => ({mimeType, count}))
      .sort((a, b) => b.count - a.count),
    totalResponseBytes,
    unknownResponseSizeCount,
    ...(capture.metadata ? {metadata: capture.metadata} : {}),
    warnings: [...capture.warnings],
  };
}
