/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * 快照 delta 纯函数（spec #29 增量 2）：
 * 输入两份 revision 的节点集合（按 uid 索引），输出新增 / 删除 / 变化三类条目。
 * 不依赖 page / CDP / formatter，可在任意层单测。
 */

/** 参与变化比较的可观测字段（顺序即输出顺序）。 */
export const DELTA_COMPARE_FIELDS = [
  'role',
  'name',
  'value',
  'description',
  'checked',
  'pressed',
  'selected',
  'expanded',
  'focused',
  'disabled',
  'level',
  'valuemin',
  'valuemax',
  'valuetext',
  'keyshortcuts',
  'roledescription',
  'modal',
  'multiline',
  'multiselectable',
  'readonly',
  'required',
  'oopifUrl',
  'oopifReason',
  'hint',
] as const;

export type DeltaCompareField = (typeof DELTA_COMPARE_FIELDS)[number];

/** revision 内单个节点的可观测快照（按 uid 索引）。 */
export interface RevisionNode {
  uid: string;
  role: string;
  name?: string;
  value?: string | number;
  description?: string;
  keyshortcuts?: string;
  roledescription?: string;
  valuemin?: number;
  valuemax?: number;
  valuetext?: string;
  checked?: boolean | 'mixed';
  pressed?: boolean | 'mixed';
  level?: number;
  disabled?: boolean;
  expanded?: boolean;
  focused?: boolean;
  modal?: boolean;
  multiline?: boolean;
  multiselectable?: boolean;
  readonly?: boolean;
  required?: boolean;
  selected?: boolean;
  oopifUrl?: string;
  oopifReason?: string;
  /** 控件消歧提示（仅歧义控件出现）。 */
  hint?: string;
  /** 一行祖先路径，如 `WebArea "Page" > group "Form"`；根节点为空串。 */
  path: string;
}

export type RevisionNodeSet = ReadonlyMap<string, RevisionNode>;

/** 可扁平化为 revision 节点集合的最小树节点形状。 */
export interface RevisionTreeSource {
  id: string;
  role: string;
  name?: string;
  value?: string | number;
  description?: string;
  keyshortcuts?: string;
  roledescription?: string;
  valuemin?: number;
  valuemax?: number;
  valuetext?: string;
  checked?: boolean | 'mixed';
  pressed?: boolean | 'mixed';
  level?: number;
  disabled?: boolean;
  expanded?: boolean;
  focused?: boolean;
  modal?: boolean;
  multiline?: boolean;
  multiselectable?: boolean;
  readonly?: boolean;
  required?: boolean;
  selected?: boolean;
  oopifUrl?: string;
  oopifReason?: string;
  hint?: string;
  children?: RevisionTreeSource[];
}

export interface DeltaFieldChange {
  field: DeltaCompareField;
  before?: unknown;
  after?: unknown;
}

export type DeltaEntryChange = 'added' | 'removed' | 'changed';

export interface DeltaEntry {
  /** 文本行前缀：`+` 新增、`-` 删除、`~` 变化。 */
  op: '+' | '-' | '~';
  change: DeltaEntryChange;
  uid: string;
  role: string;
  name?: string;
  /** 控件消歧提示（仅歧义控件出现）。 */
  hint?: string;
  /** 一行祖先路径（不含自身）。 */
  path: string;
  /** 仅 changed 条目：发生变化的字段及前后值。 */
  fields?: DeltaFieldChange[];
}

export type DeltaComputationStatus = 'unchanged' | 'delta' | 'too_large';

export interface DeltaComputation {
  status: DeltaComputationStatus;
  entries: DeltaEntry[];
  added: number;
  removed: number;
  changed: number;
}

/**
 * `take_snapshot --delta` / `--observe` 输出的 delta 负载形态（structuredContent）。
 *
 * 与格式化器的文本行同源，由 `formatSnapshotDelta()` 物化；放在 modules 层是为了让
 * observation 负载（modules）与格式化器（formatters）共享同一结构，避免
 * modules → formatters 的反向依赖。
 */
export type SnapshotDeltaStatus = 'full' | 'unchanged' | 'delta';

export type SnapshotDeltaReason =
  | 'no_baseline'
  | 'baseline_evicted'
  | 'navigated'
  | 'delta_too_large';

