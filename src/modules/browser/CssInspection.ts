/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */
import {randomUUID} from 'node:crypto';

import type {CDPSession, ElementHandle, Locator, Page} from 'patchright';

import {withCdpSession} from './cdpUtils.js';

/** Keep the cascade, computed values and cleanup on the same DOM node. */
export async function withCssNode<T>(
  page: Page,
  locator: Locator,
  read: (
    client: CDPSession,
    nodeId: number,
    element: ElementHandle<Element>,
  ) => Promise<T>,
): Promise<T | undefined> {
  const probe = 'data-pcli-css-probe-' + randomUUID();
  const element = await locator.first().elementHandle();
  try {
    await element.evaluate((node, attr) => node.setAttribute(attr, ''), probe);
    return await withCdpSession(page, async client => {
      await client.send('DOM.enable');
      await client.send('CSS.enable');
      const {root} = await client.send('DOM.getDocument', {depth: 0});
      const {nodeId} = await client.send('DOM.querySelector', {
        nodeId: root.nodeId,
        selector: '[' + probe + ']',
      });
      if (nodeId) return read(client, nodeId, element);
    });
  } finally {
    await element
      .evaluate((node, attr) => node.removeAttribute(attr), probe)
      .catch(() => undefined);
    await element.dispose().catch(() => undefined);
  }
}

export async function readCssValues(
  client: CDPSession,
  nodeId: number,
  element: ElementHandle<Element>,
  names: string[],
  values: string[],
) {
  // CSS.resolveValues is experimental and absent from older browsers.
  const resolved = values.length
    ? await client
        .send('CSS.resolveValues', {nodeId, values})
        .catch(() => undefined)
    : undefined;
  const computedStyles = await element.evaluate((node, properties) => {
    if (!node.isConnected)
      throw new Error('Element is not attached to the DOM');
    const style = getComputedStyle(node);
    return Object.fromEntries(
      properties.map(name => [name, style.getPropertyValue(name)]),
    );
  }, names);
  return {resolved: resolved?.results, computedStyles};
}
