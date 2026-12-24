/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */
import type {CDPSession, Locator, Page} from 'patchright';

import {withCdpSession} from '../browser/cdpUtils.js';
import {readSnapshotGraph} from '../dom/SnapshotReader.js';
import {renderVom, type VomNode} from '../dom/vom.js';

import {
  computeDelta,
  flattenRevisionNodeSet,
  type DeltaEntry,
  type RevisionNode,
  type SnapshotDeltaReason,
  type SnapshotDeltaStatus,
} from './delta.js';
import {deriveHints, findHintCandidates} from './hints.js';
import {
  countSelectorInIsolatedWorld,
  queryAxCandidates,
  readFrameTree,
  resolveBackendNodeIdsByIndex,
  resolveFrameByCdpId,
  resolveNodeUniqueSelector,
  uidAmbiguousError,
  uidDetachedError,
  uidNavigationStaleError,
} from './uidResolver.js';

export interface AXNode {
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
  children?: AXNode[];
  /** CDP 后端节点 ID：uid 绑定与稳定化的基础。 */
  backendDOMNodeId?: number;
  /** CDP frameId：节点所属文档的 frame（用于隔离 world 解析）。 */
  frameId?: string;
  /** 跨域 OOPIF 占位节点：未展开时的目标 url 与原因。 */
  oopifUrl?: string;
  oopifReason?: string;
  /** 消歧线索（仅名称为空或 role+name 重复的可交互控件）：`k:v; k:v`。 */
  hint?: string;
}
export interface SnapshotNode extends AXNode {
  id: string;
  children?: SnapshotNode[];
}

export type {SnapshotDeltaReason, SnapshotDeltaStatus} from './delta.js';

/** `take_snapshot --delta` 的增量结果（相对某个基线 revision）。 */
export interface SnapshotDeltaResult {
  status: SnapshotDeltaStatus;
  /** 仅 status=full 时出现。 */
  reason?: SnapshotDeltaReason;
  /** 基线 revision（status=delta/unchanged 时出现）。 */
  baseRevision?: number;
  /** 本次快照的 revision。 */
  revision: number;
  entries: DeltaEntry[];
  added: number;
  removed: number;
  changed: number;
}

export interface TextSnapshotResult {
  snapshotId: string;
  /** 本次快照的 revision（每次快照递增）。 */
  revision: number;
  root: SnapshotNode;
  idToNode: Map<string, SnapshotNode>;
  formattedText: string;
  nodeCount: number;
  /** 仅当请求 delta 时出现。 */
  delta?: SnapshotDeltaResult;
}
export interface SnapshotOptions {
  interestingOnly?: boolean;
  verbose?: boolean;
  maxDepth?: number;
}
export type SnapshotMode = 'ax' | 'vom';
export interface ExtendedSnapshotOptions extends SnapshotOptions {
  mode?: SnapshotMode;
  /** 只返回相对基线的 delta（仅 AX 模式）。 */
  delta?: boolean;
  /** 指定比较基线 revision；缺省为页面最新 revision。 */
  since?: number;
}

export interface InPageVomRawNode {
  id: number;
  parentId: number | null;
  tag: string;
  role?: string;
  name?: string;
  value?: string;
  text?: string;
  placeholder?: string;
  rect: {x: number; y: number; w: number; h: number} | null;
  paintOrder: number;
  position: string;
  pointerEvents: string;
  clickable: boolean;
  modal?: boolean;
  disabled?: boolean;
  focused?: boolean;
  referenceable?: boolean;
  selector?: string;
}

interface CdpAXValue {
  type?: string;
  value?: unknown;
}
export interface CdpAXNode {
  nodeId: string;
  ignored?: boolean;
  role?: CdpAXValue;
  name?: CdpAXValue;
  description?: CdpAXValue;
  value?: CdpAXValue;
  properties?: Array<{name: string; value?: CdpAXValue}>;
  parentId?: string;
  childIds?: string[];
  backendDOMNodeId?: number;
  frameId?: string;
}

/** 一次 AX 抓取的上下文：跨域 OOPIF 占位节点注入。 */
export interface AxCaptureContext {
  oopifByBackendId?: ReadonlyMap<number, string>;
}

export const OOPIF_PLACEHOLDER_LABEL = 'iframe (oopif, not expanded)';

/** 生成跨域 OOPIF 占位节点文本（不实现 fN: 前缀展开）。 */
export function formatOopifPlaceholder(url: string): string {
  return `${OOPIF_PLACEHOLDER_LABEL} url=${url}`;
}

