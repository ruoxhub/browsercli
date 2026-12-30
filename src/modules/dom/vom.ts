/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}
export interface Viewport {
  width: number;
  height: number;
}
export type LayerKind = 'page' | 'modal' | 'mask';

export interface VomNode {
  id: number;
  parentId: number | null;
  backendNodeId?: number;
  frameId?: string;
  contextScopeId?: string;
  referenceable?: boolean;
  role?: string;
  name?: string;
  value?: string;
  checked?: boolean | 'mixed';
  focused?: boolean;
  placeholder?: string;
  inForm?: boolean;
  inputState?: 'empty' | 'filled' | 'default' | 'unknown';
  href?: string;
  text?: string;
  nearbyText?: string;
  tag: string;
  rect: Rect | null;
  paintOrder: number;
  position: string;
  pointerEvents: string;
  cursor?: string;
  dragHint?: 'draggable' | 'drag-handle' | 'drop-target' | false;
  clickable?: boolean;
  attrs?: Record<string, string>;
  modal?: boolean;
  sensitive?: boolean;
  disabled?: boolean;
  inert?: boolean;
  hasNativeDescendant?: boolean;
  insideNative?: boolean;
}

export interface VomScene {
  viewport: Viewport;
  nodes: VomNode[];
  rootFrameId?: string;
}

export interface VomOptions {
  maxDepth?: number;
}
export interface SnapshotGraphLike {
  nodes: Array<{
    backendNodeId: number;
    tagName: string;
    text: string;
    isVisible: boolean;
    isInteractive: boolean;
    bounds?: {x: number; y: number; width: number; height: number};
    computedStyles: Record<string, string>;
    attributes: Record<string, string>;
    nodeType?: number;
    isSensitive?: boolean;
    hasInputValue?: boolean;
    inputValue?: string;
    checked?: boolean;
    paintOrder?: number;
    frameId?: string;
  }>;
  parentByBackendNodeId: Map<number, number>;
}
export interface VomProjectionOptions {
  viewport: Viewport;
  rootFrameId?: string;
}
const implicitRole = (
  tag: string,
  attrs: Record<string, string>,
): string | undefined => {
  const t = tag.toLowerCase();
  if (attrs.role) return attrs.role;
  if (t === 'textarea') return 'textbox';
  if (t === 'select') return 'combobox';
  if (t === 'button') return 'button';
  if (t === 'dialog') return 'dialog';
  if (t === 'a' && attrs.href !== undefined) return 'link';
  if (t === 'input') {
    const type = (attrs.type ?? 'text').toLowerCase();
    if (type === 'checkbox') return 'checkbox';
    if (type === 'radio') return 'radio';
    if (type === 'search') return 'searchbox';
    if (['button', 'submit', 'reset'].includes(type)) return 'button';
    return 'textbox';
  }
  return undefined;
};
export function snapshotGraphToVomScene(
  graph: SnapshotGraphLike,
  options: VomProjectionOptions,
): VomScene {
  const visible = new Set(
    graph.nodes.filter(n => n.isVisible).map(n => n.backendNodeId),
  );
  const parentFor = (id: number): number | null => {
    let p = graph.parentByBackendNodeId.get(id);
    while (p !== undefined && !visible.has(p))
      p = graph.parentByBackendNodeId.get(p);
    return p ?? null;
  };
  const nodes: VomNode[] = [];
  for (const n of graph.nodes) {
    if (!visible.has(n.backendNodeId)) continue;
    const role = implicitRole(n.tagName, n.attributes);
    if (!role && !n.text && !n.isInteractive) continue;
    const sensitive = n.isSensitive === true;
    let name: string | undefined;
    if (sensitive) name = n.hasInputValue ? '•••' : '[empty]';
    else
      name = n.inputValue || n.text || n.attributes['aria-label'] || undefined;
    let inputState: VomNode['inputState'];
    if (sensitive) inputState = n.hasInputValue ? 'filled' : 'empty';
    nodes.push({
      id: n.backendNodeId,
      parentId: parentFor(n.backendNodeId),
      backendNodeId: n.backendNodeId,
      frameId: n.frameId,
      role,
      name,
      text: sensitive ? '' : n.text,
      tag: n.tagName,
      rect: n.bounds
        ? {x: n.bounds.x, y: n.bounds.y, w: n.bounds.width, h: n.bounds.height}
        : null,
      paintOrder: n.paintOrder ?? 0,
      position: n.computedStyles.position ?? 'static',
      pointerEvents: n.computedStyles['pointer-events'] ?? 'auto',
      cursor: n.computedStyles.cursor,
      clickable: n.isInteractive,
      sensitive,
      modal: role === 'dialog' || n.attributes['aria-modal'] === 'true',
      inputState,
      checked: n.checked,
    });
  }
  return {viewport: options.viewport, nodes, rootFrameId: options.rootFrameId};
}
export interface VomRef {
  ref: string;
  backendNodeId: number;
  frameId?: string;
}
export interface RenderedRef extends VomRef {
  role?: string;
  name?: string;
  ctx?: string;
  line: number;
}
export interface VomResult {
  text: string;
  refs: RenderedRef[];
  truncated: boolean;
}
export interface BlockingLayer {
  rootId: number;
  kind: Exclude<LayerKind, 'page'>;
  coverage: number;
  members: Set<number>;
}

