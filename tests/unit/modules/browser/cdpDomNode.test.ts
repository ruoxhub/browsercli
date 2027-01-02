/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */
import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {withCdpDomNode} from '../../../../src/modules/browser/cdpDomNode.js';
import {
  fakeCdpDomClient,
  fakeDomNode,
  swappingLocator,
} from '../../helpers/fakeDomNode.js';

const UUID_PROBE =
  /^\[data-pcli-probe-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\]$/;

function pageFor(client: unknown) {
  return {context: () => ({newCDPSession: async () => client})} as never;
}

describe('withCdpDomNode', () => {
  it('bridges to a nodeId and cleans up on the original handle after an A→B swap', async () => {
    const a = fakeDomNode('A');
    const b = fakeDomNode('B');
    const locator = swappingLocator(a, b);
    const {calls, client} = fakeCdpDomClient({nodeId: 7});

    const result = await withCdpDomNode(
      pageFor(client),
      locator,
      async (_client, nodeId) => {
        // 探针期间 locator 已重新解析到 B
        assert.equal(locator.current(), b);
        assert.equal(a.attrs.size, 1);
        return nodeId;
      },
    );

    assert.equal(result, 7);
    assert.match(
      String(
        calls.find(c => c.method === 'DOM.querySelector')?.params?.selector,
      ),
      UUID_PROBE,
    );
    assert.equal(a.attrs.size, 0, 'probe removed from A');
    assert.equal(b.attrs.size, 0, 'B never touched');
    assert.equal(a.disposed, 1);
    assert.equal(b.disposed, 0);
  });

  it('enables only the requested domains, after DOM', async () => {
    const node = fakeDomNode('A');
    const {calls, client} = fakeCdpDomClient();
    await withCdpDomNode(
      pageFor(client),
      swappingLocator(node, node),
      async () => 1,
      {
        domains: ['CSS', 'Overlay'],
        probePrefix: 'data-pcli-css-probe',
      },
    );
    assert.deepEqual(
      calls.map(c => c.method),
      [
        'DOM.enable',
        'CSS.enable',
        'Overlay.enable',
        'DOM.getDocument',
        'DOM.querySelector',
      ],
    );
    assert.match(
      String(calls[4]!.params?.selector),
      /^\[data-pcli-css-probe-[0-9a-f-]{36}\]$/,
    );
  });

  it('uses a fresh attribute per call so concurrent probes cannot collide', async () => {
    const node = fakeDomNode('A');
    const selectors: string[] = [];
    await Promise.all(
      [0, 1].map(async () => {
        const {calls, client} = fakeCdpDomClient();
        await withCdpDomNode(
          pageFor(client),
          swappingLocator(node, node),
          async () => {
            selectors.push(
              String(
                calls.find(c => c.method === 'DOM.querySelector')?.params
                  ?.selector,
              ),
            );
          },
        );
      }),
    );
    assert.equal(new Set(selectors).size, 2);
    assert.equal(node.attrs.size, 0);
    assert.equal(node.disposed, 2);
  });

  it('cleans up and disposes when the reader throws', async () => {
    const a = fakeDomNode('A');
    const b = fakeDomNode('B');
    const {client} = fakeCdpDomClient();
    await assert.rejects(
      withCdpDomNode(pageFor(client), swappingLocator(a, b), async () => {
        throw new Error('CSS.getMatchedStylesForNode failed');
      }),
      /getMatchedStylesForNode failed/,
    );
    assert.equal(a.attrs.size, 0);
    assert.equal(b.attrs.size, 0);
    assert.equal(a.disposed, 1);
  });

  it('cleans up when CDP cannot resolve the probe (nodeId 0) and skips the reader', async () => {
    const a = fakeDomNode('A');
    const {client} = fakeCdpDomClient({nodeId: 0});
    let read = false;
    const result = await withCdpDomNode(
      pageFor(client),
      swappingLocator(a, a),
      async () => {
        read = true;
      },
    );
    assert.equal(result, undefined);
    assert.equal(read, false);
    assert.equal(a.attrs.size, 0);
    assert.equal(a.disposed, 1);
  });

  it('returns undefined without CDP traffic when the locator yields no handle', async () => {
    const a = fakeDomNode('A');
    const {calls, client} = fakeCdpDomClient();
    const result = await withCdpDomNode(
      pageFor(client),
      swappingLocator(a, a, {noHandle: true}),
      async () => 1,
    );
    assert.equal(result, undefined);
    assert.deepEqual(calls, []);
  });
});
