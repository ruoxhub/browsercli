/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */
import type {Page} from '../../third_party/index.js';
import {withCdpSession} from '../browser/cdpUtils.js';

export interface SnapshotBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}
export interface SnapshotNode {
  backendNodeId: number;
  tagName: string;
  attributes: Record<string, string>;
  text: string;
  isVisible: boolean;
  isInteractive: boolean;
  bounds?: SnapshotBounds;
  cursor?: string;
  shadowRootType?: string;
  computedStyles: Record<string, string>;
  inIframe: boolean;
  nodeType?: number;
  isSensitive?: boolean;
  inputValue?: string;
  hasInputValue?: boolean;
  checked?: boolean;
  paintOrder?: number;
  frameId?: string;
}

export const REQUIRED_COMPUTED_STYLES = [
  'display',
  'visibility',
  'opacity',
  'cursor',
] as const;
export const VOM_COMPUTED_STYLES = [
  ...REQUIRED_COMPUTED_STYLES,
  'position',
  'pointer-events',
] as const;
export interface SnapshotReadOptions {
  computedStyles?: readonly string[];
  includePaintOrder?: boolean;
}

const INTERACTIVE_TAGS = new Set([
  'button',
  'input',
  'select',
  'textarea',
  'a',
  'details',
  'summary',
  'option',
  'optgroup',
]);
const INTERACTIVE_ROLES = new Set(
  'button link menuitem option radio checkbox tab textbox combobox slider spinbutton search searchbox listbox switch'.split(
    ' ',
  ),
);
const EVENT_ATTRS = [
  'onclick',
  'onmousedown',
  'onmouseup',
  'onkeydown',
  'onkeyup',
  'ontouchstart',
];
const SENSITIVE_TYPES = new Set(['password', 'file', 'hidden']);
const SENSITIVE_AC = ['cc-', 'one-time-code'];

interface RareData<T> {
  index?: number[];
  value?: T[];
}
export interface RawSnapshot {
  strings?: string[];
  documents?: Array<{
    frameId?: number;
    nodes?: {
      parentIndex?: number[];
      nodeType?: number[];
      nodeName?: number[];
      nodeValue?: number[];
      backendNodeId?: number[];
      attributes?: number[][];
      isClickable?: RareData<boolean>;
      textValue?: RareData<number>;
      inputValue?: RareData<number>;
      shadowRootType?: RareData<number>;
    };
    layout?: {
      nodeIndex?: number[];
      bounds?: number[][];
      styles?: number[][];
      paintOrders?: number[];
    };
    scrollOffsetX?: number;
    scrollOffsetY?: number;
  }>;
}

const str = (i: number | undefined, strings: string[]) =>
  typeof i === 'number' && i >= 0 && i < strings.length ? strings[i] : '';

function rareMap(
  data: RareData<number> | undefined,
  strings: string[],
): Map<number, string> {
  const m = new Map<number, string>();
  const idx = data?.index ?? [],
    vals = data?.value ?? [];
  for (let i = 0; i < idx.length; i++) {
    const v = str(vals[i], strings);
    if (v) m.set(idx[i], v);
  }
  return m;
}

function isSensitive(attrs: Record<string, string>): boolean {
  if (SENSITIVE_TYPES.has((attrs.type ?? '').toLowerCase())) return true;
  const tokens = (attrs.autocomplete ?? '').toLowerCase().split(/\s+/);
  return SENSITIVE_AC.some(p => tokens.some(t => t.startsWith(p)));
}