const SKIP_ROLES = new Set([
  'generic',
  'none',
  'presentation',
  'inlinetextbox',
]);
const INTERACTIVE_ROLES = new Set(
  'button checkbox combobox listbox link menuitem menuitemcheckbox menuitemradio option radio scrollbar searchbox slider spinbutton switch tab textbox treeitem'.split(
    ' ',
  ),
);
const STRUCTURAL_ROLES = new Set(
  'alert alertdialog article banner cell columnheader complementary contentinfo definition dialog directory document feed figure form grid gridcell group heading iframe img list listitem main navigation paragraph region rootwebarea row rowgroup rowheader search section status table term toolbar tree webarea'.split(
    ' ',
  ),
);
const NATIVE_TAGS = new Set(['button', 'input', 'select', 'textarea']);
const GRAPHIC_TAGS = new Set(['svg', 'use', 'path', 'g', 'symbol']);
const POSITIONED = new Set(['fixed', 'absolute', 'sticky']);
const FORM_TAGS = new Set(['input', 'textarea', 'select']);
const CONTEXT_ROLES = new Set([
  'heading',
  'article',
  'section',
  'group',
  'region',
  'row',
  'form',
]);
const BOUNDARY_ROLES = new Set([
  'region',
  'form',
  'section',
  'article',
  'row',
  'listitem',
  'group',
]);
const WEAK_LABELS = new Set(
  'add apply cancel delete edit go more open remove reset save select submit suspend view close confirm continue'.split(
    ' ',
  ),
);
const URL_ACTION_ROLES = new Set([
  'row',
  'cell',
  'gridcell',
  'listitem',
  'rowheader',
]);

const nRole = (n: VomNode) => n.role?.toLowerCase() ?? '';
const nTag = (n: VomNode) => n.tag.toLowerCase();
const cleaned = (v: string | undefined) => {
  const t = v?.replace(/\s+/g, ' ').trim();
  return t || undefined;
};
const normKey = (s: string) => s.split(/\s+/).join(' ').toLowerCase();

export const isVomStructuralRole = (role: string | undefined) =>
  STRUCTURAL_ROLES.has(role?.toLowerCase() ?? '');

export function coverage(rect: Rect | null, vp: Viewport): number {
  if (!rect || vp.width <= 0 || vp.height <= 0) return 0;
  const ix = Math.max(
    0,
    Math.min(rect.x + rect.w, vp.width) - Math.max(rect.x, 0),
  );
  const iy = Math.max(
    0,
    Math.min(rect.y + rect.h, vp.height) - Math.max(rect.y, 0),
  );
  return ix * iy <= 0 ? 0 : Math.min(1, (ix * iy) / (vp.width * vp.height));
}

export function spansViewport(rect: Rect | null, vp: Viewport): boolean {
  if (!rect || vp.width <= 0 || vp.height <= 0) return false;
  return (
    rect.x <= 1 &&
    rect.y <= 1 &&
    rect.x + rect.w >= vp.width - 1 &&
    rect.y + rect.h >= vp.height - 1
  );
}

