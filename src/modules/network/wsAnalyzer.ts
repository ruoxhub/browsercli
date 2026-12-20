/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Pure WebSocket frame analysis and payload decoding (L1 domain logic).
 * Presentation formatting lives in `src/formatters/websocketFormatter.ts`.
 */

import type {WebSocketFrame} from './NetworkTypes.js';
import type {
  MessageGroupV2,
  SizeCategory,
  TrafficSummary,
  WsDecodeMode,
} from './types.js';

export type {MessageGroupV2, SizeCategory, TrafficSummary, WsDecodeMode};

export interface WsDecodeResult {
  decodeType: 'json' | 'protobuf-embedded-json' | 'protobuf' | 'text' | 'raw';
  decodedJson?: unknown;
}

/**
 * Base64 to Hex string (first N bytes)
 */
export function base64ToHex(base64: string, maxBytes = 4): string {
  try {
    const binary = atob(base64);
    let hex = '';
    for (let i = 0; i < binary.length && i < maxBytes; i++) {
      hex += binary.charCodeAt(i).toString(16).padStart(2, '0');
    }
    return hex;
  } catch {
    return '';
  }
}

/**
 * Get first 4 bytes as hex string
 */
export function getHead4B(payload: string, opcode: number): string {
  if (opcode === 2 || payload.match(/^[A-Za-z0-9+/]+=*$/)) {
    return base64ToHex(payload, 4);
  }
  let hex = '';
  for (let i = 0; i < Math.min(payload.length, 4); i++) {
    hex += payload.charCodeAt(i).toString(16).padStart(2, '0');
  }
  return hex;
}

/**
 * Get size category based on payload size
 */
export function getSizeCategory(size: number): SizeCategory {
  if (size < 32) return 'tiny';
  if (size < 128) return 'small';
  if (size < 512) return 'medium';
  if (size < 2048) return 'large';
  return 'xlarge';
}

/**
 * Guess message type hint based on head 4 bytes
 */
export function guessHintFromHead(head4B: string): string {
  if (!head4B) return '-';

  // Gzip magic number: 1f 8b
  if (head4B.startsWith('1f8b')) return 'Gzip';

  // Protobuf field markers (common patterns)
  if (
    head4B.startsWith('08') ||
    head4B.startsWith('0a') ||
    head4B.startsWith('10') ||
    head4B.startsWith('12') ||
    head4B.startsWith('18') ||
    head4B.startsWith('1a') ||
    head4B.startsWith('20') ||
    head4B.startsWith('22')
  ) {
    return 'Protobuf';
  }

  // JSON: starts with { (0x7b) or [ (0x5b)
  if (head4B.startsWith('7b') || head4B.startsWith('5b')) return 'JSON';

  // MessagePack: fixmap (0x80-0x8f), fixarray (0x90-0x9f), fixstr (0xa0-0xbf)
  const firstByte = parseInt(head4B.slice(0, 2), 16);
  if (firstByte >= 0x80 && firstByte <= 0xbf) return 'MsgPack';

  // Zstd magic: 28 b5 2f fd
  if (head4B === '28b52ffd') return 'Zstd';

  // WebSocket ping/pong (text based)
  if (head4B === '70696e67') return 'ping';
  if (head4B === '706f6e67') return 'pong';

  return '-';
}

/**
 * Generate group ID (A, B, C, ... Z, AA, AB, ...)
 */
