/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Snapshot 格式化器（ADR-0010）：
 * 统一将 TextSnapshotResult 规约为结构化元数据与摘要文本，
 * 供 DeclarativeResponse.materialize() 与快照工具共用。
 */

import type {
  DeltaEntry,
  DeltaFieldChange,
  SnapshotDeltaPayload,
} from '../modules/snapshot/delta.js';
import type {
  SnapshotDeltaResult,
  TextSnapshotResult,
} from '../modules/snapshot/PageSnapshotManager.js';

export interface FormattedSnapshotInline {
  snapshotId: string;
  revision: number;
  nodeCount: number;
  textOutline: string;
  /** uid → hint（仅当快照存在 hint 时出现）。 */
  hints?: Record<string, string>;
}

export interface FormattedSnapshotFile {
  snapshotId: string;
  revision: number;
  nodeCount: number;
  filePath: string;
  /** uid → hint（仅当快照存在 hint 时出现）。 */
  hints?: Record<string, string>;
}

/** 从快照中收集 uid → hint 映射；无 hint 时返回 undefined。 */
export function collectSnapshotHints(
  snapshot: TextSnapshotResult,
): Record<string, string> | undefined {
  const hints: Record<string, string> = {};
  for (const [uid, node] of snapshot.idToNode) {
    if (node.hint) hints[uid] = node.hint;
  }
  return Object.keys(hints).length > 0 ? hints : undefined;
}

/**
 * `take_snapshot --delta` / `--observe` 的 delta 负载。
 * 结构与 modules 层共享（`SnapshotDeltaPayload`），此处仅保留历史导出名。
 */
export type FormattedSnapshotDeltaPayload = SnapshotDeltaPayload;

function formatFieldChange(field: DeltaFieldChange): string {
  const show = (v: unknown) => (v === undefined ? '∅' : JSON.stringify(v));
  return `${field.field}: ${show(field.before)} -> ${show(field.after)}`;
}

/** 单条 delta 条目的简洁文本行（`+`/`-`/`~` 前缀 + 一行祖先路径）。 */
export function formatDeltaEntryLine(entry: DeltaEntry): string {
  const parts = [`${entry.op} uid=${entry.uid}`, entry.role];
  if (entry.name) parts.push(`"${entry.name.replace(/\n+/g, ' ')}"`);
  if (entry.hint) parts.push(`hint="${entry.hint}"`);
  if (entry.fields?.length) {
    parts.push(entry.fields.map(formatFieldChange).join(', '));
  }
  parts.push(`(path: ${entry.path || 'root'})`);
  return parts.join(' ');
}

/** 把 delta 结果渲染为文本行数组。 */
export function formatSnapshotDeltaLines(delta: SnapshotDeltaResult): string[] {
  if (delta.status === 'full') {
    return [
      `status=full reason=${delta.reason ?? 'no_baseline'} revision=${delta.revision}`,
    ];
  }
  if (delta.status === 'unchanged') {
    return [
      `status=unchanged revision=${delta.revision} base=${delta.baseRevision ?? '-'}`,
    ];
  }
  return [
    `status=delta revision=${delta.revision} base=${delta.baseRevision ?? '-'} +${delta.added} -${delta.removed} ~${delta.changed}`,
    ...delta.entries.map(formatDeltaEntryLine),
  ];
}

/**
 * 将 delta 结果物化为 structuredContent 片段 + 简洁文本行（ADR-0010）。
 */
export function formatSnapshotDelta(delta: SnapshotDeltaResult): {
  payload: FormattedSnapshotDeltaPayload;
  lines: string[];
} {
  const lines = formatSnapshotDeltaLines(delta);
  const payload: FormattedSnapshotDeltaPayload = {
    status: delta.status,
    ...(delta.reason !== undefined ? {reason: delta.reason} : {}),
    ...(delta.baseRevision !== undefined
      ? {baseRevision: delta.baseRevision}
      : {}),
    added: delta.added,
    removed: delta.removed,
    changed: delta.changed,
    entries: delta.entries,
    lines,
  };
  return {payload, lines};
}

export function formatSnapshotInline(snapshot: TextSnapshotResult): {
  payload: FormattedSnapshotInline;
  line: string;
} {
  const hints = collectSnapshotHints(snapshot);
  return {
    payload: {
      snapshotId: snapshot.snapshotId,
      revision: snapshot.revision,
      nodeCount: snapshot.nodeCount,
      textOutline: snapshot.formattedText,
      ...(hints ? {hints} : {}),
    },
    line: `Snapshot ${snapshot.snapshotId} captured (${snapshot.nodeCount} nodes)`,
  };
}

export function formatSnapshotSavedFile(
  snapshot: TextSnapshotResult,
  filePath: string,
): {payload: FormattedSnapshotFile; line: string} {
  const hints = collectSnapshotHints(snapshot);
  return {
    payload: {
      snapshotId: snapshot.snapshotId,
      revision: snapshot.revision,
      nodeCount: snapshot.nodeCount,
      filePath,
      ...(hints ? {hints} : {}),
    },
    line: `Snapshot ${snapshot.snapshotId} (${snapshot.nodeCount} nodes) saved to ${filePath}`,
  };
}

/** `take_snapshot` 的 structuredContent 负载（inline / saved 两种形态）。 */
export interface SnapshotResultPayload {
  success: true;
  snapshotId: string;
  revision: number;
  nodeCount: number;
  hints?: Record<string, string>;
  /** 保存到文件时出现（不内联大纲）。 */
  savedPath?: string;
  /** 内联大纲：delta 模式为 `+`/`-`/`~` 行，unchanged 无大纲，非 delta 为完整大纲。 */
  textOutline?: string;
  /** 仅当请求 delta 时出现。 */
  delta?: FormattedSnapshotDeltaPayload;
}

/**
 * 将一次快照捕获物化为 `take_snapshot` 的 structuredContent（ADR-0010）。
 *
 * 四向决策（delta/full/unchanged/非 delta）与 filePath/inline 分支全部在此收束，
 * 工具处理器只需保存文件然后调用一次 `setStructuredContent`。
 */
export function formatSnapshotResult(
  snapshot: TextSnapshotResult,
  options: {delta?: boolean; filePath?: string} = {},
): {payload: SnapshotResultPayload; delta?: FormattedSnapshotDeltaPayload} {
  const deltaPayload = snapshot.delta
    ? formatSnapshotDelta(snapshot.delta)
    : undefined;
  const hints = collectSnapshotHints(snapshot);
  const base = {
    success: true as const,
    snapshotId: snapshot.snapshotId,
    revision: snapshot.revision,
    nodeCount: snapshot.nodeCount,
    ...(hints ? {hints} : {}),
    ...(deltaPayload ? {delta: deltaPayload.payload} : {}),
  };
  if (options.filePath) {
    return {
      payload: {...base, savedPath: options.filePath},
      ...(deltaPayload ? {delta: deltaPayload.payload} : {}),
    };
  }
  // delta 模式下的文本大纲：delta 用 +/-/~ 行，full 用完整大纲，unchanged 无大纲
  let textOutline: string | undefined;
  if (deltaPayload) {
    if (snapshot.delta?.status === 'full') {
      textOutline = snapshot.formattedText;
    } else if (snapshot.delta?.status === 'delta') {
      textOutline = deltaPayload.lines.join('\n');
    }
  } else if (!options.delta) {
    textOutline = snapshot.formattedText;
  }
  return {
    payload: {...base, ...(textOutline !== undefined ? {textOutline} : {})},
    ...(deltaPayload ? {delta: deltaPayload.payload} : {}),
  };
}