export function detectBlockingLayer(
  nodes: VomNode[],
  vp: Viewport,
  rootFrameId?: string,
): BlockingLayer | null {
  let blocker: {node: VomNode; coverage: number} | null = null;
  for (const node of nodes) {
    if (rootFrameId !== undefined && node.frameId !== rootFrameId) continue;
    if (node.pointerEvents === 'none' || !POSITIONED.has(node.position))
      continue;
    const cov = coverage(node.rect, vp);
    if (!(spansViewport(node.rect, vp) || (node.modal === true && cov > 0)))
      continue;
    if (
      !blocker ||
      cov > blocker.coverage ||
      (cov === blocker.coverage && node.paintOrder > blocker.node.paintOrder)
    ) {
      blocker = {node, coverage: cov};
    }
  }
  if (!blocker) return null;
  const members = new Set<number>();
  for (const node of nodes) {
    if (
      node.frameId === blocker.node.frameId &&
      node.paintOrder >= blocker.node.paintOrder
    )
      members.add(node.id);
  }
  let kind: BlockingLayer['kind'] = 'mask';
  for (const node of nodes) {
    if (!members.has(node.id)) continue;
    const r = nRole(node),
      t = nTag(node);
    if (
      node.modal === true ||
      t === 'dialog' ||
      r === 'dialog' ||
      r === 'alertdialog' ||
      FORM_TAGS.has(t) ||
      t === 'iframe'
    ) {
      kind = 'modal';
      break;
    }
  }
  return {rootId: blocker.node.id, kind, coverage: blocker.coverage, members};
}

function isUrlAction(node: VomNode): boolean {
  if (!URL_ACTION_ROLES.has(nRole(node))) return false;
  const name = cleaned(node.name);
  return (
    name !== undefined &&
    (name.startsWith('http://') || name.startsWith('https://'))
  );
}

export function isVomReferenceNode(node: VomNode): boolean {
  return (
    node.referenceable !== false &&
    (INTERACTIVE_ROLES.has(nRole(node)) || isUrlAction(node))
  );
}

function shouldRender(node: VomNode): boolean {
  if (!node.role) return false;
  const r = nRole(node);
  return (
    !SKIP_ROLES.has(r) &&
    (INTERACTIVE_ROLES.has(r) ||
      isVomStructuralRole(r) ||
      cleaned(node.name) !== undefined)
  );
}

function buildParentMap(nodes: VomNode[]): Map<number, number | null> {
  const ids = new Set(nodes.map(n => n.id));
  return new Map(
    nodes.map(n => [
      n.id,
      n.parentId !== null && ids.has(n.parentId) ? n.parentId : null,
    ]),
  );
}

function buildChildren(nodes: VomNode[]): Map<number | null, VomNode[]> {
  const children = new Map<number | null, VomNode[]>();
  const ids = new Set(nodes.map(n => n.id));
  for (const n of nodes) {
    const pid = n.parentId !== null && ids.has(n.parentId) ? n.parentId : null;
    const list = children.get(pid);
    if (list) list.push(n);
    else children.set(pid, [n]);
  }
  return children;
}

export function applyVomInteractionRecovery(nodes: VomNode[]): VomNode[] {
  const parentMap = buildParentMap(nodes);
  const recoveredRoleById = new Map<number, string>();
  const recoveredNameById = new Map<number, string>();
  for (const node of nodes) {
    if (isVomReferenceNode(node)) continue;
    if (
      node.pointerEvents === 'none' ||
      node.disabled ||
      node.inert ||
      node.insideNative ||
      node.hasNativeDescendant
    )
      continue;
    const tag = nTag(node);
    if (NATIVE_TAGS.has(tag) || tag === 'a' || GRAPHIC_TAGS.has(tag)) continue;
    const name =
      cleaned(node.name) ?? cleaned(node.text) ?? cleaned(node.nearbyText);
    if (!name) continue;
    const area = node.rect
      ? Math.max(0, node.rect.w) * Math.max(0, node.rect.h)
      : 0;
    const hasHandler = Boolean(node.clickable);
    if (area > 180_000 && !(area <= 360_000 && hasHandler)) continue;
    const r = nRole(node);
    if (
      !hasHandler &&
      !((!r || SKIP_ROLES.has(r)) && node.cursor === 'pointer')
    )
      continue;
    recoveredRoleById.set(node.id, 'button');
    recoveredNameById.set(node.id, name);
  }
  for (const node of nodes) {
    if (!recoveredRoleById.has(node.id)) continue;
    let cur = parentMap.get(node.id) ?? null,
      guard = 0;
    while (cur !== null && guard++ <= parentMap.size) {
      recoveredRoleById.delete(cur);
      cur = parentMap.get(cur) ?? null;
    }
  }
  return nodes.map(n =>
    recoveredRoleById.has(n.id)
      ? {
          ...n,
          role: recoveredRoleById.get(n.id),
          name: recoveredNameById.get(n.id) ?? n.name,
        }
      : n,
  );
}