const UNINTERESTING_ROLES = new Set([
  'none',
  'Ignored',
  'InlineTextBox',
  'LineBreak',
  'LayoutTable',
  'LayoutTableRow',
  'LayoutTableCell',
  'SectionFooter',
  'SectionHeader',
]);
const STRUCTURAL_ROLES = new Set([
  'generic',
  'GenericContainer',
  'presentation',
]);
const VALID_ROLES = new Set(
  'alert alertdialog application article banner blockquote button caption cell checkbox code columnheader combobox complementary contentinfo definition deletion dialog directory document emphasis feed figure form generic grid gridcell group heading img insertion link list listbox listitem log main marquee math menu menubar menuitem menuitemcheckbox menuitemradio meter navigation none note option paragraph progressbar radio radiogroup region row rowgroup rowheader scrollbar search searchbox separator slider spinbutton status strong subscript superscript switch tab table tablist tabpanel term textbox time timer toolbar tooltip tree treegrid treeitem'.split(
    ' ',
  ),
);
const TRUE_FLAGS = new Set([
  'disabled',
  'focused',
  'modal',
  'multiline',
  'multiselectable',
  'readonly',
  'required',
  'selected',
]);
const NUM_PROPS = new Set(['level', 'valuemin', 'valuemax']);
const STR_PROPS = new Set(['keyshortcuts', 'roledescription', 'valuetext']);

const cdpStr = (v?: CdpAXValue) =>
  v?.value !== undefined && v.value !== null && String(v.value).length > 0
    ? String(v.value)
    : undefined;
const triState = (v: unknown): boolean | 'mixed' | undefined =>
  v === 'mixed'
    ? 'mixed'
    : v === 'true' || v === true
      ? true
      : v === 'false' || v === false
        ? false
        : undefined;

function mapCdpProperties(raw: CdpAXNode): Partial<AXNode> {
  const out: Partial<AXNode> = {};
  for (const p of raw.properties ?? []) {
    const v = p.value?.value;
    if (v === undefined || v === null) continue;
    if (TRUE_FLAGS.has(p.name) && v === true)
      (out as Record<string, unknown>)[p.name] = true;
    else if (p.name === 'expanded' && typeof v === 'boolean') out.expanded = v;
    else if (NUM_PROPS.has(p.name) && typeof v === 'number')
      (out as Record<string, unknown>)[p.name] = v;
    else if (STR_PROPS.has(p.name) && typeof v === 'string' && v)
      (out as Record<string, unknown>)[p.name] = v;
    else if (p.name === 'checked' || p.name === 'pressed') {
      const t = triState(v);
      if (t !== undefined) out[p.name] = t;
    }
  }
  return out;
}

/**
 * 构建带 backendDOMNodeId 的 AX 树：保留节点绑定信息，并在跨域 OOPIF 位置注入占位节点。
 */
export function buildAxTreeFromCdpNodes(
  nodes: readonly CdpAXNode[],
  interestingOnly: boolean,
  maxDepth = 30,
  capture: AxCaptureContext = {},
): AXNode | null {
  if (!Array.isArray(nodes) || nodes.length === 0) return null;
  const byId = new Map(nodes.map(n => [n.nodeId, n]));
  const rootRaw = nodes.find(n => !n.parentId) ?? nodes[0];
  if (!rootRaw) return null;
  const visited = new Set<string>();
  const convert = (
    raw: CdpAXNode,
    depth: number,
    parentName?: string,
  ): AXNode[] => {
    if (visited.has(raw.nodeId) || depth > maxDepth) return [];
    visited.add(raw.nodeId);
    const role = cdpStr(raw.role) ?? 'generic',
      name = cdpStr(raw.name),
      description = cdpStr(raw.description);
    const vr = raw.value?.value,
      value = typeof vr === 'string' || typeof vr === 'number' ? vr : undefined;
    const props = mapCdpProperties(raw);
    const backendId =
      typeof raw.backendDOMNodeId === 'number' && raw.backendDOMNodeId > 0
        ? raw.backendDOMNodeId
        : undefined;
    const frameId = raw.frameId;
    const children: AXNode[] = [];
    if (Array.isArray(raw.childIds) && depth < maxDepth) {
      for (const cid of raw.childIds) {
        const c = byId.get(cid);
        if (c) children.push(...convert(c, depth + 1, name ?? parentName));
      }
    }
    const oopifUrl = backendId
      ? capture.oopifByBackendId?.get(backendId)
      : undefined;
    const selfNode: AXNode = {
      role,
      ...(name !== undefined ? {name} : {}),
      ...(value !== undefined ? {value} : {}),
      ...(description !== undefined ? {description} : {}),
      ...props,
      ...(backendId !== undefined ? {backendDOMNodeId: backendId} : {}),
      ...(frameId !== undefined ? {frameId} : {}),
      ...(children.length ? {children} : {}),
    };
    if (oopifUrl !== undefined) {
      selfNode.role = 'iframe';
      selfNode.oopifUrl = oopifUrl;
      selfNode.oopifReason = 'cross-origin OOPIF is not expanded';
      delete selfNode.children;
      return [selfNode];
    }
    if (interestingOnly && raw !== rootRaw) {
      if (raw.ignored || UNINTERESTING_ROLES.has(role)) return children;
      if (role === 'StaticText' && name && parentName && name === parentName)
        return children;
      if (
        STRUCTURAL_ROLES.has(role) &&
        name === undefined &&
        value === undefined &&
        description === undefined &&
        Object.keys(props).length === 0
      )
        return children;
    }
    return [selfNode];
  };
  return convert(rootRaw, 0)[0] ?? null;
}

