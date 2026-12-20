/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * WebSocket 展示格式化器（L1 纯展示层）。
 * 纯解码与分组分析逻辑已迁入 `src/modules/network/wsAnalyzer.ts`。
 */

import type {
  AnalyzeWebSocketMessagesData,
  GetWebSocketMessageData,
  GetWebSocketMessagesData,
  ListWebSocketConnectionsData,
  NetworkMethodResult,
  WebSocketFrame,
} from '../modules/network/NetworkTypes.js';
import {
  getHead4B,
  type MessageGroupV2,
  type SizeCategory,
  type TrafficSummary,
  type WsDecodeMode,
} from '../modules/network/wsAnalyzer.js';

export type {MessageGroupV2, SizeCategory, TrafficSummary, WsDecodeMode};

const PAYLOAD_SIZE_LIMIT = 5000;

/**
 * Format a single frame in detail.
 */
export function formatWebSocketFrameDetail(
  frame: WebSocketFrame,
  index: number,
): string[] {
  const lines: string[] = [];

  const directionIcon = frame.direction === 'sent' ? '↑' : '↓';
  const directionLabel = frame.direction === 'sent' ? 'SENT' : 'RECEIVED';

  lines.push(`## Frame ${index} (${directionIcon} ${directionLabel})`);
  lines.push(`Direction: ${frame.direction}`);
  lines.push(`Timestamp: ${formatTimestamp(frame.timestamp)}`);
  lines.push(`Opcode: ${frame.opcode} (${getOpcodeLabel(frame.opcode)})`);
  lines.push(`### Payload`);
  lines.push(
    formatPayload(frame.payloadData, frame.opcode, PAYLOAD_SIZE_LIMIT * 2),
  );

  return lines;
}

function getOpcodeLabel(opcode: number): string {
  switch (opcode) {
    case 1:
      return 'text';
    case 2:
      return 'binary';
    case 8:
      return 'close';
    case 9:
      return 'ping';
    case 10:
      return 'pong';
    default:
      return `opcode:${opcode}`;
  }
}

function formatTimestamp(timestamp: number): string {
  return new Date(timestamp).toISOString();
}

function formatPayload(
  payload: string,
  opcode: number,
  sizeLimit: number = PAYLOAD_SIZE_LIMIT,
): string {
  if (opcode === 2) {
    const truncated = payload.length > sizeLimit;
    const displayPayload = truncated ? payload.slice(0, sizeLimit) : payload;
    return `<binary: ${payload.length} bytes>${truncated ? ' (truncated)' : ''}\n${displayPayload}`;
  }

  let formattedPayload = payload;
  try {
    const parsed = JSON.parse(payload);
    formattedPayload = JSON.stringify(parsed, null, 2);
  } catch {
    // Not JSON, use raw payload
  }

  if (formattedPayload.length > sizeLimit) {
    return formattedPayload.slice(0, sizeLimit) + '... <truncated>';
  }

  return formattedPayload;
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  const minutes = Math.floor(ms / 60000);
  const seconds = Math.floor((ms % 60000) / 1000);
  return `${minutes}m ${seconds}s`;
}