function cleanContextLabel(
  v: string | undefined,
  targetName: string,
): string | undefined {
  const c = cleaned(v);
  if (
    !c ||
    /<!\[endif\]|<!--|-->|<\/?[a-z][^>]*>/i.test(c) ||
    /(https?:\/\/|encodeURIComponent|site_code|target="_blank")/.test(c)
  )
    return undefined;
  const k = normKey(c);
  if (
    !k ||
    k === normKey(targetName) ||
    k.startsWith('ctx_') ||
    k === 'section' ||
    WEAK_LABELS.has(k) ||
    c === '欢迎' ||
    k.includes('icp') ||
    k.includes('备案') ||
    /^\d{5,}$/.test(c)
  )
    return undefined;
  return c;
}

function handleContext(
  node: VomNode,
  dupNames: Set<string>,
  parentMap: Map<number, number | null>,
  nodesById: Map<number, VomNode>,
  children: Map<number | null, VomNode[]>,
  siblingIndex: Map<number, number>,
): string[] {
  const targetName = cleaned(node.name);
  if (!targetName || !dupNames.has(normKey(targetName))) return [];
  const candidates: Array<{
    text: string;
    source: 'same' | 'owned';
    order: number;
  }> = [];
  let cur = parentMap.get(node.id) ?? null,
    guard = 0;
  while (cur !== null && guard++ <= parentMap.size) {
    const p = nodesById.get(cur);
    if (!p || p.contextScopeId !== node.contextScopeId) break;
    if (CONTEXT_ROLES.has(nRole(p))) {
      const lbl = cleanContextLabel(
        p.name ?? p.text ?? p.nearbyText,
        targetName,
      );
      if (lbl)
        candidates.push({text: lbl, source: 'owned', order: candidates.length});
    }
    cur = parentMap.get(cur) ?? null;
  }
  const collectSubtree = (n: VomNode, out: string[]) => {
    if (n.contextScopeId !== node.contextScopeId || isVomReferenceNode(n))
      return;
    const lbl = cleanContextLabel(n.name ?? n.text ?? n.nearbyText, targetName);
    if (lbl) {
      out.push(lbl);
      return;
    }
    for (const c of children.get(n.id) ?? []) {
      collectSubtree(c, out);
      if (out.length >= 3) return;
    }
  };
  const sameLabels: string[] = [];
  let cid = node.id,
    pid = parentMap.get(node.id) ?? null,
    g = 0;
  while (pid !== null && g++ <= parentMap.size) {
    const sibs = children.get(pid) ?? [];
    const end = siblingIndex.get(cid) ?? sibs.length;
    const prefix: string[] = [];
    for (let i = 0; i < end; i++) {
      collectSubtree(sibs[i], prefix);
      while (prefix.length > 3) prefix.shift();
    }
    sameLabels.unshift(...prefix);
    while (sameLabels.length > 3) sameLabels.pop();
    const p = nodesById.get(pid);
    if (
      !p ||
      p.contextScopeId !== node.contextScopeId ||
      BOUNDARY_ROLES.has(nRole(p))
    )
      break;
    cid = pid;
    pid = parentMap.get(pid) ?? null;
  }
  sameLabels.forEach((text, order) =>
    candidates.push({text, source: 'same', order}),
  );
  candidates.sort(
    (a, b) =>
      (a.source === b.source ? 0 : a.source === 'same' ? -1 : 1) ||
      a.order - b.order,
  );
  return candidates.length > 0 ? [candidates[0].text] : [];
}