export function generateGroupId(index: number): string {
  let id = '';
  let n = index;
  do {
    id = String.fromCharCode(65 + (n % 26)) + id;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return id;
}

/**
 * Analyze WebSocket frames with grouping strategy: Direction + Opcode + SizeCategory
 */
export function analyzeWebSocketFramesV2(
  frames: WebSocketFrame[],
  wsid: number,
  url: string,
): TrafficSummary {
  const sentCount = frames.filter(f => f.direction === 'sent').length;
  const receivedCount = frames.filter(f => f.direction === 'received').length;

  let durationMs = 0;
  if (frames.length > 1) {
    const firstTimestamp = frames[0].timestamp;
    const lastTimestamp = frames[frames.length - 1].timestamp;
    durationMs = lastTimestamp - firstTimestamp;
  }

  // Group by (direction, opcode, sizeCategory). head4B is display-only:
  // including it in the key splits one binary message type into a group per
  // payload value (auto-increment ids, timestamps) instead of one group.
  const groupMap = new Map<
    string,
    {
      direction: 'sent' | 'received';
      head4B: string;
      sizeCategory: SizeCategory;
      indices: number[];
      minSize: number;
      maxSize: number;
    }
  >();

  frames.forEach((frame, index) => {
    const head4B = getHead4B(frame.payloadData, frame.opcode);
    const size = frame.payloadData.length;
    const sizeCategory = getSizeCategory(size);
    const key = `${frame.direction}:${frame.opcode}:${sizeCategory}`;

    if (!groupMap.has(key)) {
      groupMap.set(key, {
        direction: frame.direction,
        head4B,
        sizeCategory,
        indices: [],
        minSize: size,
        maxSize: size,
      });
    }

    const group = groupMap.get(key)!;
    group.indices.push(index);
    group.minSize = Math.min(group.minSize, size);
    group.maxSize = Math.max(group.maxSize, size);
  });

  const groupEntries = Array.from(groupMap.entries());
  groupEntries.sort((a, b) => b[1].indices.length - a[1].indices.length);

  const groups: MessageGroupV2[] = [];
  const groupToIndices = new Map<string, number[]>();

  groupEntries.forEach(([, group], idx) => {
    const id = generateGroupId(idx);
    const hint = guessHintFromHead(group.head4B);
    const sampleIndices = group.indices.slice(0, 3);

    groups.push({
      id,
      direction: group.direction,
      head4B: group.head4B,
      sizeCategory: group.sizeCategory,
      count: group.indices.length,
      minSize: group.minSize,
      maxSize: group.maxSize,
      hint,
      sampleIndices,
    });

    groupToIndices.set(id, group.indices);
  });

  return {
    wsid,
    url,
    durationMs,
    totalFrames: frames.length,
    sentCount,
    receivedCount,
    groups,
    groupToIndices,
  };
}

function base64ToBytes(base64: string): Uint8Array | null {
  try {
    const bin = atob(base64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  } catch {
    return null;
  }
}

function bytesToUtf8(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

function findJsonEnd(s: string): number {
  const stack: string[] = [];
  let inStr = false;
  let esc = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') {
      inStr = true;
      continue;
    }
    if (c === '{' || c === '[') stack.push(c);
    else if (c === '}' || c === ']') {
      const open = stack.pop();
      if ((c === '}' && open !== '{') || (c === ']' && open !== '[')) return -1;
      if (stack.length === 0) return i + 1;
    }
  }
  return -1;
}

type DecodedJsonObject =
  | Record<string, unknown>
  | unknown[]
  | string
  | number
  | boolean
  | null;

function extractEmbeddedJson(bytes: Uint8Array): DecodedJsonObject | undefined {
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] !== 0x7b && bytes[i] !== 0x5b) continue;
    const tail = bytesToUtf8(bytes.subarray(i));
    const end = findJsonEnd(tail);
    if (end < 0) continue;
    try {
      return JSON.parse(tail.slice(0, end));
    } catch {
      continue;
    }
  }
  return undefined;
}

/**
 * 对单条 WebSocket 帧负载做启发式解码：
 * - 文本帧：尝试 JSON.parse，失败标记 text。
 * - 二进制帧（base64）：扫描嵌入的 JSON 对象/数组边界，命中即标记
 *   `protobuf-embedded-json`；否则标记 `protobuf`。
 */
export function decodeWsPayload(
  payload: string,
  opcode: number,
  mode: WsDecodeMode = 'auto',
): WsDecodeResult {
  if (mode === 'raw') return {decodeType: 'raw'};
  if (opcode === 1) {
    if (mode === 'protobuf') return {decodeType: 'protobuf'};
    try {
      return {decodeType: 'json', decodedJson: JSON.parse(payload)};
    } catch {
      return {decodeType: 'text'};
    }
  }
  if (opcode === 2) {
    const bytes = base64ToBytes(payload);
    if (!bytes) return {decodeType: 'protobuf'};
    const embedded = extractEmbeddedJson(bytes);
    if (embedded !== undefined) {
      return {decodeType: 'protobuf-embedded-json', decodedJson: embedded};
    }
    return {decodeType: 'protobuf'};
  }
  return {decodeType: 'text'};
}