/**
 * 通过 backendNodeId 在隔离 world 计算唯一选择器并返回 frame 级 Locator。
 * 选择器唯一性已在隔离 world 内校验（querySelectorAll === 1），无需主 world 参与。
 */
async function locateBackendNode(
  client: CDPSession,
  page: Page,
  backendNodeId: number,
  frameIdHint?: string,
): Promise<Locator | null> {
  const selectorInfo = await resolveNodeUniqueSelector(
    client,
    backendNodeId,
    frameIdHint,
  );
  if (!selectorInfo) return null;
  const frame = await resolveFrameByCdpId(page, client, selectorInfo.frameId);
  const locator = frame
    ? frame.locator(selectorInfo.selector)
    : page.locator(selectorInfo.selector);
  // Playwright 的 CSS 引擎会穿透 open shadow root，唯一性以 locator 计数为准
  const count = await locator.count().catch(() => 0);
  return count === 1 ? locator : null;
}

/**
 * 找出跨域 OOPIF 占位：`Accessibility.getFullAXTree` 只覆盖当前 target（主进程）的文档。
 * iframe 元素的内容 frame 若不在本会话的 frame 树中，说明它是跨进程 OOPIF，用占位节点代替
 * （不展开、不加 fN: 前缀）。
 */
async function detectOopifPlaceholders(
  client: CDPSession,
  frameTree: {orderedFrameIds: string[]; urls: Map<string, string>},
  rawNodes: readonly CdpAXNode[],
): Promise<Map<number, string> | undefined> {
  const sameProcessFrames = new Set(frameTree.orderedFrameIds);
  const result = new Map<number, string>();
  for (const raw of rawNodes) {
    const role = (cdpStr(raw.role) ?? '').toLowerCase();
    if (role !== 'iframe' && role !== 'iframeelement') continue;
    const backendId = raw.backendDOMNodeId;
    if (typeof backendId !== 'number' || backendId <= 0) continue;
    let contentFrameId: string | undefined;
    let src: string | undefined;
    try {
      const described = (await client.send('DOM.describeNode', {
        backendNodeId: backendId,
        depth: 0,
      })) as {node?: {frameId?: string; attributes?: string[]}};
      contentFrameId = described?.node?.frameId;
      const attrs = described?.node?.attributes ?? [];
      for (let i = 0; i + 1 < attrs.length; i += 2) {
        if (attrs[i] === 'src') src = attrs[i + 1];
      }
    } catch {
      continue;
    }
    if (!contentFrameId || sameProcessFrames.has(contentFrameId)) continue;
    result.set(
      backendId,
      frameTree.urls.get(contentFrameId) ?? src ?? 'about:blank',
    );
  }
  return result.size > 0 ? result : undefined;
}

export interface UidBinding {
  uid: string;
  /** 绑定的 CDP backendDOMNodeId；VOM 绑定（无后端 ID）为 0。 */
  backendNodeId: number;
  role: string;
  name?: string;
  /** 首次分配 uid 时的 revision（uid 的 N 前缀）。 */
  firstRevision: number;
  /** 绑定产生时的导航代次：代次变化即失效。 */
  generation: number;
  /** VOM 模式记录的稳定键选择器（隔离 world 校验唯一性）。 */
  selector?: string;
  /** AX 节点所属 CDP frameId。 */
  frameId?: string;
}

export interface PageSnapshotState {
  revision: number;
  /** 导航代次：主 frame 导航或文档替换时递增，旧代次 uid 一律失效。 */
  navigationGeneration: number;
  /** backendNodeId → uid 绑定（导航时清空）。 */
  bindings: Map<number, UidBinding>;
  /** 当前代次的 uid → 绑定。 */
  uidToBinding: Map<string, UidBinding>;
  /** 已被导航作废的 uid（有界，仅用于报「因导航失效」）。 */
  invalidatedUids: Set<string>;
  /** VOM 稳定键 → uid。 */
  vomKeys: Map<string, string>;
  nextVomCounter: number;
  snapshot?: TextSnapshotResult;
  lastLoaderId?: string;
  /** 最近 3 个 revision 的节点集合（按 uid 索引，最新在末尾）。 */
  revisions: RevisionRecord[];
  /** 最近一次因导航清空 revision 时的 revision 号（用于报告 navigated）。 */
  navigatedAtRevision?: number;
}

export interface RevisionRecord {
  revision: number;
  generation: number;
  /** 快照模式：AX 模式才参与 delta 比较（VOM delta 不在本 spec 范围内）。 */
  mode: SnapshotMode;
  nodes: Map<string, RevisionNode>;
}

