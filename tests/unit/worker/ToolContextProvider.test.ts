/**
 * @license
 * Copyright 2026 JSReverser-MCP
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert';
import {describe, it} from 'node:test';

import {SessionContext} from '../../../src/worker/SessionContext.js';

function createFakePage(name: string) {
  const frame = {name: `${name}-frame`};
  return {
    isClosed: () => false,
    mainFrame: () => frame,
    frames: () => [frame],
    url: () => `https://example.test/${name}`,
    on: () => undefined,
    once: () => undefined,
    setDefaultTimeout: () => undefined,
    setDefaultNavigationTimeout: () => undefined,
    context: () => ({
      newCDPSession: async () => ({
        on: () => undefined,
        off: () => undefined,
        send: async () => undefined,
        detach: async () => undefined,
      }),
    }),
  };
}

describe('SessionContext browser-level tool context', () => {
  it('keeps only browser-level methods on the tool context', () => {
    const runtime = new SessionContext();
    const page = createFakePage('selected');
    runtime.selectPage(page as never);

    const context = runtime.toToolContext();

    assert.equal(context.getSelectedPage(), page);
    assert.equal('getDebuggerContext' in context, false);
    assert.equal('getExistingDebuggerContext' in context, false);
    assert.equal('getSelectedFrame' in context, false);
    assert.equal('selectFrameByIdx' in context, false);
    assert.equal('syncPageContext' in context, false);
    assert.equal('getNetworkRequests' in context, false);
    assert.equal('mockNetwork' in context, false);
  });

  it('updates the selected page and its browser page wrapper on selectPage', () => {
    const runtime = new SessionContext();
    const page = createFakePage('selected');

    runtime.selectPage(page as never);

    assert.equal(runtime.getSelectedPage(), page);
    const toolPage = runtime.toToolContext().getSelectedPage();
    assert.equal(toolPage, page);
  });

  it('keeps context meta pageId stable while tabIndex follows reordering', () => {
    const runtime = new SessionContext();
    const first = createFakePage('first');
    const selected = createFakePage('selected');

    runtime.setPages([first as never, selected as never]);
    runtime.setSelectedPage(selected as never);

    const before = runtime.getContextMeta();
    assert.ok(before.pageId);
    runtime.setPages([selected as never, first as never]);
    const after = runtime.getContextMeta();

    assert.equal(after.pageId, before.pageId);
    assert.equal(after.tabIndex, 0);
  });
});