function formatTimeDelta(deltaMs: number): string {
  if (deltaMs < 1000) return `+${deltaMs}ms`;
  if (deltaMs < 60000) return `+${(deltaMs / 1000).toFixed(1)}s`;
  const minutes = Math.floor(deltaMs / 60000);
  const seconds = Math.floor((deltaMs % 60000) / 1000);
  return `+${minutes}m${seconds}s`;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

/**
 * Format traffic summary as markdown table
 */
export function formatTrafficSummary(summary: TrafficSummary): string[] {
  const lines: string[] = [];

  lines.push(`## WebSocket Traffic Summary (wsid=${summary.wsid})`);
  lines.push(
    `Duration: ${formatDuration(summary.durationMs)} | Total: ${summary.totalFrames} frames (↑${summary.sentCount} sent, ↓${summary.receivedCount} received)`,
  );
  lines.push(``);

  if (summary.groups.length === 0) {
    lines.push(`<no messages>`);
    return lines;
  }

  lines.push(`| ID | Dir | Count | Head (4B) | Size Range | Hint | Samples |`);
  lines.push(`|----|-----|-------|-----------|------------|------|---------|`);

  for (const group of summary.groups) {
    const dir = group.direction === 'sent' ? '↑' : '↓';
    const head = group.head4B ? `\`${group.head4B}\`` : '-';
    const sizeRange =
      group.minSize === group.maxSize
        ? formatSize(group.minSize)
        : `${formatSize(group.minSize)}-${formatSize(group.maxSize)}`;
    const samples = `[${group.sampleIndices.join(', ')}]`;

    lines.push(
      `| ${group.id} | ${dir} | ${group.count} | ${head} | ${sizeRange} | ${group.hint} | ${samples} |`,
    );
  }

  return lines;
}

/**
 * Format messages for a specific group
 */
export function formatGroupMessages(
  frames: WebSocketFrame[],
  indices: number[],
  groupId: string,
  options?: {pageSize?: number; pageIdx?: number},
): string[] {
  const lines: string[] = [];
  const pageSize = options?.pageSize ?? 20;
  const pageIdx = options?.pageIdx ?? 0;
  const offset = pageIdx * pageSize;

  const paginatedIndices = indices.slice(offset, offset + pageSize);

  lines.push(`## Group ${groupId} Messages (${indices.length} items)`);

  if (paginatedIndices.length === 0) {
    lines.push(`<no messages in this page>`);
    return lines;
  }

  const baseTimestamp = frames[indices[0]]?.timestamp ?? 0;
  lines.push(
    `Base: ${new Date(baseTimestamp).toISOString().split('T')[1].slice(0, 12)}`,
  );
  lines.push(``);

  lines.push(`| Idx | +Time | Size |`);
  lines.push(`|-----|-------|------|`);

  for (const idx of paginatedIndices) {
    const frame = frames[idx];
    if (!frame) continue;

    const deltaMs = frame.timestamp - baseTimestamp;
    const timeDelta = formatTimeDelta(deltaMs);
    const size = formatSize(frame.payloadData.length);

    lines.push(`| ${idx} | ${timeDelta} | ${size} |`);
  }

  if (indices.length > offset + pageSize) {
    lines.push(``);
    lines.push(
      `Showing ${offset + 1}-${offset + paginatedIndices.length} of ${indices.length}. Use pageIdx=${pageIdx + 1} for more.`,
    );
  }

  return lines;
}

/**
 * Format recent messages (no group filter)
 */
export function formatRecentMessages(
  frames: WebSocketFrame[],
  options?: {pageSize?: number; pageIdx?: number},
): string[] {
  const lines: string[] = [];
  const pageSize = options?.pageSize ?? 20;
  const pageIdx = options?.pageIdx ?? 0;
  const offset = pageIdx * pageSize;

  const paginatedFrames = frames.slice(offset, offset + pageSize);

  lines.push(
    `Showing ${offset + 1}-${offset + paginatedFrames.length} of ${frames.length} frames`,
  );

  if (paginatedFrames.length === 0) {
    lines.push(`<no messages>`);
    return lines;
  }

  const baseTimestamp = frames[0]?.timestamp ?? 0;
  lines.push(``);

  lines.push(`| Idx | Dir | +Time | Size | Head (4B) |`);
  lines.push(`|-----|-----|-------|------|-----------|`);

  for (let i = 0; i < paginatedFrames.length; i++) {
    const frame = paginatedFrames[i];
    const frameIdx = offset + i;
    const dir = frame.direction === 'sent' ? '↑' : '↓';
    const deltaMs = frame.timestamp - baseTimestamp;
    const timeDelta = formatTimeDelta(deltaMs);
    const size = formatSize(frame.payloadData.length);
    const head = getHead4B(frame.payloadData, frame.opcode);
    const headStr = head ? `\`${head}\`` : '-';

    lines.push(
      `| ${frameIdx} | ${dir} | ${timeDelta} | ${size} | ${headStr} |`,
    );
  }

  if (frames.length > offset + pageSize) {
    lines.push(``);
    lines.push(`Use pageIdx=${pageIdx + 1} for more.`);
  }

  return lines;
}

/**
 * DeclarativeResponse 领域信封渲染（保留完整现有契约）
 */
export function formatWebSocketConnectionsEnvelope(
  result: NetworkMethodResult<ListWebSocketConnectionsData>,
): Record<string, unknown> {
  return {
    ...result,
    tooltype: 'list_websocket_connections',
  };
}

export function formatWebSocketAnalysisEnvelope(
  result: NetworkMethodResult<AnalyzeWebSocketMessagesData>,
): Record<string, unknown> {
  if (!result.success || !result.data) {
    return {...result, tooltype: 'analyze_websocket_messages'};
  }
  const d = result.data;
  const lines: string[] = [
    `## WebSocket Traffic Summary (wsid=${d.wsid})`,
    `Duration: ${formatDuration(d.durationMs)} | Total: ${d.totalFrames} frames (↑${d.sentCount} sent, ↓${d.receivedCount} received)`,
    ``,
  ];
  if (d.groups.length === 0) {
    lines.push(`<no messages>`);
  } else {
    lines.push(
      `| ID | Dir | Count | Head (4B) | Size Range | Hint | Samples |`,
    );
    lines.push(
      `|----|-----|-------|-----------|------------|------|---------|`,
    );
    for (const g of d.groups) {
      const dir = g.direction === 'sent' ? '↑' : '↓';
      const head = g.head4B ? `\`${g.head4B}\`` : '-';
      const sizeRange =
        g.sizeRange.min === g.sizeRange.max
          ? g.sizeRange.minFormatted
          : `${g.sizeRange.minFormatted}-${g.sizeRange.maxFormatted}`;
      lines.push(
        `| ${g.id} | ${dir} | ${g.count} | ${head} | ${sizeRange} | ${g.hint} | [${g.sampleIndices.join(', ')}] |`,
      );
    }
  }
  return {
    ...result,
    message: lines.join('\n'),
    tooltype: 'analyze_websocket_messages',
  };
}

export function formatWebSocketMessagesEnvelope(
  result: NetworkMethodResult<GetWebSocketMessagesData>,
  rawFrames?: WebSocketFrame[],
  filteredIndices?: number[],
): Record<string, unknown> {
  if (!result.success || !result.data || !rawFrames) {
    return {...result, tooltype: 'get_websocket_messages'};
  }
  const pagination = result.data.pagination;
  const options = pagination
    ? {pageSize: pagination.pageSize, pageIdx: pagination.pageIdx}
    : undefined;
  const lines =
    result.data.mode === 'group' && result.data.groupId && filteredIndices
      ? formatGroupMessages(
          rawFrames,
          filteredIndices,
          result.data.groupId,
          options,
        )
      : formatRecentMessages(rawFrames, options);
  return {
    ...result,
    message: lines.join('\n'),
    tooltype: 'get_websocket_messages',
  };
}

export function formatWebSocketMessageEnvelope(
  result: NetworkMethodResult<GetWebSocketMessageData>,
  rawFrame?: WebSocketFrame,
): Record<string, unknown> {
  if (!result.success || !result.data || !rawFrame) {
    return {...result, tooltype: 'get_websocket_message'};
  }
  const lines = formatWebSocketFrameDetail(rawFrame, result.data.frameIndex);
  return {
    ...result,
    message: lines.join('\n'),
    tooltype: 'get_websocket_message',
  };
}
