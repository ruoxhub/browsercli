/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {SessionContext} from '../../../src/worker/SessionContext.js';
import {createFakeBrowserPage} from '../helpers/fakeBrowserFixtures.js';

describe('SessionContext dispose page ownership', () => {
  it('closes pages created by this session and leaves pre-existing pages open', async () => {
    const session = new SessionContext();
    const existing = createFakeBrowserPage();
    const created = createFakeBrowserPage();

    const fakeBrowser = {isConnected: () => true, once: () => undefined};
    const fakeContext = {
      pages: () => [existing],
      newPage: async () => created,
      on: () => undefined,
      off: () => undefined,
      newCDPSession: async () => ({
        on: () => undefined,
        off: () => undefined,
        send: async () => ({}),
        detach: async () => undefined,
      }),
    };
    existing.context = () => fakeContext;
    created.context = () => fakeContext;
    session.setBrowser(fakeBrowser as never);
    session.setContext(fakeContext as never);

    await session.newPage();
    assert.equal(created.isClosed(), false);

    await session.dispose();

    assert.equal(created.isClosed(), true);
    assert.equal(existing.isClosed(), false);
  });
});
