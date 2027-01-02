/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */
import type {CDPSession, ElementHandle} from 'patchright';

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
