/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  type CapturedHeader,
  type CapturedRecord,
  type NetworkCaptureInspection,
} from './har.js';
import {readZipEntries} from './zip.js';

const DEFAULT_MAX_BODY_CHARS = 2000;

interface RawSessionPart {
  request?: string;
  response?: string;
  metadata?: string;
}

function splitHeadBody(text: string): {head: string; body: string} {
  const index = text.indexOf('\r\n\r\n');
  const altIndex = index === -1 ? text.indexOf('\n\n') : -1;
  if (index !== -1) {
    return {head: text.slice(0, index), body: text.slice(index + 4)};
  }
  if (altIndex !== -1) {
    return {head: text.slice(0, altIndex), body: text.slice(altIndex + 2)};
  }
  return {head: text, body: ''};
}

function parseHeaderLines(lines: string[]): CapturedHeader[] {
  const headers: CapturedHeader[] = [];
  for (const line of lines) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    headers.push({
      name: line.slice(0, colon).trim(),
      value: line.slice(colon + 1).trim(),
    });
  }
  return headers;
}

function headerValue(
  headers: CapturedHeader[],
  name: string,
): string | undefined {
  const target = name.toLowerCase();
  const found = headers.find(header => header.name.toLowerCase() === target);
  return found?.value;
}

function clip(text: string, maxChars: number): string {
  return text.length > maxChars
    ? `${text.slice(0, maxChars)}…[truncated ${text.length - maxChars} chars]`
    : text;
}

function parseSazRequest(
  text: string,
  includeBodies: boolean,
  maxBodyChars: number,
): {
  method: string;
  url: string;
  headers: CapturedHeader[];
  bodySize: number;
  postDataText?: string;
} | null {
  const {head, body} = splitHeadBody(text);
  const lines = head.split(/\r?\n/);
  const requestLine = lines.shift() ?? '';
  const match = /^([A-Z]+)\s+(\S+)\s+HTTP\/([\d.]+)/.exec(requestLine.trim());
  if (!match) return null;
  const method = match[1];
  const target = match[2];
  const headers = parseHeaderLines(lines);
  const host = headerValue(headers, 'host') ?? '';
  const isTunnel = method === 'CONNECT';
  const url = isTunnel
    ? target
    : /^https?:\/\//i.test(target)
      ? target
      : `http://${host}${target.startsWith('/') ? '' : '/'}${target}`;
  return {
    method,
    url,
    headers,
    bodySize: Buffer.byteLength(body, 'utf8'),
    ...(includeBodies && body ? {postDataText: clip(body, maxBodyChars)} : {}),
  };
}

function parseSazResponse(
  text: string,
  includeBodies: boolean,
  maxBodyChars: number,
): {
  status: number;
  statusText: string;
  headers: CapturedHeader[];
  bodySize: number;
  bodyText?: string;
} {
  const {head, body} = splitHeadBody(text);
  const lines = head.split(/\r?\n/);
  const statusLine = lines.shift() ?? '';
  const match = /^HTTP\/[\d.]+\s+(\d{3})\s*(.*)$/.exec(statusLine.trim());
  const status = match ? Number(match[1]) : 0;
  const statusText = match ? match[2].trim() : '';
  return {
    status,
    statusText,
    headers: parseHeaderLines(lines),
    bodySize: Buffer.byteLength(body, 'utf8'),
    ...(includeBodies && body ? {bodyText: clip(body, maxBodyChars)} : {}),
  };
}

export interface SazParseOptions {
  includeBodies?: boolean;
  maxBodyChars?: number;
}

/**
 * 解析 Fiddler Session Archive Zip (.saz)。文件名约定：raw/NNN_c.txt 客户端请求、
 * raw/NNN_s.txt 服务端响应、raw/NNN_m.xml 元数据。
 */
export function parseSaz(
  buffer: Buffer,
  options: SazParseOptions = {},
): NetworkCaptureInspection {
  const includeBodies = options.includeBodies ?? false;
  const maxBodyChars = options.maxBodyChars ?? DEFAULT_MAX_BODY_CHARS;
  const entries = readZipEntries(buffer);
  const sessions = new Map<string, RawSessionPart>();
  const warnings: string[] = [];
  for (const entry of entries) {
    const normalized = entry.name.replace(/\\/g, '/');
    const match = /^(?:.*\/)?(\d+)_([a-z])\.txt$/i.exec(normalized);
    if (!match) continue;
    const id = match[1];
    const kind = match[2].toLowerCase();
    const part = sessions.get(id) ?? {};
    const text = entry.data.toString('utf8');
    if (kind === 'c') part.request = text;
    else if (kind === 's') part.response = text;
    else if (kind === 'm') part.metadata = text;
    sessions.set(id, part);
  }
  if (sessions.size === 0) {
    warnings.push('SAZ 中未找到 raw/NNN_c.txt 与 raw/NNN_s.txt 会话条目');
  }
  const ids = [...sessions.keys()].sort((a, b) => Number(a) - Number(b));
  const records: CapturedRecord[] = [];
  for (const id of ids) {
    const part = sessions.get(id) ?? {};
    if (!part.request) {
      warnings.push(`会话 ${id} 缺少客户端请求（_c.txt），已跳过`);
      continue;
    }
    const parsedRequest = parseSazRequest(
      part.request,
      includeBodies,
      maxBodyChars,
    );
    if (!parsedRequest) {
      warnings.push(`会话 ${id} 请求行无法解析，已跳过`);
      continue;
    }
    const parsedResponse = part.response
      ? parseSazResponse(part.response, includeBodies, maxBodyChars)
      : {status: 0, statusText: '', headers: [], bodySize: 0};
    const record: CapturedRecord = {
      index: records.length,
      source: 'saz',
      request: {
        method: parsedRequest.method,
        url: parsedRequest.url,
        headers: parsedRequest.headers,
        bodySize: parsedRequest.bodySize,
        ...(parsedRequest.postDataText !== undefined
          ? {postDataText: parsedRequest.postDataText}
          : {}),
      },
      response: {
        status: parsedResponse.status,
        ...(parsedResponse.statusText
          ? {statusText: parsedResponse.statusText}
          : {}),
        headers: parsedResponse.headers,
        contentSize: parsedResponse.bodySize,
        ...(parsedResponse.bodyText !== undefined
          ? {bodyText: parsedResponse.bodyText}
          : {}),
        ...((): {mimeType?: string} => {
          const mime = headerValue(parsedResponse.headers, 'content-type');
          return mime ? {mimeType: mime} : {};
        })(),
      },
    };
    records.push(record);
  }
  return {
    format: 'saz',
    recordCount: records.length,
    records,
    metadata: {sessionCount: sessions.size, entryCount: entries.length},
    warnings,
  };
}