export function parseSnapshot(
  raw: RawSnapshot,
  computedStyleNames: readonly string[] = REQUIRED_COMPUTED_STYLES,
): SnapshotNode[] {
  const strings = raw.strings ?? [],
    result: SnapshotNode[] = [];
  (raw.documents ?? []).forEach((doc, docIdx) => {
    const nodes = doc.nodes ?? {},
      layout = doc.layout ?? {};
    const nodeTypes = nodes.nodeType ?? [],
      nodeNames = nodes.nodeName ?? [],
      nodeValues = nodes.nodeValue ?? [];
    const backendIds = nodes.backendNodeId ?? [],
      attrLists = nodes.attributes ?? [],
      parentIdx = nodes.parentIndex ?? [];
    const clickable = new Set<number>(nodes.isClickable?.index ?? []);
    const textVals = rareMap(nodes.textValue, strings),
      inputVals = rareMap(nodes.inputValue, strings),
      shadowTypes = rareMap(nodes.shadowRootType, strings);
    const layoutByNode = new Map<number, number>();
    (layout.nodeIndex ?? []).forEach((ni, li) => {
      if (!layoutByNode.has(ni)) layoutByNode.set(ni, li);
    });
    const childrenByParent = new Map<number, number[]>();
    parentIdx.forEach((p, i) => {
      if (typeof p === 'number' && p >= 0) {
        const c = childrenByParent.get(p);
        if (c) c.push(i);
        else childrenByParent.set(p, [i]);
      }
    });
    const attrsByIdx = backendIds.map((_, idx) => {
      const flat = attrLists[idx],
        a: Record<string, string> = {};
      if (flat)
        for (let i = 0; i + 1 < flat.length; i += 2) {
          const k = str(flat[i], strings);
          if (k) a[k] = str(flat[i + 1], strings);
        }
      return a;
    });
    const textCache = new Map<number, string>();
    const collectText = (idx: number): string => {
      const cached = textCache.get(idx);
      if (cached !== undefined) return cached;
      const v =
        nodeTypes[idx] === 3
          ? str(nodeValues[idx], strings)
          : (childrenByParent.get(idx) ?? []).map(collectText).join('');
      textCache.set(idx, v);
      return v;
    };
    const hasSensitiveAncestor = (idx: number): boolean => {
      for (
        let cur = parentIdx[idx];
        typeof cur === 'number' && cur >= 0;
        cur = parentIdx[cur]
      ) {
        if (isSensitive(attrsByIdx[cur] ?? {})) return true;
      }
      return false;
    };
    const sx = doc.scrollOffsetX ?? 0,
      sy = doc.scrollOffsetY ?? 0;
    for (let i = 0; i < backendIds.length; i++) {
      const backendNodeId = backendIds[i];
      if (typeof backendNodeId !== 'number') continue;
      const nodeType = nodeTypes[i] ?? 0,
        tagName = str(nodeNames[i], strings).toLowerCase(),
        attributes = attrsByIdx[i] ?? {};
      const li = layoutByNode.get(i),
        b = li === undefined ? undefined : layout.bounds?.[li],
        st = li === undefined ? undefined : layout.styles?.[li];
      const bounds =
        b && b.length >= 4
          ? {x: b[0] - sx, y: b[1] - sy, width: b[2], height: b[3]}
          : undefined;
      const computedStyles: Record<string, string> = {};
      if (st)
        computedStyleNames.forEach((n, p) => {
          const v = str(st[p], strings);
          if (v) computedStyles[n] = v;
        });
      const sensitive =
        isSensitive(attributes) || (nodeType === 3 && hasSensitiveAncestor(i));
      if (sensitive) {
        delete attributes.value;
        delete attributes.valuetext;
        delete attributes['aria-valuetext'];
      }
      const live = sensitive ? '' : (textVals.get(i) ?? inputVals.get(i) ?? '');
      const text = sensitive
        ? ''
        : nodeType === 3
          ? str(nodeValues[i], strings).trim()
          : live || collectText(i).trim();
      const isFile =
        tagName === 'input' && (attributes.type ?? '').toLowerCase() === 'file';
      const isVisible =
        nodeType === 1 &&
        (isFile ||
          (computedStyles.display !== 'none' &&
            computedStyles.visibility !== 'hidden' &&
            computedStyles.opacity !== '0' &&
            !!bounds &&
            bounds.width > 0 &&
            bounds.height > 0));
      const isInteractive =
        nodeType === 1 &&
        (clickable.has(i) ||
          computedStyles.cursor === 'pointer' ||
          (tagName === 'a'
            ? attributes.href !== undefined
            : INTERACTIVE_TAGS.has(tagName)) ||
          EVENT_ATTRS.some(e => attributes[e] !== undefined) ||
          INTERACTIVE_ROLES.has((attributes.role ?? '').toLowerCase()) ||
          attributes.tabindex !== undefined);
      result.push({
        backendNodeId,
        tagName,
        attributes,
        text,
        isVisible,
        isInteractive,
        bounds,
        cursor: computedStyles.cursor,
        shadowRootType: shadowTypes.get(i),
        computedStyles,
        inIframe: docIdx > 0,
        nodeType,
        isSensitive: sensitive,
        ...(sensitive
          ? {
              hasInputValue: Boolean(
                textVals.get(i) ?? inputVals.get(i) ?? attributes.value,
              ),
            }
          : {}),
        ...(!sensitive && live ? {inputValue: live} : {}),
        ...(attributes.checked !== undefined ? {checked: true} : {}),
        ...(li !== undefined && layout.paintOrders?.[li] !== undefined
          ? {paintOrder: layout.paintOrders[li]}
          : {}),
        ...(doc.frameId !== undefined
          ? {frameId: str(doc.frameId, strings)}
          : {}),
      });
    }
  });
  return result;
}

