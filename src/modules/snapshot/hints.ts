/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * 控件提示（hint）纯函数（spec #29 增量 3）：
 * 为「名称为空」或「同一快照内 role+name 重复」的可交互控件推导消歧线索。
 * 不依赖 page / CDP / formatter，可在任意层单测。
 */

/** 需要消歧的可交互角色。 */
export const HINT_INTERACTIVE_ROLES = new Set(
  'button link menuitem menuitemcheckbox menuitemradio option radio checkbox tab textbox combobox slider spinbutton searchbox switch'.split(
    ' ',
  ),
);

/** 节点自身标识属性（按优先级）。 */
const TESTID_ATTRS = [
  'data-testid',
  'data-test-id',
  'data-test',
  'data-cy',
  'data-qa',
] as const;

/** 祖先行容器：标签名或 role 命中即视为「所在行」。 */
const ROW_TAGS = new Set(['li', 'tr', 'article']);
const ROW_ROLES = new Set(['row', 'listitem', 'article']);

/** hint 总长度上限。 */
export const MAX_HINT_LENGTH = 120;
/** 单条线索取值的长度上限。 */
export const MAX_HINT_VALUE_LENGTH = 40;

/** hint 推导所需的 DOM 节点（`SnapshotNode` 结构上可满足）。 */
export interface HintDomNode {
  backendNodeId: number;
  tagName: string;
  attributes: Record<string, string>;
  text: string;
}

/** hint 推导所需的 DOM 图（保留父子索引）。 */
export interface HintDomGraph {
  nodes: readonly HintDomNode[];
  parentByBackendNodeId: ReadonlyMap<number, number>;
  childrenByBackendNodeId: ReadonlyMap<number, readonly number[]>;
}

/** 快照树中参与候选判定的最小节点形状。 */
export interface HintCandidateNode {
  role: string;
  name?: string;
  backendDOMNodeId?: number;
  children?: HintCandidateNode[];
}

export interface HintCandidate {
  backendDOMNodeId: number;
  role: string;
  name?: string;
}

function normalizedName(node: HintCandidateNode): string {
  return (node.name ?? '').replace(/\s+/g, ' ').trim();
}

/**
 * 候选检测：可交互角色，且名称为空，或同一快照内 role+name 重复。
 * 没有 backendDOMNodeId 的节点无法关联 DOM，直接排除。
 */