/** 每页保留的 revision 上限。 */
export const MAX_RETAINED_REVISIONS = 3;

/** 保留的作废 uid 上限（够覆盖一次导航后的重试窗口，同时限制内存增长）。 */
const MAX_INVALIDATED_UIDS = 4096;

const SNAPSHOT_STATE_DEFAULT = (): PageSnapshotState => ({
  revision: 0,
  navigationGeneration: 0,
  bindings: new Map(),
  uidToBinding: new Map(),
  invalidatedUids: new Set(),
  vomKeys: new Map(),
  nextVomCounter: 0,
  revisions: [],
});

export class PageSnapshotManager {
  private readonly states = new WeakMap<object, PageSnapshotState>();

  private stateFor(page: Page): PageSnapshotState {
    const key = page as unknown as object;
    let state = this.states.get(key);
    if (!state) {
      state = SNAPSHOT_STATE_DEFAULT();
      this.states.set(key, state);
    }
    return state;
  }

  /**
   * 主 frame 发生 `framenavigated` 时的真实失效判定。
   *
   * Playwright 对同文档导航（hash 变更、pushState）也会发 `framenavigated`，直接用事件失效
   * 会误伤 SPA 路由。这里比对 CDP 的 `loaderId`：只有文档被替换才作废旧 uid。
   */
  async notifyMainFrameNavigated(page: Page): Promise<void> {
    if (!page || typeof page !== 'object') return;
    const state = this.states.get(page as unknown as object);
    if (!state) return;
    let loaderId: string | undefined;
    try {
      loaderId = await withCdpSession(
        page,
        async client => (await readFrameTree(client)).loaderId,
      );
    } catch {
      // 无 CDP 能力（测试替身）时退化为直接失效
      this.resetGeneration(state);
      state.lastLoaderId = undefined;
      return;
    }
    if (
      loaderId !== undefined &&
      state.lastLoaderId !== undefined &&
      loaderId === state.lastLoaderId
    ) {
      return;
    }
    this.resetGeneration(state);
    state.lastLoaderId = loaderId;
  }

  private resetGeneration(state: PageSnapshotState): void {
    state.navigationGeneration += 1;
    for (const uid of state.uidToBinding.keys()) state.invalidatedUids.add(uid);
    // 只保留最近一代作废 uid，避免长期累积
    if (state.invalidatedUids.size > MAX_INVALIDATED_UIDS) {
      state.invalidatedUids = new Set(
        [...state.invalidatedUids].slice(-MAX_INVALIDATED_UIDS),
      );
    }
    if (state.revisions.length > 0) {
      state.navigatedAtRevision = state.revision;
    }
    state.revisions = [];
    state.bindings.clear();
    state.uidToBinding.clear();
    state.vomKeys.clear();
    state.nextVomCounter = 0;
    state.snapshot = undefined;
  }

  private recordRevision(
    state: PageSnapshotState,
    revision: number,
    root: SnapshotNode,
    mode: SnapshotMode = 'ax',
  ): Map<string, RevisionNode> {
    const nodes =
      mode === 'vom'
        ? new Map<string, RevisionNode>()
        : flattenRevisionNodeSet(root);
    state.revisions.push({
      revision,
      generation: state.navigationGeneration,
      mode,
      nodes,
    });
    while (state.revisions.length > MAX_RETAINED_REVISIONS) {
      state.revisions.shift();
    }
    return nodes;
  }

  /**
   * 解析 delta 基线并计算增量；基线不可用时退回 full 并给出原因。
   */
  private resolveDelta(
    state: PageSnapshotState,
    revision: number,
    root: SnapshotNode,
    since: number | undefined,
  ): SnapshotDeltaResult {
    const currentNodes = flattenRevisionNodeSet(root);
    const fullLineCount = currentNodes.size;
    const fullWithReason = (
      reason: SnapshotDeltaReason,
    ): SnapshotDeltaResult => ({
      status: 'full',
      reason,
      revision,
      entries: [],
      added: 0,
      removed: 0,
      changed: 0,
    });

    let baseline: RevisionRecord | undefined;
    if (since === undefined) {
      baseline = state.revisions[state.revisions.length - 1];
    } else {
      baseline = state.revisions.find(r => r.revision === since);
    }

    if (!baseline) {
      if (state.revisions.length === 0) {
        if (
          state.navigatedAtRevision !== undefined &&
          (since === undefined || since <= state.navigatedAtRevision)
        ) {
          return fullWithReason('navigated');
        }
        return fullWithReason('no_baseline');
      }
      const oldest = state.revisions[0]!.revision;
      if (
        state.navigatedAtRevision !== undefined &&
        since !== undefined &&
        since <= state.navigatedAtRevision &&
        since < oldest
      ) {
        return fullWithReason('navigated');
      }
      if (since !== undefined && since < oldest) {
        return fullWithReason('baseline_evicted');
      }
      return fullWithReason('no_baseline');
    }

    if (baseline.generation !== state.navigationGeneration) {
      return fullWithReason('navigated');
    }
    if (baseline.mode !== 'ax') {
      // VOM 快照不参与 delta：基线不是 AX 节点集合，退回 full
      return fullWithReason('no_baseline');
    }

    const computed = computeDelta(baseline.nodes, currentNodes, {
      fullLineCount,
    });
    if (computed.status === 'too_large') {
      return fullWithReason('delta_too_large');
    }
    return {
      status: computed.status,
      baseRevision: baseline.revision,
      revision,
      entries: computed.entries,
      added: computed.added,
      removed: computed.removed,
      changed: computed.changed,
    };
  }

