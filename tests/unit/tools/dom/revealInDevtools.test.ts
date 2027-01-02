/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */
import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {revealInDevtools} from '../../../../src/tools/dom.js';
import {GENERATED_DOMAIN_MANIFESTS} from '../../../../src/tools/generated-tools-index.js';
import {
  ToolManifest,
  listRegisteredTools,
} from '../../../../src/tools/ToolManifest.js';
import {
  fakeCdpDomClient,
  fakeDomNode,
  swappingLocator,
} from '../../helpers/fakeDomNode.js';

function capture() {
  const lines: string[] = [];
  let content: Record<string, unknown> | undefined;
  return {
    lines,
    get content() {
      return content;
    },
    response: {
      appendResponseLine: (v: string) => lines.push(v),
      setStructuredContent: (v: Record<string, unknown>) => {
        content = v;
      },
    },
  };
}

describe('devtools dissolution & reveal_in_devtools in dom', () => {
  it('dissolves the devtools domain completely', () => {
    const domainNames = GENERATED_DOMAIN_MANIFESTS.map(m => m.name);
    assert.ok(
      !domainNames.includes('devtools'),
      'devtools domain must not exist',
    );
  });

  it('reveal_in_devtools is registered under dom domain in full profile only', async () => {
    const workflowTools = listRegisteredTools(
      GENERATED_DOMAIN_MANIFESTS,
      'workflow',
    );
    const fullTools = listRegisteredTools(GENERATED_DOMAIN_MANIFESTS, 'full');

    const inWorkflow = workflowTools.find(
      t => t.handlerName === 'revealInDevtools',
    );
    assert.equal(
      inWorkflow,
      undefined,
      'revealInDevtools must not be in workflow profile',
    );

    const inFull = fullTools.find(t => t.handlerName === 'revealInDevtools');
    assert.ok(inFull, 'revealInDevtools must exist in full profile');
    assert.equal(inFull.domain, 'dom');

    const meta = await findManifestMeta(inFull);
    assert.equal(meta.name, 'reveal_in_devtools');
    assert.ok('selector' in meta.argSpecs);
    assert.ok('durationMs' in meta.argSpecs);
  });
});

describe('reveal_in_devtools', () => {
  it('highlights the resolved node via Overlay CDP calls', async () => {
    const calls: Array<{method: string; params?: unknown}> = [];
    const cdp = {
      send: async (method: string, params?: unknown) => {
        calls.push({method, params});
        switch (method) {
          case 'DOM.enable':
          case 'Overlay.enable':
            return {};
          case 'DOM.getDocument':
            return {root: {nodeId: 1}};
          case 'DOM.querySelector':
            return {nodeId: 9};
          case 'Overlay.highlightNode':
          case 'Overlay.hideHighlight':
            return {};
          default:
            throw new Error(`unexpected CDP method ${method}`);
        }
      },
      on: () => undefined,
      off: () => undefined,
      detach: async () => undefined,
    };
    let disposed = 0;
    const locator = (_selector: string) => ({
      first: () => ({
        elementHandle: async () => ({
          evaluate: async () => undefined,
          dispose: async () => {
            disposed += 1;
          },
        }),
      }),
    });
    const page = {
      context: () => ({newCDPSession: async () => cdp}),
      mainFrame: () => ({locator}),
      url: () => 'about:blank',
    };
    // Real Frame exposes locator() + page(); the mock page supplies the locator
    // bridge, so the selected-frame shape composes both.
    const frame = {locator, page: () => page};
    const out = capture();

    await revealInDevtools.handler(
      {
        page: {getSelectedFrameOrNull: () => frame, rawPage: page},
        params: {selector: '.btn', durationMs: 10},
      } as never,
      out.response as never,
      {} as never,
    );

    const methods = calls.map(c => c.method);
    assert.ok(methods.includes('Overlay.enable'));
    assert.ok(methods.includes('Overlay.highlightNode'));
    const highlight = calls.find(c => c.method === 'Overlay.highlightNode')!;
    assert.equal((highlight.params as {nodeId: number}).nodeId, 9);
    assert.ok(methods.includes('Overlay.hideHighlight'));
    assert.equal(out.content?.success, true);
    assert.equal(disposed, 1);
  });
});

describe('reveal_in_devtools probe cleanup', () => {
  it('removes a unique probe from the original node even if the locator re-resolves', async () => {
    const original = fakeDomNode('A');
    const replacement = fakeDomNode('B');
    const locator = swappingLocator(original, replacement);
    const {calls, client} = fakeCdpDomClient({nodeId: 9});
    const page = {context: () => ({newCDPSession: async () => client})};
    const frame = {locator: () => locator, page: () => page};
    const out = capture();

    await revealInDevtools.handler(
      {
        page: {getSelectedFrameOrNull: () => frame, rawPage: page},
        params: {selector: '.btn', durationMs: 200},
      } as never,
      out.response as never,
      {} as never,
    );

    const highlight = calls.find(c => c.method === 'Overlay.highlightNode');
    assert.equal(highlight?.params?.nodeId, 9);
    assert.deepEqual([...original.attrs.keys()], [], 'probe left on node A');
    assert.deepEqual([...replacement.attrs.keys()], [], 'node B touched');
    assert.equal(original.disposed, 1);
    const query = calls.find(c => c.method === 'DOM.querySelector');
    assert.match(
      String(query?.params?.selector),
      /-[0-9a-f]{8}-[0-9a-f-]{27}\]$/,
    );
  });

  it('uses a different probe attribute on every call', async () => {
    const selectors: string[] = [];
    for (let i = 0; i < 2; i++) {
      const node = fakeDomNode('A');
      const locator = swappingLocator(node, node);
      const {calls, client} = fakeCdpDomClient({nodeId: 9});
      const page = {context: () => ({newCDPSession: async () => client})};
      await revealInDevtools.handler(
        {
          page: {
            getSelectedFrameOrNull: () => ({
              locator: () => locator,
              page: () => page,
            }),
            rawPage: page,
          },
          params: {selector: '.btn', durationMs: 200},
        } as never,
        capture().response as never,
        {} as never,
      );
      selectors.push(
        String(
          calls.find(c => c.method === 'DOM.querySelector')?.params?.selector,
        ),
      );
    }
    assert.notEqual(selectors[0], selectors[1]);
  });
});

function findManifestMeta(entry: {modulePath: string; handlerName: string}) {
  return (
    ToolManifest.default()
      .list()
      .find(
        meta =>
          meta.modulePath === entry.modulePath &&
          meta.handlerName === entry.handlerName,
      ) ?? null
  );
}