export async function readSnapshot(page: Page): Promise<SnapshotNode[]> {
  const raw = await withCdpSession(page, client =>
    client.send('DOMSnapshot.captureSnapshot', {
      computedStyles: [...REQUIRED_COMPUTED_STYLES],
    }),
  );
  return parseSnapshot(raw as unknown as RawSnapshot);
}

/**
 * 保留父子索引的 DOM 快照图（供控件 hint 推导使用）。
 * 与 `parseSnapshot` 共用同一份列式解析逻辑，只额外保留 `parentIndex` 关系。
 */
export interface SnapshotDomGraph {
  nodes: SnapshotNode[];
  parentByBackendNodeId: Map<number, number>;
  childrenByBackendNodeId: Map<number, number[]>;
}

export function parseSnapshotGraph(
  raw: RawSnapshot,
  computedStyleNames: readonly string[] = REQUIRED_COMPUTED_STYLES,
): SnapshotDomGraph {
  const nodes: SnapshotNode[] = [];
  const parentByBackendNodeId = new Map<number, number>();
  const childrenByBackendNodeId = new Map<number, number[]>();
  (raw.documents ?? []).forEach(doc => {
    const backendIds = doc.nodes?.backendNodeId ?? [];
    const parentIdx = doc.nodes?.parentIndex ?? [];
    // backendNodeId 顺序与列式数组一致：先建索引 → backendNodeId 的映射
    const backendByIndex = new Map<number, number>();
    for (let i = 0; i < backendIds.length; i++) {
      const id = backendIds[i];
      if (typeof id === 'number') backendByIndex.set(i, id);
    }
    for (let i = 0; i < backendIds.length; i++) {
      const id = backendIds[i];
      if (typeof id !== 'number') continue;
      const parentId = backendByIndex.get(parentIdx[i] ?? -1);
      if (parentId === undefined || parentId === id) continue;
      parentByBackendNodeId.set(id, parentId);
      const siblings = childrenByBackendNodeId.get(parentId);
      if (siblings) siblings.push(id);
      else childrenByBackendNodeId.set(parentId, [id]);
    }
  });
  // 复用既有解析结果（节点字段与 flat 版本完全一致）
  nodes.push(...parseSnapshot(raw, computedStyleNames));
  return {nodes, parentByBackendNodeId, childrenByBackendNodeId};
}

/**
 * 读取一次 DOMSnapshot 并保留父子索引；仅在存在 hint 候选时由快照管理器调用。
 */
export async function readSnapshotGraph(
  client: {
    send: (
      method: string,
      params?: Record<string, unknown>,
    ) => Promise<unknown>;
  },
  options: SnapshotReadOptions = {},
): Promise<SnapshotDomGraph> {
  const raw = await client.send('DOMSnapshot.captureSnapshot', {
    computedStyles: [...(options.computedStyles ?? REQUIRED_COMPUTED_STYLES)],
    ...(options.includePaintOrder ? {includePaintOrder: true} : {}),
  });
  return parseSnapshotGraph(
    raw as unknown as RawSnapshot,
    options.computedStyles ?? REQUIRED_COMPUTED_STYLES,
  );
}

export async function readLayoutViewport(client: {
  send: (method: string, params?: Record<string, unknown>) => Promise<unknown>;
}): Promise<{width: number; height: number}> {
  try {
    const result = (await client.send('Page.getLayoutMetrics')) as {
      layoutViewport?: {width?: number; height?: number};
    };
    const width = result.layoutViewport?.width;
    const height = result.layoutViewport?.height;
    if (typeof width === 'number' && typeof height === 'number')
      return {width, height};
  } catch {
    // 降级到固定视口，保持无 layoutMetrics 能力的测试替身可用。
  }
  return {width: 1280, height: 720};
}