  async capture(
    page: Page,
    options: ExtendedSnapshotOptions = {},
  ): Promise<TextSnapshotResult> {
    return (options.mode ?? 'ax') === 'vom'
      ? this.captureVom(page, options)
      : this.captureAx(page, options);
  }

  private async captureAx(
    page: Page,
    options: ExtendedSnapshotOptions = {},
  ): Promise<TextSnapshotResult> {
    const interestingOnly = options.interestingOnly ?? !options.verbose,
      maxDepth = options.maxDepth ?? 30;
    const state = this.stateFor(page);
    const revision = state.revision + 1;
    state.revision = revision;

    let axRoot: AXNode | null = null;
    const hints = new Map<number, string>();
    if (
      typeof page.context === 'function' &&
      typeof page.context()?.newCDPSession === 'function'
    ) {
      const captured = await withCdpSession(page, async client => {
        const frameTree = await readFrameTree(client);
        // 主 frame 文档替换（loaderId 变化）视为导航：清空绑定并递增代次
        if (
          frameTree.loaderId !== undefined &&
          state.lastLoaderId !== undefined &&
          frameTree.loaderId !== state.lastLoaderId
        ) {
          this.resetGeneration(state);
        }
        if (frameTree.loaderId !== undefined)
          state.lastLoaderId = frameTree.loaderId;
        const rawNodes =
          (
            (await client.send('Accessibility.getFullAXTree')) as {
              nodes?: CdpAXNode[];
            }
          )?.nodes ?? [];
        const oopif = await detectOopifPlaceholders(
          client,
          frameTree,
          rawNodes,
        );
        const tree = buildAxTreeFromCdpNodes(
          rawNodes,
          interestingOnly,
          maxDepth,
          {oopifByBackendId: oopif},
        );
        // 仅当存在「名称为空 / role+name 重复」的可交互控件时，才额外读一次 DOMSnapshot
        const candidates = findHintCandidates(tree);
        if (candidates.length > 0) {
          try {
            const graph = await readSnapshotGraph(client);
            for (const [id, hint] of deriveHints(candidates, graph)) {
              hints.set(id, hint);
            }
          } catch {
            // hint 是增强信息：读取失败不影响快照本身
          }
        }
        return {tree};
      });
      axRoot = captured.tree;
    }

    const snapshotId = String(revision),
      idToNode = new Map<string, SnapshotNode>();
    let idCounter = 0;
    const usedUids = new Set<string>();
    const assign = (node: AXNode, depth: number): SnapshotNode => {
      const {children: _c, ...rest} = node;
      let uid: string | undefined;
      const backendNodeId = node.backendDOMNodeId;
      if (typeof backendNodeId === 'number' && backendNodeId > 0) {
        const existing = state.bindings.get(backendNodeId);
        if (existing) {
          uid = existing.uid;
          existing.role = node.role;
          if (node.name !== undefined) existing.name = node.name;
        } else {
          uid = `${revision}_${idCounter++}`;
          const binding: UidBinding = {
            uid,
            backendNodeId,
            role: node.role,
            ...(node.name !== undefined ? {name: node.name} : {}),
            ...(node.frameId !== undefined ? {frameId: node.frameId} : {}),
            firstRevision: revision,
            generation: state.navigationGeneration,
          };
          state.bindings.set(backendNodeId, binding);
          state.uidToBinding.set(uid, binding);
        }
      } else {
        uid = `${revision}_${idCounter++}`;
      }
      while (usedUids.has(uid)) uid = `${revision}_${idCounter++}`;
      usedUids.add(uid);
      const hint =
        typeof backendNodeId === 'number'
          ? hints.get(backendNodeId)
          : undefined;
      const snap: SnapshotNode = {
        ...rest,
        id: uid,
        ...(hint !== undefined ? {hint} : {}),
      };
      idToNode.set(uid, snap);
      snap.children =
        node.children && depth < maxDepth
          ? node.children.map(c => assign(c, depth + 1))
          : [];
      return snap;
    };
    const root = assign(
      axRoot ?? {role: 'WebArea', name: 'Empty Document', children: []},
      0,
    );
    const result: TextSnapshotResult = {
      snapshotId,
      revision,
      root,
      idToNode,
      formattedText: this.formatTree(root, options.verbose ?? false),
      nodeCount: idToNode.size,
    };
    if (page && typeof page === 'object') {
      if (options.delta) {
        // 基线必须取自「本次之前」的 revision，因此先计算 delta 再落盘本次 revision
        result.delta = this.resolveDelta(state, revision, root, options.since);
      }
      this.recordRevision(state, revision, root);
      state.snapshot = result;
    }
    return result;
  }

