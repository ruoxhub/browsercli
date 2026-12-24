/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * uid → Locator 的定位桥接原语。
 *
 * 所有选择器计算与候选查询都在隔离 world 中执行：不写 DOM 属性、不在主 world
 * 注入任何函数，页面 JS 无法察觉 uid 解析过程。
 */
import type {CDPSession, Frame, Page} from 'patchright';

import {
  createToolError,
  ErrorCodes,
  type ToolError,
} from '../../utils/errors.js';

export const ISOLATED_WORLD_NAME = 'browsercli_uid_isolated_world';

/**
 * 节点自身标识属性（按优先级）。uid 选择器计算与 hint 推导共用同一份清单。
 */
export const TESTID_ATTRS = [
  'data-testid',
  'data-test-id',
  'data-test',
  'data-cy',
  'data-qa',
] as const;

/**
 * 在隔离 world 中执行的唯一选择器计算函数（`this` 为已解析的 DOM 元素）。
 *
 * 优先级：`#id` → testid 类属性 → 逐级缩短的结构路径（`tag:nth-of-type(n)`）。
 * 每一步都用 `querySelectorAll` 校验唯一性；无法得到唯一选择器时返回 null。
 * 函数源码会通过 `Runtime.callFunctionOn` 发送到隔离 world，因此不能引用外部作用域。
 */
export const COMPUTE_UNIQUE_SELECTOR_FUNCTION = `function () {
  var el = this;
  if (!el || el.nodeType !== 1) return null;
  var esc = function (s) {
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(s);
    return String(s).replace(/[^a-zA-Z0-9_-]/g, function (c) { return '\\\\' + c; });
  };
  var unique = function (sel) {
    try { return document.querySelectorAll(sel).length === 1; } catch (e) { return false; }
  };
  var id = el.getAttribute && el.getAttribute('id');
  if (id) {
    var idSel = '#' + esc(id);
    if (unique(idSel)) return idSel;
  }
  var testAttrs = ${JSON.stringify(TESTID_ATTRS)};
  for (var i = 0; i < testAttrs.length; i++) {
    var attr = testAttrs[i];
    var value = el.getAttribute && el.getAttribute(attr);
    if (value) {
      var attrSel = '[' + attr + '="' + String(value).replace(/"/g, '\\\\"') + '"]';
      if (unique(attrSel)) return attrSel;
    }
  }
  var parts = [];
  var cur = el;
  while (cur && cur.nodeType === 1) {
    var parent = cur.parentElement;
    var tag = cur.tagName.toLowerCase();
    if (!parent) {
      parts.unshift(tag);
      break;
    }
    var sibs = [];
    for (var j = 0; j < parent.children.length; j++) {
      if (parent.children[j].tagName === cur.tagName) sibs.push(parent.children[j]);
    }
    var idx = sibs.indexOf(cur) + 1;
    parts.unshift(sibs.length > 1 ? tag + ':nth-of-type(' + idx + ')' : tag);
    var candidate = parts.join(' > ');
    if (unique(candidate)) return candidate;
    cur = parent;
  }
  var full = parts.join(' > ');
  return full && unique(full) ? full : null;
}`;

export interface FrameTreeInfo {
  mainFrameId?: string;
  loaderId?: string;
  /** frameId → url（含子 frame，顺序与 `page.frames()` 一致）。 */
  urls: Map<string, string>;
  /** 深度优先遍历得到的 frameId 顺序，与 `page.frames()` 对齐。 */
  orderedFrameIds: string[];
}

interface RawFrameTree {
  frame?: {id?: string; loaderId?: string; url?: string};
  childFrames?: RawFrameTree[];
}

/** 读取主 frame 的 frameId / loaderId 以及所有 frame 的 url。 */
export async function readFrameTree(
  client: CDPSession,
): Promise<FrameTreeInfo> {
  const info: FrameTreeInfo = {urls: new Map(), orderedFrameIds: []};
  try {
    const result = (await client.send('Page.getFrameTree')) as {
      frameTree?: RawFrameTree;
    };
    const tree = result?.frameTree;
    if (!tree) return info;
    info.mainFrameId = tree.frame?.id;
    info.loaderId = tree.frame?.loaderId;
    const walk = (node: RawFrameTree | undefined): void => {
      if (!node) return;
      if (node.frame?.id) {
        info.orderedFrameIds.push(node.frame.id);
        if (node.frame.url) info.urls.set(node.frame.id, node.frame.url);
      }
      for (const child of node.childFrames ?? []) walk(child);
    };
    walk(tree);
  } catch {
    // getFrameTree 不可用时降级：调用方按主 frame 处理
  }
  return info;
}

