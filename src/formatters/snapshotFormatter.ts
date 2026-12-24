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

import type {DeltaEntry, DeltaFieldChange} from '../modules/snapshot/delta.js';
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

export interface FormattedSnapshotDeltaPayload {
  status: SnapshotDeltaResult['status'];
  reason?: SnapshotDeltaResult['reason'];
  baseRevision?: number;
  added: number;
  removed: number;
  changed: number;
  entries: DeltaEntry[];
  /** 简洁文本行（`+`/`-`/`~` 前缀），与 entries 一一对应。 */
  lines: string[];
}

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