  private async captureVom(
    page: Page,
    options: SnapshotOptions = {},
  ): Promise<TextSnapshotResult> {
    const state = this.stateFor(page);
    const revision = state.revision + 1;
    state.revision = revision;
    const snapshotId = String(revision);
    const evaluated = await page.evaluate(
      (): {
        viewport: {width: number; height: number};
        nodes: InPageVomRawNode[];
      } => {
        const els = Array.from(document.querySelectorAll('*')),
          elToId = new Map<Element, number>(),
          rawNodes: InPageVomRawNode[] = [];
        els.forEach((el, i) => elToId.set(el, i + 1));
        for (const el of els) {
          const style = window.getComputedStyle(el);
          if (style.display === 'none' || style.visibility === 'hidden')
            continue;
          const bcr = el.getBoundingClientRect(),
            w = Math.round(bcr.width),
            h = Math.round(bcr.height);
          const tag = el.tagName.toLowerCase(),
            role = el.getAttribute('role') || undefined;
          const name =
            el.getAttribute('aria-label') ||
            el.getAttribute('title') ||
            el.getAttribute('placeholder') ||
            (el instanceof HTMLInputElement || el instanceof HTMLButtonElement
              ? el.value
              : undefined) ||
            undefined;
          const isInput =
            tag === 'input' || tag === 'textarea' || tag === 'select';
          const isButton =
            tag === 'button' ||
            role === 'button' ||
            (tag === 'input' &&
              (el.getAttribute('type') === 'button' ||
                el.getAttribute('type') === 'submit'));
          const isLink = tag === 'a' && el.hasAttribute('href');
          const clickable =
            isButton ||
            isLink ||
            isInput ||
            style.cursor === 'pointer' ||
            el.hasAttribute('onclick');
          const selector = el.id
            ? `#${CSS.escape(el.id)}`
            : name
              ? `[aria-label="${CSS.escape(name)}"]`
              : undefined;
          const id = elToId.get(el)!;
          rawNodes.push({
            id,
            parentId: el.parentElement
              ? (elToId.get(el.parentElement) ?? null)
              : null,
            tag,
            role: role ?? (isButton ? 'button' : isLink ? 'link' : undefined),
            name:
              name ??
              (el.childElementCount === 0
                ? el.textContent?.trim().slice(0, 80)
                : undefined),
            value:
              isInput && el instanceof HTMLInputElement ? el.value : undefined,
            text:
              el.childElementCount === 0 ? el.textContent?.trim() : undefined,
            rect:
              w > 0 && h > 0
                ? {x: Math.round(bcr.left), y: Math.round(bcr.top), w, h}
                : null,
            paintOrder: id,
            position: style.position || 'static',
            pointerEvents: style.pointerEvents || 'auto',
            clickable,
            modal:
              tag === 'dialog' ||
              role === 'dialog' ||
              role === 'alertdialog' ||
              el.getAttribute('aria-modal') === 'true',
            disabled:
              el.hasAttribute('disabled') ||
              el.getAttribute('aria-disabled') === 'true',
            focused: document.activeElement === el,
            referenceable: clickable || isInput,
            selector,
          });
        }
        return {
          viewport: {
            width:
              window.innerWidth || document.documentElement.clientWidth || 1280,
            height:
              window.innerHeight ||
              document.documentElement.clientHeight ||
              720,
          },
          nodes: rawNodes,
        };
      },
    );
    const rawById = new Map(evaluated.nodes.map(n => [n.id, n]));
    const vomResult = renderVom(
      {viewport: evaluated.viewport, nodes: evaluated.nodes as VomNode[]},
      {maxDepth: options.maxDepth},
    );
    // VOM uid 绑定真实 DOM 节点：用隔离 world 把元素序号换成 backendNodeId
    const backendByRawId = new Map<number, number>();
    if (
      typeof page.context === 'function' &&
      typeof page.context()?.newCDPSession === 'function' &&
      vomResult.refs.length > 0
    ) {
      await withCdpSession(page, async client => {
        const byIndex = await resolveBackendNodeIdsByIndex(client);
        for (const ref of vomResult.refs) {
          // VOM 的元素序号是 1-based（`document.querySelectorAll('*')` 下标 + 1）
          const backendNodeId = byIndex.get(ref.backendNodeId - 1);
          if (backendNodeId !== undefined) {
            backendByRawId.set(ref.backendNodeId, backendNodeId);
          }
        }
      });
    }
    const idToNode = new Map<string, SnapshotNode>();
    const rootUid = this.bindVomNode(
      state,
      revision,
      {role: 'WebArea', name: 'VOM Scene'},
      undefined,
    );
    const root: SnapshotNode = {
      id: rootUid,
      role: 'WebArea',
      name: 'VOM Scene',
      children: [],
    };
    idToNode.set(rootUid, root);
    for (const ref of vomResult.refs) {
      const raw = rawById.get(ref.backendNodeId);
      const backendNodeId = backendByRawId.get(ref.backendNodeId);
      const uid = this.bindVomNode(
        state,
        revision,
        {
          role: raw?.role ?? ref.role ?? 'generic',
          ...((raw?.name ?? ref.name) ? {name: raw?.name ?? ref.name} : {}),
        },
        raw?.selector,
        backendNodeId,
      );
      const snap: SnapshotNode = {
        id: uid,
        role: raw?.role ?? ref.role,
        name: raw?.name ?? ref.name,
        value: raw?.value,
        description: raw?.text,
        disabled: raw?.disabled,
        focused: raw?.focused,
      };
      idToNode.set(uid, snap);
      root.children!.push(snap);
    }
    const result: TextSnapshotResult = {
      snapshotId,
      revision,
      root,
      idToNode,
      formattedText: vomResult.text,
      nodeCount: idToNode.size,
    };
    if (page && typeof page === 'object') {
      // VOM 不参与 delta（spec #29 增量 2：仅 AX 模式支持 delta），但仍记录本次 revision，
      // 保证 revision 序号与返回的 revision 一致（不会出现“序号跳过却没记录”）。
      this.recordRevision(state, revision, root, 'vom');
      state.snapshot = result;
    }
    return result;
  }