export interface ResolvedNodeSelector {
  selector: string;
  frameId?: string;
}

export interface AxCandidate {
  backendNodeId: number;
  frameId?: string;
}

/**
 * 通过 backendNodeId 定位节点，并在其所属 frame 的隔离 world 中计算当下唯一的选择器。
 * 节点已脱离 DOM 或选择器不唯一时返回 null（交由 role+name 回退逻辑处理）。
 */
export async function resolveNodeUniqueSelector(
  client: CDPSession,
  backendNodeId: number,
  frameIdHint?: string,
): Promise<ResolvedNodeSelector | null> {
  let frameId: string | undefined = frameIdHint;
  if (!frameId) {
    // `describeNode` 的 `node.frameId` 只对 frame owner 元素（iframe）填充
    try {
      const described = (await client.send('DOM.describeNode', {
        backendNodeId,
        depth: 0,
      })) as {node?: {frameId?: string}};
      frameId = described?.node?.frameId;
    } catch {
      return null;
    }
  }
  if (!frameId) {
    const tree = await readFrameTree(client);
    frameId = tree.mainFrameId;
  }
  if (!frameId) return null;

  const contextId = await createIsolatedWorld(client, frameId);
  if (contextId === undefined) return null;

  let objectId: string | undefined;
  try {
    const resolved = (await client.send('DOM.resolveNode', {
      backendNodeId,
      executionContextId: contextId,
    })) as {object?: {objectId?: string}};
    objectId = resolved?.object?.objectId;
  } catch {
    return null;
  }
  if (!objectId) return null;

  try {
    const evaluated = (await client.send('Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: COMPUTE_UNIQUE_SELECTOR_FUNCTION,
      returnByValue: true,
    })) as {result?: {value?: unknown}};
    const value = evaluated?.result?.value;
    if (typeof value !== 'string' || value.length === 0) return null;
    return {selector: value, frameId};
  } catch {
    return null;
  } finally {
    try {
      await client.send('Runtime.releaseObject', {objectId});
    } catch {
      // 忽略释放失败
    }
  }
}