function renderNodes(
  nodes: VomNode[],
  options: VomOptions,
  header: string[],
): VomResult {
  const children = buildChildren(nodes);
  const parentMap = buildParentMap(nodes);
  const nodesById = new Map(nodes.map(n => [n.id, n]));
  const siblingIndex = new Map<number, number>();
  for (const sibs of children.values())
    sibs.forEach((n, i) => siblingIndex.set(n.id, i));
  const counts = new Map<string, number>();
  for (const n of nodes) {
    if (!isVomReferenceNode(n)) continue;
    const name = cleaned(n.name);
    if (name) counts.set(normKey(name), (counts.get(normKey(name)) ?? 0) + 1);
  }
  const dupNames = new Set(
    [...counts].filter(([, c]) => c > 1).map(([k]) => k),
  );
  const maxDepth = options.maxDepth ?? Infinity;
  const lines = [...header],
    refs: RenderedRef[] = [];
  let nextRef = 1,
    truncated = false;
  const stack: Array<{node: VomNode; depth: number}> = (
    children.get(null) ?? []
  )
    .map(n => ({node: n, depth: 1}))
    .reverse();
  while (stack.length > 0) {
    const {node, depth} = stack.pop()!;
    if (!shouldRender(node)) {
      for (const c of [...(children.get(node.id) ?? [])].reverse())
        stack.push({node: c, depth});
      continue;
    }
    if (depth > maxDepth) {
      truncated = true;
      continue;
    }
    const ref = isVomReferenceNode(node) ? `e${nextRef++}` : undefined;
    const ctx = ref
      ? handleContext(
          node,
          dupNames,
          parentMap,
          nodesById,
          children,
          siblingIndex,
        )
      : [];
    const role = nRole(node),
      name = cleaned(node.name),
      rawVal = cleaned(node.value);
    let line = `${'  '.repeat(depth)}${ref ? `@${ref} ` : ''}${node.role ?? 'generic'}`;
    if (name) line += ` ${JSON.stringify(name)}`;
    if (ctx.length) line += ` [ctx: ${ctx.join(' > ')}]`;
    if (role === 'link' && node.href) line += ` [→ ${node.href}]`;
    if (node.disabled) line += ' [disabled]';
    if (node.checked !== undefined)
      line += ` [${node.checked === 'mixed' ? 'mixed' : node.checked ? 'checked' : 'unchecked'}]`;
    if (role === 'textbox' || role === 'searchbox')
      line += ` [${node.inputState ?? (rawVal === undefined ? 'empty' : 'filled')}]`;
    const ph = cleaned(node.placeholder);
    if (ph) line += ` placeholder=${JSON.stringify(ph)}`;
    if (rawVal !== undefined)
      line += ` =${JSON.stringify(node.sensitive ? '•••' : rawVal.slice(0, 200))}`;
    if (ref)
      refs.push({
        ref,
        backendNodeId: node.backendNodeId ?? node.id,
        ...(node.frameId ? {frameId: node.frameId} : {}),
        ...(node.role ? {role: node.role} : {}),
        ...(name ? {name} : {}),
        ...(ctx.length ? {ctx: ctx.join(' > ')} : {}),
        line: lines.length,
      });
    lines.push(line);
    const skipRefChildren =
      ((role === 'textbox' || role === 'searchbox') &&
        (nTag(node) === 'input' || nTag(node) === 'textarea')) ||
      (Boolean(name) &&
        [
          'button',
          'link',
          'menuitem',
          'tab',
          'switch',
          'checkbox',
          'radio',
          'combobox',
        ].includes(role));
    if (ref && skipRefChildren) continue;
    for (const c of [...(children.get(node.id) ?? [])].reverse())
      stack.push({node: c, depth: depth + 1});
  }
  return {text: lines.join('\n'), refs, truncated};
}

export function renderVom(
  scene: VomScene,
  options: VomOptions = {},
): VomResult {
  const nodes = applyVomInteractionRecovery(scene.nodes);
  const layer = detectBlockingLayer(nodes, scene.viewport, scene.rootFrameId);
  if (layer) {
    const childMap = new Map<number, number[]>();
    for (const n of nodes)
      if (n.parentId !== null)
        childMap.set(n.parentId, [...(childMap.get(n.parentId) ?? []), n.id]);
    const inc = new Set(layer.members),
      q = [...layer.members];
    while (q.length)
      for (const cid of childMap.get(q.pop()!) ?? [])
        if (!inc.has(cid)) {
          inc.add(cid);
          q.push(cid);
        }
    const hidden = nodes.filter(n => !inc.has(n.id) && shouldRender(n)).length;
    const res = renderNodes(
      nodes.filter(n => inc.has(n.id)),
      options,
      [
        '@vom 1',
        `@view ${scene.viewport.width}x${scene.viewport.height}`,
        '@layers 2 focus=L1',
        `L1 ${layer.kind} cover=${Math.round(layer.coverage * 100)}%`,
      ],
    );
    return {
      ...res,
      text: `${res.text}\nL2 page … occluded by L1 (~${hidden} nodes, not actionable)`,
    };
  }
  return renderNodes(nodes, options, [
    '@vom 1',
    `@view ${scene.viewport.width}x${scene.viewport.height}`,
    '@layers 1 focus=L1',
    'L1 page',
  ]);
}