export interface SnapshotDeltaPayload {
  status: SnapshotDeltaStatus;
  reason?: SnapshotDeltaReason;
  baseRevision?: number;
  added: number;
  removed: number;
  changed: number;
  entries: DeltaEntry[];
  /** 简洁文本行（`+`/`-`/`~` 前缀），与 entries 一一对应。 */
  lines: string[];
}

/** delta 行数超过全量行数的 60% 时退回 full。 */
export const DELTA_FULL_THRESHOLD = 0.6;

function nodeLabel(node: {role: string; name?: string}): string {
  const name = node.name?.replace(/\n+/g, ' ').trim();
  return name ? `${node.role} "${name}"` : node.role;
}

/**
 * 把快照树扁平化为按 uid 索引的 revision 节点集合，并为每个节点生成一行祖先路径。
 */
export function flattenRevisionNodeSet(
  root: RevisionTreeSource,
): Map<string, RevisionNode> {
  const nodes = new Map<string, RevisionNode>();
  const visit = (node: RevisionTreeSource, ancestors: string[]): void => {
    const {children, ...rest} = node;
    const entry: RevisionNode = {
      ...rest,
      uid: node.id,
      path: ancestors.join(' > '),
    };
    // 去掉未定义字段，保证比较只看到真实存在的属性
    for (const key of Object.keys(entry) as Array<keyof RevisionNode>) {
      if (entry[key] === undefined) delete entry[key];
    }
    nodes.set(node.id, entry);
    const nextAncestors = [...ancestors, nodeLabel(node)];
    for (const child of children ?? []) visit(child, nextAncestors);
  };
  visit(root, []);
  return nodes;
}

function diffFields(
  before: RevisionNode,
  after: RevisionNode,
): DeltaFieldChange[] {
  const changes: DeltaFieldChange[] = [];
  for (const field of DELTA_COMPARE_FIELDS) {
    const b = before[field];
    const a = after[field];
    if (b === a) continue;
    changes.push({
      field,
      ...(b !== undefined ? {before: b} : {}),
      ...(a !== undefined ? {after: a} : {}),
    });
  }
  return changes;
}

/**
 * 计算两份 revision 节点集合之间的 delta。
 * - 0 条目 → `unchanged`
 * - 条目数 > `fullLineCount * 0.6` → `too_large`（调用方退回 full）
 * - 否则 → `delta`
 */
export function computeDelta(
  baseline: RevisionNodeSet,
  current: RevisionNodeSet,
  options: {fullLineCount?: number} = {},
): DeltaComputation {
  const entries: DeltaEntry[] = [];
  let added = 0;
  let removed = 0;
  let changed = 0;

  for (const [uid, node] of baseline) {
    if (!current.has(uid)) {
      entries.push({
        op: '-',
        change: 'removed',
        uid,
        role: node.role,
        ...(node.name !== undefined ? {name: node.name} : {}),
        ...(node.hint !== undefined ? {hint: node.hint} : {}),
        path: node.path,
      });
      removed += 1;
    }
  }
  for (const [uid, node] of current) {
    const prev = baseline.get(uid);
    if (!prev) {
      entries.push({
        op: '+',
        change: 'added',
        uid,
        role: node.role,
        ...(node.name !== undefined ? {name: node.name} : {}),
        ...(node.hint !== undefined ? {hint: node.hint} : {}),
        path: node.path,
      });
      added += 1;
      continue;
    }
    const fields = diffFields(prev, node);
    if (fields.length > 0) {
      entries.push({
        op: '~',
        change: 'changed',
        uid,
        role: node.role,
        ...(node.name !== undefined ? {name: node.name} : {}),
        ...(node.hint !== undefined ? {hint: node.hint} : {}),
        path: node.path,
        fields,
      });
      changed += 1;
    }
  }

  const fullLineCount = options.fullLineCount ?? current.size;
  let status: DeltaComputationStatus;
  if (entries.length === 0) status = 'unchanged';
  else if (entries.length > fullLineCount * DELTA_FULL_THRESHOLD)
    status = 'too_large';
  else status = 'delta';

  return {status, entries, added, removed, changed};
}
