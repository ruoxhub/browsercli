/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * 共享 CDP DOM 节点桥：把 Locator 解析出的元素映射为 CDP nodeId。
 *
 * 每次调用写入唯一的 `${probePrefix}-${randomUUID()}` 属性，再以 DOM.querySelector
 * 取 nodeId；清理只作用于最初取到的 ElementHandle（绝不重新查询 locator），
 * 因此并发调用不会互相覆盖，DOM 重渲染时也不会误删新节点上的属性。
 *
 * 限制：DOM.getDocument 取的是页面顶层文档，子 frame 内的元素无法桥接。
 */

import {randomUUID} from 'node:crypto';

import type {CDPSession, ElementHandle, Locator, Page} from 'patchright';

import {withCdpSession} from './cdpUtils.js';

export type CdpDomNodeDomain = 'CSS' | 'Overlay';

/** 节点桥所需的最小 Locator 形状（Playwright Locator 天然满足）。 */
export interface CdpDomNodeLocator {
  first?(): {elementHandle(options?: {timeout?: number}): Promise<unknown>};
  elementHandle?(options?: {timeout?: number}): Promise<unknown>;
}

const DEFAULT_PROBE_PREFIX = 'data-pcli-probe';

export async function withCdpDomNode<T>(
  page: Page,
  locator: Locator | CdpDomNodeLocator,
  read: (
    client: CDPSession,
    nodeId: number,
    element: ElementHandle<Element>,
  ) => Promise<T>,
  options: {
    domains?: readonly CdpDomNodeDomain[];
    probePrefix?: string;
    timeoutMs?: number;
  } = {},
): Promise<T | undefined> {
  const source = locator as CdpDomNodeLocator;
  const target = typeof source.first === 'function' ? source.first() : source;
  if (typeof target.elementHandle !== 'function') return undefined;
  const element = (await target.elementHandle(
    options.timeoutMs !== undefined ? {timeout: options.timeoutMs} : undefined,
  )) as ElementHandle<Element> | null;
  if (!element) return undefined;

  const probe = `${options.probePrefix ?? DEFAULT_PROBE_PREFIX}-${randomUUID()}`;
  try {
    await element.evaluate((node, attr) => node.setAttribute(attr, ''), probe);
    return await withCdpSession(page, async client => {
      await client.send('DOM.enable');
      for (const domain of options.domains ?? []) {
        await client.send(`${domain}.enable`);
      }
      const {root} = await client.send('DOM.getDocument', {depth: 0});
      const {nodeId} = await client.send('DOM.querySelector', {
        nodeId: root.nodeId,
        selector: `[${probe}]`,
      });
      return nodeId ? await read(client, nodeId, element) : undefined;
    });
  } finally {
    await element
      .evaluate((node, attr) => node.removeAttribute(attr), probe)
      .catch(() => undefined);
    await element.dispose().catch(() => undefined);
  }
}
