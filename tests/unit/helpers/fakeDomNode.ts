/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * CDP 节点探针假件：Locator 每次求值都重新解析到「当前」节点（与真实 Locator 一致），
 * ElementHandle 则固定绑定取句柄时的节点。`swapAfterMark` 模拟探针期间 DOM 重渲染
 * 把 A 替换为 B。
 */

export interface FakeDomNode {
  name: string;
  attrs: Map<string, string>;
  disposed: number;
}

export function fakeDomNode(name: string): FakeDomNode {
  return {name, attrs: new Map(), disposed: 0};
}

function asElement(node: FakeDomNode) {
  return {
    isConnected: true,
    setAttribute: (attr: string, value: string) => node.attrs.set(attr, value),
    removeAttribute: (attr: string) => node.attrs.delete(attr),
  };
}

type PageFn = (node: unknown, arg?: unknown) => unknown;

export function swappingLocator(
  first: FakeDomNode,
  next: FakeDomNode,
  options: {noHandle?: boolean} = {},
) {
  let current = first;
  const swapIfMarked = () => {
    if (current === first && first.attrs.size > 0) current = next;
  };
  const handleFor = (node: FakeDomNode) => ({
    evaluate: async (fn: PageFn, arg?: unknown) => {
      const result = fn(asElement(node), arg);
      swapIfMarked();
      return result;
    },
    dispose: async () => {
      node.disposed += 1;
    },
  });
  const resolved = {
    evaluate: async (fn: PageFn, arg?: unknown) => {
      const result = fn(asElement(current), arg);
      swapIfMarked();
      return result;
    },
    elementHandle: async () => (options.noHandle ? null : handleFor(current)),
  };
  return {
    ...resolved,
    first: () => resolved,
    current: () => current,
  };
}

/** 记录调用的 CDP 会话替身；`nodeId` 为 0 表示探针属性未命中。 */
export function fakeCdpDomClient(
  options: {nodeId?: number; extra?: Record<string, unknown>} = {},
) {
  const calls: Array<{method: string; params?: Record<string, unknown>}> = [];
  return {
    calls,
    client: {
      send: async (method: string, params?: Record<string, unknown>) => {
        calls.push({method, params});
        if (method === 'DOM.getDocument') return {root: {nodeId: 1}};
        if (method === 'DOM.querySelector')
          return {nodeId: options.nodeId ?? 42};
        return options.extra?.[method] ?? {};
      },
      on: () => undefined,
      off: () => undefined,
      detach: async () => undefined,
    },
  };
}