export function findHintCandidates(
  root: HintCandidateNode | null | undefined,
): HintCandidate[] {
  if (!root) return [];
  const counts = new Map<string, number>();
  const all: HintCandidateNode[] = [];
  const visit = (node: HintCandidateNode): void => {
    all.push(node);
    const key = `${node.role}\u0000${normalizedName(node)}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
    for (const child of node.children ?? []) visit(child);
  };
  visit(root);
  const candidates: HintCandidate[] = [];
  for (const node of all) {
    const role = (node.role ?? '').toLowerCase();
    if (!HINT_INTERACTIVE_ROLES.has(role)) continue;
    const backendNodeId = node.backendDOMNodeId;
    if (typeof backendNodeId !== 'number' || backendNodeId <= 0) continue;
    const name = normalizedName(node);
    const duplicated = (counts.get(`${node.role}\u0000${name}`) ?? 0) > 1;
    if (!name || duplicated) {
      candidates.push({
        backendDOMNodeId: backendNodeId,
        role,
        ...(name ? {name} : {}),
      });
    }
  }
  return candidates;
}

function sanitizeValue(raw: string): string {
  const cleaned = raw
    .replace(/\s+/g, ' ')
    .replace(/"/g, "'")
    .replace(/;/g, ',')
    .trim();
  if (cleaned.length <= MAX_HINT_VALUE_LENGTH) return cleaned;
  return `${cleaned.slice(0, MAX_HINT_VALUE_LENGTH - 1)}…`;
}

function fileNameOf(src: string): string {
  const withoutQuery = src.split(/[?#]/)[0] ?? '';
  const parts = withoutQuery.split('/');
  return parts[parts.length - 1] ?? '';
}

function isIconClassToken(token: string): boolean {
  const lower = token.toLowerCase();
  if (lower.includes('icon')) return true;
  return /^fa[srlbd]?-/.test(lower);
}

interface Clue {
  key: string;
  value: string;
}

function ownClues(node: HintDomNode): Clue[] {
  const clues: Clue[] = [];
  const attrs = node.attributes ?? {};
  for (const attr of TESTID_ATTRS) {
    const v = attrs[attr]?.trim();
    if (v) {
      clues.push({key: 'testid', value: v});
      break;
    }
  }
  const id = attrs.id?.trim();
  if (id) clues.push({key: 'id', value: id});
  const name = attrs.name?.trim();
  if (name) clues.push({key: 'name', value: name});
  return clues;
}

function descendantClues(
  backendNodeId: number,
  graph: HintDomGraph,
  byId: ReadonlyMap<number, HintDomNode>,
): Clue[] {
  let iconRef: string | undefined;
  let iconClass: string | undefined;
  let imgName: string | undefined;
  const queue = [...(graph.childrenByBackendNodeId.get(backendNodeId) ?? [])];
  const seen = new Set<number>();
  while (queue.length > 0) {
    const id = queue.shift()!;
    if (seen.has(id)) continue;
    seen.add(id);
    const node = byId.get(id);
    if (!node) continue;
    const tag = (node.tagName ?? '').toLowerCase();
    const attrs = node.attributes ?? {};
    if (!iconRef && tag === 'use') {
      const ref = attrs.href ?? attrs['xlink:href'] ?? '';
      const cleaned = ref.trim().replace(/^#/, '');
      if (cleaned) iconRef = cleaned;
    }
    if (!iconClass) {
      const tokens = (attrs.class ?? '').split(/\s+/).filter(Boolean);
      const hit = tokens.find(isIconClassToken);
      if (hit) iconClass = hit;
    }
    if (!imgName && tag === 'img') {
      const file = fileNameOf(attrs.src ?? '');
      if (file) imgName = file;
    }
    for (const child of graph.childrenByBackendNodeId.get(id) ?? []) {
      queue.push(child);
    }
  }
  const clues: Clue[] = [];
  if (iconRef) clues.push({key: 'icon', value: iconRef});
  if (iconClass) clues.push({key: 'class', value: iconClass});
  if (imgName) clues.push({key: 'img', value: imgName});
  return clues;
}

function ancestorRowClue(
  backendNodeId: number,
  graph: HintDomGraph,
  byId: ReadonlyMap<number, HintDomNode>,
): Clue | undefined {
  let current = graph.parentByBackendNodeId.get(backendNodeId);
  const seen = new Set<number>();
  while (typeof current === 'number' && !seen.has(current)) {
    seen.add(current);
    const node = byId.get(current);
    if (node) {
      const tag = (node.tagName ?? '').toLowerCase();
      const role = (node.attributes?.role ?? '').toLowerCase();
      if (ROW_TAGS.has(tag) || ROW_ROLES.has(role)) {
        const text = (node.text ?? '').replace(/\s+/g, ' ').trim();
        if (text) return {key: 'in', value: text};
      }
    }
    current = graph.parentByBackendNodeId.get(current);
  }
  return undefined;
}

/**
 * 为单个候选节点推导 hint：`k:v; k:v`（无线索时返回 undefined）。
 * 线索优先级：自身 testid/name/id → 后代 svg use 引用 / icon 类名 / 图片文件名 → 最近具名行祖先（`in:`）。
 */
export function deriveHint(
  backendNodeId: number,
  graph: HintDomGraph,
  options: {maxLength?: number} = {},
): string | undefined {
  const byId = new Map<number, HintDomNode>();
  for (const node of graph.nodes) byId.set(node.backendNodeId, node);
  const self = byId.get(backendNodeId);
  if (!self) return undefined;
  const clues: Clue[] = [
    ...ownClues(self),
    ...descendantClues(backendNodeId, graph, byId),
  ];
  const row = ancestorRowClue(backendNodeId, graph, byId);
  if (row) clues.push(row);
  const maxLength = options.maxLength ?? MAX_HINT_LENGTH;
  const parts: string[] = [];
  for (const clue of clues) {
    const piece = `${clue.key}:${sanitizeValue(clue.value)}`;
    if (!piece.endsWith(':') && piece.length > clue.key.length + 1) {
      const next = parts.length ? `${parts.join('; ')}; ${piece}` : piece;
      if (next.length > maxLength) break;
      parts.push(piece);
    }
  }
  return parts.length > 0 ? parts.join('; ') : undefined;
}

/** 为一批候选节点推导 hint（backendNodeId → hint），无线索的节点不进入结果。 */
export function deriveHints(
  candidates: ReadonlyArray<{backendDOMNodeId: number}>,
  graph: HintDomGraph,
  options: {maxLength?: number} = {},
): Map<number, string> {
  const result = new Map<number, string>();
  for (const candidate of candidates) {
    const hint = deriveHint(candidate.backendDOMNodeId, graph, options);
    if (hint) result.set(candidate.backendDOMNodeId, hint);
  }
  return result;
}
