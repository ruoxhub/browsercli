/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import type {Browser, BrowserContext} from 'patchright';

import {SessionConfig} from '../../../src/config/SessionConfig.js';
import {
  createConnectedSession,
  createFakeBrowserPage,
} from '../helpers/fakeBrowserFixtures.js';

describe('SessionContext dispose page ownership', () => {
  it('closes pages created by this session and leaves pre-existing pages open', async () => {
    const existing = createFakeBrowserPage();
    const created = createFakeBrowserPage();

    const {session, context} = await createConnectedSession({
      pages: () => [existing],
      newPage: async () => created,
    });
    existing.context = () => context;
    created.context = () => context;

    await session.newPage();
    assert.equal(created.isClosed(), false);

    await session.dispose();

    assert.equal(created.isClosed(), true);
    assert.equal(existing.isClosed(), false);
  });

  it('attaches collectors to isolatedContext pages unconditionally and honors maxNavigationSaved', async () => {
    const isoPage = createFakeBrowserPage({url: 'https://iso.test'});
    const cdpSession = {
      on: () => undefined,
      off: () => undefined,
      send: async (method: string) => {
        if (method === 'Page.enable')
          throw new Error('Page domain unavailable');
        return {frameTree: {frame: {id: 'main'}}};
      },
      detach: async () => undefined,
    };
    const isoContext = {
      pages: () => [isoPage],
      newPage: async () => isoPage,
      newCDPSession: async () => cdpSession,
      on: () => undefined,
      off: () => undefined,
      close: async () => undefined,
    } as unknown as BrowserContext;
    isoPage.context = () => isoContext;

    const defaultContext = {
      pages: () => [],
      newPage: async () => createFakeBrowserPage(),
      newCDPSession: async () => cdpSession,
      on: () => undefined,
      off: () => undefined,
    } as unknown as BrowserContext;
    const browser = {
      isConnected: () => true,
      contexts: () => [defaultContext],
      newContext: async () => isoContext,
      once: () => undefined,
    } as unknown as Browser;

    const sessionConfig = SessionConfig.create({
      cliArgs: {maxNavigationSaved: 2},
    });
    const {session} = await createConnectedSession({
      browser,
      context: defaultContext,
      sessionOptions: {sessionConfig},
    });

    const created = await session.newPage({isolatedContext: 'iso'});
    const bp = session.getOrCreateBrowserPage(created);

    // 采集器已挂载：按 ID 查询应报“未找到”，而非“未初始化”
    assert.throws(
      () => bp.getWebSocketConnectionById(1),
      /WebSocket ID 1 未找到/,
    );
    assert.throws(() => bp.getConsoleMessageById(1), /Console ID 1 未找到/);

    // 验证 maxNavigationSaved=2 生效：3 次导航后最旧的桶（req1）被淘汰
    const emitReq = (url: string) =>
      isoPage.emit('request', {
        method: () => 'GET',
        url: () => url,
        frame: () => isoPage.mainFrame(),
        resourceType: () => 'document',
      });
    const flush = () => new Promise<void>(r => setImmediate(r));

    emitReq('https://iso.test/1');
    isoPage.emit('framenavigated', isoPage.mainFrame());
    await flush();
    emitReq('https://iso.test/2');
    isoPage.emit('framenavigated', isoPage.mainFrame());
    await flush();
    emitReq('https://iso.test/3');
    isoPage.emit('framenavigated', isoPage.mainFrame());
    await flush();

    const preservedUrls = bp
      .getNetworkRequests(true)
      .map(req => (req as unknown as {url(): string}).url());
    assert.deepEqual(preservedUrls, [
      'https://iso.test/2',
      'https://iso.test/3',
    ]);

    await session.dispose();
  });
});