async function createIsolatedWorld(
  client: CDPSession,
  frameId: string,
): Promise<number | undefined> {
  try {
    const created = (await client.send('Page.createIsolatedWorld', {
      frameId,
      worldName: ISOLATED_WORLD_NAME,
      grantUniveralAccess: false,
    })) as {executionContextId?: number};
    return typeof created?.executionContextId === 'number'
      ? created.executionContextId
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 在隔离 world 中统计选择器匹配数量（只读 `querySelectorAll`，不触碰 DOM）。
 */
export async function countSelectorInIsolatedWorld(
  client: CDPSession,
  selector: string,
  frameId?: string,
): Promise<number> {
  const tree = frameId ? undefined : await readFrameTree(client);
  const effectiveFrameId = frameId ?? tree?.mainFrameId;
  if (!effectiveFrameId) return 0;
  const contextId = await createIsolatedWorld(client, effectiveFrameId);
  if (contextId === undefined) return 0;
  try {
    const evaluated = (await client.send('Runtime.evaluate', {
      expression: `document.querySelectorAll(${JSON.stringify(selector)}).length`,
      contextId,
      returnByValue: true,
    })) as {result?: {value?: unknown}};
    const value = evaluated?.result?.value;
    return typeof value === 'number' && Number.isFinite(value) ? value : 0;
  } catch {
    return 0;
  }
}

interface RawDomNode {
  nodeType?: number;
  backendNodeId?: number;
  children?: RawDomNode[];
}

/**
 * 把 `document.querySelectorAll('*')` 的下标（VOM 采集的元素序号）映射到 CDP backendNodeId。
 *
 * 只读 DOM 结构：`DOM.getDocument` 的树顺序与 `querySelectorAll('*')` 的光 DOM 前序一致
 * （`children` 不含 shadow root，`querySelectorAll` 也不穿透 shadow DOM），因此一次协议调用
 * 即可完成全部映射，且在隔离 world 之外不触碰页面。
 */
export async function resolveBackendNodeIdsByIndex(
  client: CDPSession,
): Promise<Map<number, number>> {
  const result = new Map<number, number>();
  let root: RawDomNode | undefined;
  try {
    const doc = (await client.send('DOM.getDocument', {depth: -1})) as {
      root?: RawDomNode;
    };
    root = doc?.root;
  } catch {
    return result;
  }
  if (!root) return result;
  let index = 0;
  const walk = (node: RawDomNode | undefined): void => {
    if (!node) return;
    if (node.nodeType === 1) {
      const backendNodeId = node.backendNodeId;
      if (typeof backendNodeId === 'number') result.set(index, backendNodeId);
      index += 1;
    }
    for (const child of node.children ?? []) walk(child);
  };
  for (const child of root.children ?? []) walk(child);
  return result;
}

/**
 * 在当下文档中按 role + accessible name 查询 AX 候选节点，返回其 backendDOMNodeId 列表。
 */
export async function queryAxCandidates(
  client: CDPSession,
  role: string | undefined,
  name: string | undefined,
): Promise<AxCandidate[]> {
  const effectiveRole = role && role !== 'generic' ? role : undefined;
  const effectiveName = name && name.length > 0 ? name : undefined;
  if (!effectiveRole && !effectiveName) return [];
  let rootNodeId: number | undefined;
  try {
    const doc = (await client.send('DOM.getDocument', {depth: 0})) as {
      root?: {nodeId?: number};
    };
    rootNodeId = doc?.root?.nodeId;
  } catch {
    return [];
  }
  if (rootNodeId === undefined) return [];
  try {
    const result = (await client.send('Accessibility.queryAXTree', {
      nodeId: rootNodeId,
      ...(effectiveRole ? {role: effectiveRole} : {}),
      ...(effectiveName ? {accessibleName: effectiveName} : {}),
    })) as {
      nodes?: Array<{
        ignored?: boolean;
        backendDOMNodeId?: number;
        frameId?: string;
      }>;
    };
    const seen = new Map<number, AxCandidate>();
    for (const node of result?.nodes ?? []) {
      if (node.ignored) continue;
      if (typeof node.backendDOMNodeId === 'number') {
        seen.set(node.backendDOMNodeId, {
          backendNodeId: node.backendDOMNodeId,
          ...(node.frameId ? {frameId: node.frameId} : {}),
        });
      }
    }
    return [...seen.values()];
  } catch {
    return [];
  }
}

/**
 * 把 CDP frameId 映射为 Playwright Frame；主 frame 返回 null（调用方使用 page 级 locator）。
 */
export async function resolveFrameByCdpId(
  page: Page,
  client: CDPSession,
  frameId: string | undefined,
): Promise<Frame | null> {
  if (!frameId) return null;
  const tree = await readFrameTree(client);
  const index = tree.orderedFrameIds.indexOf(frameId);
  if (index <= 0) return null;
  const frames = typeof page.frames === 'function' ? page.frames() : [];
  return frames[index] ?? null;
}

export function uidNavigationStaleError(uid: string): ToolError {
  return createToolError(
    ErrorCodes.UID_STALE,
    `Element uid "${uid}" 已因导航失效：页面主 frame 已导航或文档已被替换。请重新运行 take_snapshot 获取新的 uid。`,
    {uid, reason: 'navigation', invalidatedBy: 'navigation'},
  );
}

export function uidDetachedError(
  uid: string,
  role?: string,
  name?: string,
): ToolError {
  const target = [role, name ? `"${name}"` : undefined]
    .filter(Boolean)
    .join(' ');
  return createToolError(
    ErrorCodes.UID_STALE,
    `Element uid "${uid}" 已失效：绑定的节点已从 DOM 移除（detached），且按 role+name 重新匹配未找到候选${target ? `（${target}）` : ''}。请重新运行 take_snapshot。`,
    {
      uid,
      reason: 'detached',
      ...(role ? {role} : {}),
      ...(name ? {name} : {}),
    },
  );
}

export function uidAmbiguousError(
  uid: string,
  candidatesCount: number,
  role?: string,
  name?: string,
): ToolError {
  const target = [role, name ? `"${name}"` : undefined]
    .filter(Boolean)
    .join(' ');
  return createToolError(
    ErrorCodes.UID_AMBIGUOUS,
    `Element uid "${uid}" 无法唯一定位：${target ? `role+name（${target}）` : '回退匹配'} 命中 ${candidatesCount} 个候选元素。请重新运行 take_snapshot 获取唯一 uid 后再操作。`,
    {uid, candidatesCount, ...(role ? {role} : {}), ...(name ? {name} : {})},
  );
}