  /**
   * VOM 节点绑定：以 `selector`（或 role+name）作为稳定键复用 uid，
   * 使同一真实 DOM 节点跨快照保持同一 uid。
   */
  private bindVomNode(
    state: PageSnapshotState,
    revision: number,
    node: {role: string; name?: string},
    selector?: string,
    backendNodeId?: number,
  ): string {
    if (typeof backendNodeId === 'number' && backendNodeId > 0) {
      const existing = state.bindings.get(backendNodeId);
      if (existing) {
        existing.role = node.role;
        if (node.name !== undefined) existing.name = node.name;
        if (selector !== undefined) existing.selector = selector;
        return existing.uid;
      }
      const uid = `${revision}_${state.nextVomCounter}`;
      state.nextVomCounter += 1;
      const binding: UidBinding = {
        uid,
        backendNodeId,
        role: node.role,
        ...(node.name !== undefined ? {name: node.name} : {}),
        ...(selector !== undefined ? {selector} : {}),
        firstRevision: revision,
        generation: state.navigationGeneration,
      };
      state.bindings.set(backendNodeId, binding);
      state.uidToBinding.set(uid, binding);
      if (selector) state.vomKeys.set(`selector:${selector}`, uid);
      return uid;
    }
    const key = selector
      ? `selector:${selector}`
      : `ax:${node.role}:${node.name ?? ''}`;
    const existingUid = state.vomKeys.get(key);
    if (existingUid) {
      const existing = state.uidToBinding.get(existingUid);
      if (existing) {
        existing.role = node.role;
        if (node.name !== undefined) existing.name = node.name;
        if (selector !== undefined) existing.selector = selector;
      }
      return existingUid;
    }
    const uid = `${revision}_${state.nextVomCounter}`;
    state.nextVomCounter += 1;
    state.vomKeys.set(key, uid);
    const binding: UidBinding = {
      uid,
      backendNodeId: 0,
      role: node.role,
      ...(node.name !== undefined ? {name: node.name} : {}),
      ...(selector !== undefined ? {selector} : {}),
      firstRevision: revision,
      generation: state.navigationGeneration,
    };
    state.uidToBinding.set(uid, binding);
    return uid;
  }

  getSnapshot(page: Page): TextSnapshotResult | undefined {
    return page && typeof page === 'object'
      ? this.states.get(page as unknown as object)?.snapshot
      : undefined;
  }

