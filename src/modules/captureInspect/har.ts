/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

export interface CapturedHeader {
  name: string;
  value: string;
}

export interface CapturedRequest {
  method: string;
  url: string;
  httpVersion?: string;
  headers?: CapturedHeader[];
  queryString?: CapturedHeader[];
  bodySize?: number;
  postDataMimeType?: string;
  postDataText?: string;
}

export interface CapturedResponse {
  status: number;
  statusText?: string;
  httpVersion?: string;
  headers?: CapturedHeader[];
  mimeType?: string;
  contentSize?: number;
  bodyText?: string;
}

export interface CapturedRecord {
  index: number;
  source: 'har' | 'saz';
  startedDateTime?: string;
  timeMs?: number;
  resourceType?: string;
  request: CapturedRequest;
  response: CapturedResponse;
}

export interface NetworkCaptureInspection {
  format: 'har' | 'saz';
  recordCount: number;
  records: CapturedRecord[];
  metadata?: Record<string, unknown>;
  warnings: string[];
}

export interface HarParseOptions {
  includeBodies?: boolean;
  maxBodyChars?: number;
}

export class CaptureParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CaptureParseError';
  }
}

const DEFAULT_MAX_BODY_CHARS = 2000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toHeaderList(value: unknown): CapturedHeader[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: CapturedHeader[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    const name = typeof item.name === 'string' ? item.name : '';
    const valueText = typeof item.value === 'string' ? item.value : '';
    if (!name && !valueText) continue;
    out.push({name, value: valueText});
  }
  return out;
}

function clipText(text: string, maxChars: number): string {
  return text.length > maxChars
    ? `${text.slice(0, maxChars)}…[truncated ${text.length - maxChars} chars]`
    : text;
}

/**
 * 解析 HAR 1.2（log.entries）。不联网，仅做结构校验与字段投影。
 */
export function parseHar(
  raw: unknown,
  options: HarParseOptions = {},
): NetworkCaptureInspection {
  if (!isRecord(raw) || !isRecord(raw.log)) {
    throw new CaptureParseError('HAR 格式无效：缺少顶层 log 对象');
  }
  const log = raw.log;
  if (!Array.isArray(log.entries)) {
    throw new CaptureParseError('HAR 格式无效：log.entries 不是数组');
  }
  const warnings: string[] = [];
  const records: CapturedRecord[] = [];
  const maxBodyChars = options.maxBodyChars ?? DEFAULT_MAX_BODY_CHARS;
  const entries = log.entries as unknown[];
  entries.forEach((entry, index) => {
    if (!isRecord(entry)) {
      warnings.push(`entries[${index}] 不是对象，已跳过`);
      return;
    }
    const requestRaw = isRecord(entry.request) ? entry.request : {};
    const responseRaw = isRecord(entry.response) ? entry.response : {};
    const method =
      typeof requestRaw.method === 'string' ? requestRaw.method : '';
    const url = typeof requestRaw.url === 'string' ? requestRaw.url : '';
    if (!method || !url) {
      warnings.push(
        `entries[${index}] 缺少 request.method 或 request.url，已跳过`,
      );
      return;
    }
    const request: CapturedRequest = {method, url};
    if (typeof requestRaw.httpVersion === 'string') {
      request.httpVersion = requestRaw.httpVersion;
    }
    const requestHeaders = toHeaderList(requestRaw.headers);
    if (requestHeaders) request.headers = requestHeaders;
    const queryList = toHeaderList(requestRaw.queryString);
    if (queryList) request.queryString = queryList;
    if (typeof requestRaw.bodySize === 'number') {
      request.bodySize = requestRaw.bodySize;
    }
    if (isRecord(requestRaw.postData)) {
      if (typeof requestRaw.postData.mimeType === 'string') {
        request.postDataMimeType = requestRaw.postData.mimeType;
      }
      if (
        options.includeBodies &&
        typeof requestRaw.postData.text === 'string'
      ) {
        request.postDataText = clipText(requestRaw.postData.text, maxBodyChars);
      }
    }
    const response: CapturedResponse = {
      status: typeof responseRaw.status === 'number' ? responseRaw.status : 0,
    };
    if (typeof responseRaw.statusText === 'string') {
      response.statusText = responseRaw.statusText;
    }
    if (typeof responseRaw.httpVersion === 'string') {
      response.httpVersion = responseRaw.httpVersion;
    }
    const responseHeaders = toHeaderList(responseRaw.headers);
    if (responseHeaders) response.headers = responseHeaders;
    if (isRecord(responseRaw.content)) {
      if (typeof responseRaw.content.mimeType === 'string') {
        response.mimeType = responseRaw.content.mimeType;
      }
      if (typeof responseRaw.content.size === 'number') {
        response.contentSize = responseRaw.content.size;
      }
      if (
        options.includeBodies &&
        typeof responseRaw.content.text === 'string'
      ) {
        response.bodyText = clipText(responseRaw.content.text, maxBodyChars);
      }
    }
    const record: CapturedRecord = {
      index,
      source: 'har',
      request,
      response,
    };
    if (typeof entry.startedDateTime === 'string') {
      record.startedDateTime = entry.startedDateTime;
    }
    if (typeof entry.time === 'number') record.timeMs = entry.time;
    if (typeof entry._resourceType === 'string') {
      record.resourceType = entry._resourceType;
    }
    records.push(record);
  });
  const metadata: Record<string, unknown> = {};
  if (typeof log.version === 'string') metadata.version = log.version;
  if (isRecord(log.creator)) metadata.creator = log.creator;
  if (Array.isArray(log.pages)) {
    metadata.pageCount = log.pages.length;
  } else if (isRecord(log.pages)) {
    metadata.pageCount = Object.keys(log.pages).length;
  }
  return {
    format: 'har',
    recordCount: records.length,
    records,
    metadata,
    warnings,
  };
}
