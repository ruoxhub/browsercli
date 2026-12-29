/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert';
import {EventEmitter} from 'node:events';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {describe, it, type TestContext} from 'node:test';

import type {Page, Request} from 'patchright';

import {NetworkModule} from '../../../src/modules/network/NetworkModule.js';
import {NetworkRequestCollector} from '../../../src/worker/collectors.js';
import {
  createFakeBrowserPage,
  createFakeNetworkPageServices,
} from '../helpers/fakeBrowserFixtures.js';

describe('NetworkRequestCollector', () => {
  const url = 'http://localhost/form';
  const emitRequest = (page: EventEmitter) =>
    page.emit('request', {
      method: () => 'POST',
      url: () => url,
      resourceType: () => 'fetch',
      headers: () => ({}),
      postData: () => null,
      postDataBuffer: () => null,
      response: async () => null,
    });
  const emitMetadata = (cdp: EventEmitter, hasPostData: boolean) =>
    cdp.emit('Network.requestWillBeSent', {
      request: {url, method: 'POST', hasPostData},
      initiator: {type: 'script'},
    });

  function createCdp(enable?: Promise<void>) {
    return Object.assign(new EventEmitter(), {
      send: async (method: string) => {
        if (method === 'Network.enable') await enable;
      },
      detach: async () => undefined,
    });
  }

  async function startCollection(enable?: Promise<void>) {
    const collector = new NetworkRequestCollector();
    let cdp = createCdp(enable);
    const page = createFakeBrowserPage({
      context: () => ({newCDPSession: async () => cdp}),
    });
    collector.attachToPage(page);
    await new Promise(resolve => setImmediate(resolve));
    const reconnect = async () => {
      collector.dispose();
      cdp = createCdp();
      collector.attachToPage(page);
      await new Promise(resolve => setImmediate(resolve));
      return cdp;
    };
    return {page, cdp, collector, reconnect};
  }

  async function assertExportPreserved(
    t: TestContext,
    page: Page,
    collector: NetworkRequestCollector,
    reqid: number,
  ) {
    const dir = await mkdtemp(path.join(tmpdir(), 'request-body-'));
    t.after(() => rm(dir, {recursive: true, force: true}));
    const target = path.join(dir, 'existing.bin');
    await writeFile(target, 'keep');
    const network = new NetworkModule(
      createFakeNetworkPageServices({
        getNetworkRequestById: (id: number) =>
          collector.getById(page, id)?.request,
        hasEmptyRequestBody: (id: number) =>
          collector.getById(page, id)?.emptyBody,
      }),
    );
    const result = await network.getRequest({
      reqid,
      requestFilePath: target,
    });
    assert.equal(await readFile(target, 'utf8'), 'keep');
    assert.equal(result.success, false);
    assert.match(result.message, /请求体/);
  }

  it('preserves an unknown POST during startup when a later POST is empty', async t => {
    let ready: () => void;
    const enabled = new Promise<void>(resolve => {
      ready = resolve;
    });
    const {page, cdp, collector} = await startCollection(enabled);
    t.after(() => collector.dispose());
    emitRequest(page);
    ready();
    await new Promise(resolve => setImmediate(resolve));
    emitMetadata(cdp, false);
    emitRequest(page);
    await assertExportPreserved(t, page, collector, 1);
    assert.equal(collector.getById(page, 2)?.emptyBody, true);
  });

  it('does not use late empty-body metadata for a later POST to the same URL', async t => {
    const {page, cdp, collector} = await startCollection();
    t.after(() => collector.dispose());
    emitRequest(page);
    cdp.emit('Network.requestWillBeSent', {
      request: {url, method: 'POST', postDataEntries: [{bytes: ''}]},
      initiator: {type: 'script'},
    });
    emitRequest(page);
    emitMetadata(cdp, true);
    assert.equal(collector.getById(page, 1)?.emptyBody, true);
    assert.equal(collector.getById(page, 1)?.initiator?.type, 'script');
    await assertExportPreserved(t, page, collector, 2);
  });

  for (const {events, expected} of [
    {events: ['page', 'empty'], expected: [true]},
    {events: ['empty', 'page'], expected: [true]},
    {
      events: ['page', 'page', 'empty', 'body'],
      expected: [undefined, undefined],
    },
    {events: ['empty', 'body', 'page', 'page'], expected: [false, false]},
    {events: ['body', 'empty', 'page', 'page'], expected: [false, false]},
    {events: ['page', 'empty', 'body', 'page'], expected: [true, false]},
  ] as const) {
    it('matches same-URL POST bodies for ' + events.join(' → '), async t => {
      const {page, cdp, collector} = await startCollection();
      t.after(() => collector.dispose());
      for (const event of events) {
        if (event === 'page') emitRequest(page);
        else emitMetadata(cdp, event === 'body');
      }
      assert.deepStrictEqual(
        collector.getData(page).map(entry => entry.emptyBody),
        expected,
      );
    });
  }

  it('ignores late metadata for a pending POST across disposal and reconnection', async t => {
    const {page, cdp, collector, reconnect} = await startCollection();
    t.after(() => collector.dispose());
    emitRequest(page);
    const original = collector.getById(page, 1)!;
    const current = await reconnect();
    emitRequest(page);
    emitMetadata(cdp, false);
    assert.equal(original.emptyBody, undefined);
    assert.equal(collector.getById(page, 1)?.emptyBody, undefined);
    emitMetadata(current, true);
    assert.equal(collector.getById(page, 1)?.emptyBody, false);
    emitRequest(page);
    const pending = collector.getById(page, 2)!;
    collector.dispose();
    emitRequest(page);
    emitMetadata(current, false);
    assert.equal(pending.emptyBody, undefined);
    assert.deepStrictEqual(collector.getData(page), []);
  });

  it('prunes async parent stacks from cdp initiator events', async () => {
    const collector = new NetworkRequestCollector();
    const handlers = new Map<string, (...args: unknown[]) => void>();
    const cdpListeners = new Map<string, (...args: unknown[]) => void>();

    const mockPage = {
      on: (event: string, handler: (...args: unknown[]) => void) => {
        handlers.set(event, handler);
      },
      once: () => undefined,
      off: () => undefined,
      mainFrame: () => ({}),
      context: () => ({
        newCDPSession: async () => ({
          on: (event: string, listener: (...args: unknown[]) => void) => {
            cdpListeners.set(event, listener);
          },
          off: () => undefined,
          send: async () => undefined,
          detach: async () => undefined,
        }),
      }),
    } as unknown as Page;

    collector.attachToPage(mockPage);
    // 等待 CDP 会话初始化
    await new Promise(resolve => setTimeout(resolve, 50));

    const initiatorData = {
      type: 'script' as const,
      stack: {
        callFrames: [
          {
            functionName: 'fetchData',
            scriptId: '42',
            url: 'https://example.com/app.js',
            lineNumber: 10,
            columnNumber: 5,
          },
        ],
        parent: {
          callFrames: [
            {
              functionName: 'setTimeout',
              scriptId: '1',
              url: 'https://example.com/vendor.js',
              lineNumber: 99,
              columnNumber: 1,
            },
          ],
        },
      },
    };

    // 触发 CDP requestWillBeSent
    cdpListeners.get('Network.requestWillBeSent')?.({
      request: {
        method: 'GET',
        url: 'https://example.com/api/v1',
      },
      initiator: initiatorData,
    });

    // 触发 Page request
    const mockRequest = {
      method: () => 'GET',
      url: () => 'https://example.com/api/v1',
      frame: () => ({}),
      resourceType: () => 'fetch',
    } as unknown as Request;

    handlers.get('request')?.(mockRequest);

    const tracked = collector.getData(mockPage, false);
    assert.strictEqual(tracked.length, 1);
    const attachedInitiator = tracked[0]!.initiator;
    assert.deepStrictEqual(attachedInitiator, {
      type: 'script',
      stack: {
        callFrames: [
          {
            functionName: 'fetchData',
            scriptId: '42',
            url: 'https://example.com/app.js',
            lineNumber: 10,
            columnNumber: 5,
          },
        ],
      },
    });
    // 确认 parent 确实已被裁剪
    assert.strictEqual(attachedInitiator?.stack?.parent, undefined);

    collector.detachFromPage(mockPage);
  });

  it('starts an empty bucket after a navigation without requests', async () => {
    const collector = new NetworkRequestCollector();
    const handlers = new Map<string, (...args: unknown[]) => void>();
    const mainFrame = {};

    const mockPage = {
      on: (event: string, handler: (...args: unknown[]) => void) => {
        handlers.set(event, handler);
      },
      once: () => undefined,
      off: () => undefined,
      mainFrame: () => mainFrame,
      context: () => ({
        newCDPSession: async () => ({
          on: () => undefined,
          off: () => undefined,
          send: async (method: string) => {
            if (method === 'Page.enable')
              throw new Error('Page domain unavailable');
            return {frameTree: {frame: {id: 'main-1'}}};
          },
          detach: async () => undefined,
        }),
      }),
    } as unknown as Page;

    collector.attachToPage(mockPage);
    await new Promise(resolve => setTimeout(resolve, 50));

    const navDocRequest = {
      method: () => 'GET',
      url: () => 'https://example.com/page1',
      frame: () => mainFrame,
      resourceType: () => 'document',
    } as unknown as Request;

    const subRequest = {
      method: () => 'GET',
      url: () => 'https://example.com/style.css',
      frame: () => mainFrame,
      resourceType: () => 'stylesheet',
    } as unknown as Request;

    // 第一轮导航及其请求
    handlers.get('request')?.(navDocRequest);
    handlers.get('request')?.(subRequest);

    // 第一次 framenavigated 触发切片（将上面的请求作为第一轮导航）
    handlers.get('framenavigated')?.(mainFrame);
    await new Promise(resolve => setImmediate(resolve));

    assert.strictEqual(collector.getData(mockPage, false).length, 2);

    // 第二轮导航：页面进入 about:blank 或从 bfcache 恢复，未产生任何新 document 请求
    handlers.get('framenavigated')?.(mainFrame);
    await new Promise(resolve => setImmediate(resolve));

    // 验证当前导航桶为空，没有误吞第一轮导航的请求
    assert.strictEqual(collector.getData(mockPage, false).length, 0);

    // 验证历史保留请求完整包含上一轮导航的 2 个请求
    assert.strictEqual(collector.getData(mockPage, true).length, 2);

    collector.detachFromPage(mockPage);
  });
});