  /**
   * 解析 uid → 当前可用的 Locator。
   *
   * 流程：绑定节点 → 隔离 world 计算唯一选择器 → frame 级 Locator 并校验唯一性；
   * 节点已失效或选择器不唯一时，按记录的 role+name 重新匹配（唯一→使用，零→失效，多→歧义）。
   */
  async getLocatorByUid(page: Page, uid: string): Promise<Locator> {
    const state =
      page && typeof page === 'object'
        ? this.states.get(page as unknown as object)
        : undefined;
    if (!state) {
      throw new Error(
        'No snapshot found for the page. Please run take_snapshot first to capture page elements.',
      );
    }
    const binding = state.uidToBinding.get(uid);
    if (!binding && state.invalidatedUids.has(uid)) {
      throw uidNavigationStaleError(uid);
    }
    if (binding && binding.generation !== state.navigationGeneration) {
      throw uidNavigationStaleError(uid);
    }
    const snapshot = state.snapshot;
    const node = snapshot?.idToNode.get(uid);
    if (!binding && !node) {
      if (!snapshot) {
        throw new Error(
          'No snapshot found for the page. Please run take_snapshot first to capture page elements.',
        );
      }
      throw new Error(
        `Element uid "${uid}" not found in page snapshot. The page content may have changed. Please run take_snapshot to refresh.`,
      );
    }
    const role = binding?.role ?? node?.role;
    const name =
      binding?.name ?? (node?.name ? String(node.name).trim() : undefined);

    if (
      typeof page.context === 'function' &&
      typeof page.context()?.newCDPSession === 'function'
    ) {
      const backendNodeId = binding?.backendNodeId;
      const resolved = await withCdpSession(page, async client => {
        // 1. VOM 绑定：先在隔离 world 校验记录的选择器仍唯一
        if (binding?.selector) {
          const count = await countSelectorInIsolatedWorld(
            client,
            binding.selector,
          );
          if (count === 1) return {locator: page.locator(binding.selector)};
        }
        // 2. AX 绑定：通过 backendNodeId 在隔离 world 计算当下唯一选择器
        if (typeof backendNodeId === 'number' && backendNodeId > 0) {
          const located = await locateBackendNode(
            client,
            page,
            backendNodeId,
            binding?.frameId,
          );
          if (located) return {locator: located};
        }
        // 3. 回退：按记录的 role+name 重新匹配（唯一候选 → 使用）
        const candidates = await queryAxCandidates(client, role, name);
        if (candidates.length === 1) {
          const candidate = candidates[0]!;
          const located = await locateBackendNode(
            client,
            page,
            candidate.backendNodeId,
            candidate.frameId,
          );
          if (located) return {locator: located};
          // 隔离 world 算不出唯一选择器时退回 role+name 定位器，但同样必须先校验
          // 它只匹配 1 个元素（spec 要求），否则不能猜测。
          const fallback = this.roleNameLocator(page, role, name);
          const count = await fallback.count().catch(() => 0);
          if (count === 1) return {locator: fallback};
          return {candidatesCount: count > 1 ? count : 0};
        }
        return {candidatesCount: candidates.length};
      });
      if (resolved.locator) return resolved.locator;
      const candidatesCount =
        'candidatesCount' in resolved ? (resolved.candidatesCount ?? 0) : 0;
      if (candidatesCount > 1) {
        throw uidAmbiguousError(uid, candidatesCount, role, name);
      }
      throw uidDetachedError(uid, role, name);
    }

    // 无 CDP 能力时（测试替身 / 降级）：直接用记录的 role+name 构造定位器
    return this.roleNameLocator(page, role, name);
  }

  private roleNameLocator(
    page: Page,
    role: string | undefined,
    name: string | undefined,
  ): Locator {
    const lower = role?.toLowerCase() as
      | Parameters<Page['getByRole']>[0]
      | undefined;
    const validRole = lower && VALID_ROLES.has(lower) ? lower : undefined;
    if (validRole && name)
      return page.getByRole(validRole, {name, exact: false});
    if (validRole) return page.getByRole(validRole);
    if (name) return page.getByText(name, {exact: false});
    return page.locator(`[aria-label="${name ?? ''}"]`);
  }

  clear(page?: Page): void {
    if (page && typeof page === 'object') {
      this.states.delete(page as unknown as object);
    }
  }

  private formatTree(node: SnapshotNode, verbose: boolean, depth = 0): string {
    if (node.oopifReason) {
      return `${'  '.repeat(depth)}uid=${node.id} ${formatOopifPlaceholder(node.oopifUrl ?? 'about:blank')} (reason: ${node.oopifReason})`;
    }
    const parts = [`uid=${node.id}`];
    if (node.role) parts.push(node.role);
    if (node.name) parts.push(`"${node.name.replace(/\n+/g, ' ')}"`);
    if (node.value !== undefined) parts.push(`value="${String(node.value)}"`);
    if (node.level !== undefined) parts.push(`(level=${node.level})`);
    if (node.focused) parts.push('(focused)');
    if (node.disabled) parts.push('(disabled)');
    if (node.checked !== undefined)
      parts.push(`(checked=${String(node.checked)})`);
    if (verbose && node.description)
      parts.push(`description="${node.description}"`);
    if (node.hint) parts.push(`hint="${node.hint}"`);
    const lines = [`${'  '.repeat(depth)}${parts.join(' ')}`];
    for (const child of node.children ?? [])
      lines.push(this.formatTree(child, verbose, depth + 1));
    return lines.join('\n');
  }
}
