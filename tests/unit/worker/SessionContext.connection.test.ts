/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import type {Browser, BrowserContext, Page} from 'patchright';

import {SessionConfig} from '../../../src/config/SessionConfig.js';
import {ToolCategory} from '../../../src/tools/categories.js';
import {
  defineStatelessTool,
  type AnyToolDefinition,
} from '../../../src/tools/ToolDefinition.js';
import type {ToolMeta} from '../../../src/tools/ToolManifest.js';
import type {BrowserManagerConfig} from '../../../src/types/browser.js';
import {
  getBrowserConnectionMode,
  isSameBrowserTarget,
  SessionContext,
  type BrowserConnectionAdapter,
} from '../../../src/worker/SessionContext.js';
import {ToolExecutor} from '../../../src/worker/ToolExecutor.js';
import {createGracefulShutdown} from '../../../src/worker/WorkerLifecycle.js';
import {createFakeBrowserPage} from '../helpers/fakeBrowserFixtures.js';

interface RecordedAdapter {
  id: number;
  config: BrowserManagerConfig;
  adapter: BrowserConnectionAdapter;
  ensureCalls: number;
  closeCalls: number;
  setConnected: (next: boolean) => void;
}

function makeFakeContext(pages: Page[] = []): BrowserContext {
  const ctx = {
    pages: () => pages,
    on: () => undefined,
    off: () => undefined,
    newCDPSession: async () => ({
      on: () => undefined,
      off: () => undefined,
      send: async () => ({}),
      detach: async () => undefined,
    }),
  } as unknown as BrowserContext;
  for (const page of pages) {
    (page as unknown as {context?: () => BrowserContext}).context = () => ctx;
  }
  return ctx;
}

function makeFakeBrowser(
  context: BrowserContext | null,
  isConnectedFn: () => boolean,
): Browser {
  return {
    isConnected: isConnectedFn,
    contexts: () => (context ? [context] : []),
    once: () => undefined,
    version: () => 'test-browser',
  } as unknown as Browser;
}

function createAdapterHarness(
  behavior: {
    pages?: () => Page[];
    noContext?: boolean;
    onEnsure?: (
      record: RecordedAdapter,
      attemptIndex: number,
    ) => Promise<void> | void;
    onClose?: (record: RecordedAdapter) => Promise<void> | void;
  } = {},
) {
  const created: RecordedAdapter[] = [];
  let totalEnsureAttempts = 0;

  const factory = (config: BrowserManagerConfig): BrowserConnectionAdapter => {
    let connected = false;
    let currentPage: Page | null = null;
    const context = behavior.noContext
      ? null
      : makeFakeContext(behavior.pages ? behavior.pages() : []);
    const browser = makeFakeBrowser(context, () => connected);

    const record: RecordedAdapter = {
      id: created.length + 1,
      config,
      ensureCalls: 0,
      closeCalls: 0,
      setConnected: next => {
        connected = next;
      },
      adapter: {
        ensureBrowser: async () => {
          record.ensureCalls += 1;
          totalEnsureAttempts += 1;
          await behavior.onEnsure?.(record, totalEnsureAttempts);
          connected = true;
          return browser;
        },
        getBrowser: () => (connected ? browser : null),
        getContext: () => (connected ? context : null),
        getConfig: () => config,
        getCurrentPage: () => currentPage,
        setCurrentPage: page => {
          currentPage = page;
        },
        isConnected: () => connected,
        close: async () => {
          record.closeCalls += 1;
          await behavior.onClose?.(record);
          connected = false;
        },
      },
    };
    created.push(record);
    return record.adapter;
  };

  return {created, factory};
}

describe('SessionContext browser connection lifecycle', () => {
  it('classifies configured connection targets', () => {
    assert.equal(
      getBrowserConnectionMode({browserURL: 'http://127.0.0.1:9222'}),
      'attach',
    );
    assert.equal(
      getBrowserConnectionMode({wsEndpoint: 'ws://127.0.0.1/devtools'}),
      'ws-endpoint',
    );
    assert.equal(
      getBrowserConnectionMode({remoteDebuggingUrl: 'wss://host/devtools'}),
      'ws-endpoint',
    );
    assert.equal(getBrowserConnectionMode({channel: 'stable'}), 'launch');
  });

  it('compares browser target configurations accurately', () => {
    for (const target of [
      {browserURL: 'http://localhost:9222'},
      {wsEndpoint: 'ws://localhost:9222'},
    ]) {
      assert.equal(
        isSameBrowserTarget(target, {...target, isolated: true}),
        false,
      );
    }
    assert.equal(
      isSameBrowserTarget(
        {browserURL: 'http://127.0.0.1:9222'},
        {browserURL: 'http://127.0.0.1:9222'},
      ),
      true,
    );
    assert.equal(
      isSameBrowserTarget(
        {browserURL: 'http://127.0.0.1:9222'},
        {browserURL: 'http://127.0.0.1:9223'},
      ),
      false,
    );
    assert.equal(
      isSameBrowserTarget(
        {browserURL: 'http://127.0.0.1:9222'},
        {wsEndpoint: 'ws://127.0.0.1/devtools'},
      ),
      false,
    );
    assert.equal(
      isSameBrowserTarget(
        {channel: 'stable', headless: true},
        {channel: 'stable', headless: true},
      ),
      true,
    );
    assert.equal(
      isSameBrowserTarget(
        {channel: 'stable', headless: true},
        {channel: 'canary', headless: true},
      ),
      false,
    );
  });

  it('connects, reports live pages and active mode, and disconnects cleanly', async () => {
    const p1 = createFakeBrowserPage({url: 'https://a.test'}) as Page;
    const p2 = createFakeBrowserPage({url: 'https://b.test'}) as Page;
    const harness = createAdapterHarness({pages: () => [p1, p2]});
    const session = new SessionContext({
      browserAdapterFactory: harness.factory,
    });

    assert.deepEqual(session.getBrowserConnectionStatus(), {
      connected: false,
      mode: 'disconnected',
      pages: 0,
    });

    const result = await session.connectBrowser({
      wsEndpoint: 'ws://127.0.0.1:9222/devtools',
    });
    assert.deepEqual(result, {connected: true, mode: 'ws-endpoint'});
    assert.equal(session.isBrowserConnected(), true);
    assert.deepEqual(
      session.getBrowserConnectionStatus({browserURL: 'http://127.0.0.1:9222'}),
      {connected: true, mode: 'ws-endpoint', pages: 2},
    );

    await session.disconnectBrowser();
    assert.equal(harness.created[0]!.closeCalls, 1);
    assert.equal(session.isBrowserConnected(), false);
    assert.equal(session.getBrowser(), null);
    assert.equal(session.getContext(), null);
    assert.deepEqual(session.getBrowserConnectionStatus(), {
      connected: false,
      mode: 'disconnected',
      pages: 0,
    });
  });

  it('clears the previous connection before a failing reconnect attempt', async () => {
    let failNext = false;
    const harness = createAdapterHarness({
      onEnsure: async () => {
        if (failNext) throw new Error('reconnect failed');
      },
    });
    const session = new SessionContext({
      browserAdapterFactory: harness.factory,
      sleep: async () => undefined,
    });

    await session.connectBrowser({browserURL: 'http://127.0.0.1:9222'});
    assert.equal(session.isBrowserConnected(), true);

    failNext = true;
    await assert.rejects(
      session.connectBrowser({browserURL: 'http://127.0.0.1:9223'}),
      /reconnect failed/,
    );
    assert.equal(harness.created[0]!.closeCalls, 1);
    assert.equal(harness.created[1]!.closeCalls, 1);
    assert.equal(session.isBrowserConnected(), false);
    assert.equal(session.getBrowser(), null);
    assert.equal(session.getContext(), null);
  });

  it('clears context explicitly when the connected browser exposes no context', async () => {
    const harness = createAdapterHarness({noContext: true});
    const session = new SessionContext({
      browserAdapterFactory: harness.factory,
    });

    await session.connectBrowser({channel: 'stable'});
    assert.equal(session.isBrowserConnected(), true);
    assert.equal(session.getContext(), null);
    assert.deepEqual(session.getBrowserConnectionStatus(), {
      connected: true,
      mode: 'launch',
      pages: 0,
    });
  });

  it('retries local launch with exponential backoff via injected sleep seam', async () => {
    const delays: number[] = [];
    const harness = createAdapterHarness({
      onEnsure: async (_record, attempt) => {
        if (attempt < 3) throw new Error(`transient-${attempt}`);
      },
    });
    const session = new SessionContext({
      browserAdapterFactory: harness.factory,
      sleep: async ms => {
        delays.push(ms);
      },
    });

    const result = await session.connectBrowser(
      {channel: 'stable'},
      {maxRetries: 3, initialDelayMs: 200},
    );
    assert.deepEqual(result, {connected: true, mode: 'launch'});
    assert.deepEqual(delays, [200, 400]);
    assert.equal(harness.created.length, 3);
  });

  it('throws the last error after exhausting retries and does not retry remote by default', async () => {
    const harness = createAdapterHarness({
      onEnsure: async (_record, attempt) => {
        throw new Error(`connect-failed-${attempt}`);
      },
    });
    const session = new SessionContext({
      browserAdapterFactory: harness.factory,
      sleep: async () => undefined,
    });

    await assert.rejects(
      session.connectBrowser(
        {channel: 'stable'},
        {maxRetries: 2, initialDelayMs: 1},
      ),
      /connect-failed-2/,
    );
    assert.equal(harness.created.length, 2);

    await assert.rejects(
      session.connectBrowser({browserURL: 'http://127.0.0.1:9222'}),
      /connect-failed-3/,
    );
    assert.equal(harness.created.length, 3);
  });

  it('applies viewport patches while sharing a pending or connected remote target', async () => {
    const page = createFakeBrowserPage();
    let release!: () => void;
    const connecting = new Promise<void>(resolve => {
      release = resolve;
    });
    const harness = createAdapterHarness({
      pages: () => [page],
      onEnsure: () => connecting,
    });
    const session = new SessionContext({
      browserAdapterFactory: harness.factory,
    });
    const remote = {browserURL: 'http://127.0.0.1:9222'};
    const automatic = session.connectBrowser(remote);
    const viewport = {width: 1103, height: 719};
    const patched = session.connectBrowser({...remote, viewport});
    release();
    await Promise.all([automatic, patched]);
    assert.deepEqual(page.viewportSize(), viewport);

    const resized = {width: 1440, height: 900};
    await session.connectBrowser({...remote, viewport: resized});
    assert.deepEqual(page.viewportSize(), resized);
    await session.connectBrowser({...remote, viewport});
    assert.deepEqual(page.viewportSize(), viewport);
    assert.equal(harness.created.length, 1);
  });

  it('deduplicates concurrent connectBrowser calls for the same target and exposes isConnectingTarget', async () => {
    let releaseConnect!: () => void;
    const gate = new Promise<void>(resolve => {
      releaseConnect = resolve;
    });
    const harness = createAdapterHarness({
      onEnsure: async () => {
        await gate;
      },
    });
    const session = new SessionContext({
      browserAdapterFactory: harness.factory,
    });
    const config = {autoConnect: true};

    const p1 = session.connectBrowser(config);
    assert.equal(session.isConnectingTarget(config), true);
    assert.equal(
      session.isConnectingTarget({browserURL: 'http://127.0.0.1:9222'}),
      false,
    );

    const p2 = session.connectBrowser(config);
    releaseConnect();
    const [r1, r2] = await Promise.all([p1, p2]);

    assert.deepEqual(r1, {connected: true, mode: 'attach'});
    assert.deepEqual(r2, {connected: true, mode: 'attach'});
    assert.equal(harness.created.length, 1);
    assert.equal(session.isConnectingTarget(config), false);
  });

  it('reuses healthy same-target connection unless force or target changes', async () => {
    const harness = createAdapterHarness();
    const session = new SessionContext({
      browserAdapterFactory: harness.factory,
    });

    await session.connectBrowser({browserURL: 'http://127.0.0.1:9222'});
    assert.equal(harness.created.length, 1);

    // Same target without force reuses existing adapter
    const reused = await session.connectBrowser({
      browserURL: 'http://127.0.0.1:9222',
    });
    assert.deepEqual(reused, {connected: true, mode: 'attach'});
    assert.equal(harness.created.length, 1);

    // Same target with force tears down and creates a new adapter
    await session.connectBrowser(
      {browserURL: 'http://127.0.0.1:9222'},
      {force: true},
    );
    assert.equal(harness.created.length, 2);
    assert.equal(harness.created[0]!.closeCalls, 1);

    // Different target reconnects without force
    await session.connectBrowser({browserURL: 'http://127.0.0.1:9223'});
    assert.equal(harness.created.length, 3);
    assert.equal(harness.created[1]!.closeCalls, 1);
  });

  it('force disconnect bypasses an active tool guard while blocking new tools', async () => {
    let releaseTool!: () => void;
    const toolGate = new Promise<void>(resolve => {
      releaseTool = resolve;
    });
    let markDisconnectStarted!: () => void;
    const disconnectStarted = new Promise<void>(resolve => {
      markDisconnectStarted = resolve;
    });
    let releaseDisconnect!: () => void;
    const disconnectGate = new Promise<void>(resolve => {
      releaseDisconnect = resolve;
    });

    const harness = createAdapterHarness({
      onClose: async () => {
        markDisconnectStarted();
        await disconnectGate;
      },
    });
    const session = new SessionContext({
      browserAdapterFactory: harness.factory,
    });
    await session.connectBrowser({channel: 'stable'});

    const runningTool = session.activityCoordinator.runTool(async () => {
      await toolGate;
    });

    const forcedDisconnect = session.disconnectBrowser({force: true});
    try {
      await disconnectStarted;
      assert.equal(
        session.activityCoordinator.getState().browserOperation,
        'disconnect',
      );
      await assert.rejects(
        session.activityCoordinator.runTool(async () => undefined),
        (err: unknown) => (err as {code?: string}).code === 'WORKER_BUSY',
      );
      releaseDisconnect();
      await forcedDisconnect;
      assert.equal(session.isBrowserConnected(), false);
    } finally {
      releaseDisconnect();
      await forcedDisconnect.catch(() => undefined);
      releaseTool();
      await runningTool;
    }
  });

  it('regression: ensureConnectedBrowser inside runTool connects without WorkerBusyError self-lock', async () => {
    const harness = createAdapterHarness();
    const session = new SessionContext({
      sessionConfig: SessionConfig.create({validate: false}),
      browserAdapterFactory: harness.factory,
      autoConnectBrowser: true,
    });

    const staticHandlers: Record<string, AnyToolDefinition> = {
      './ensure.js:probe_tool': defineStatelessTool({
        name: 'probe_tool',
        description: '',
        schema: {},
        annotations: {category: ToolCategory.PAGES, readOnlyHint: true},
        handler: async (_req, resp, ctx) => {
          resp.setStructuredContent({connected: ctx.isBrowserConnected()});
        },
      }),
    };
    const executor = new ToolExecutor({session, staticHandlers});
    const meta = {
      name: 'probe_tool',
      description: '',
      argSpecs: {},
      modulePath: './ensure.js',
      handlerName: 'probe_tool',
    } as ToolMeta;

    const result = (await executor.execute(meta, {})) as {
      structuredContent: {connected: boolean};
    };

    assert.equal(result.structuredContent.connected, true);
    assert.equal(session.isBrowserConnected(), true);
    assert.equal(harness.created.length, 1);

    // Without autoConnectBrowser and no prior connection, ensureConnectedBrowser stays a no-op
    const inertHarness = createAdapterHarness();
    const inertSession = new SessionContext({
      browserAdapterFactory: inertHarness.factory,
    });
    assert.equal(await inertSession.ensureConnectedBrowser(), null);
    assert.equal(inertHarness.created.length, 0);
  });

  it('regression: dispose and graceful shutdown close the latest reconnected adapter', async () => {
    const harness = createAdapterHarness();
    const session = new SessionContext({
      browserAdapterFactory: harness.factory,
    });

    await session.connectBrowser({browserURL: 'http://127.0.0.1:9222'});
    await session.connectBrowser({browserURL: 'http://127.0.0.1:9223'});
    assert.equal(harness.created.length, 2);
    assert.equal(harness.created[0]!.closeCalls, 1);
    assert.equal(harness.created[1]!.closeCalls, 0);

    const exitCodes: number[] = [];
    const shutdown = createGracefulShutdown({
      contextProvider: session,
      exit: (code => {
        exitCodes.push(code);
        throw new Error(`exit:${code}`);
      }) as never,
      timeoutMs: 100,
    });

    await assert.rejects(shutdown('SIGTERM'), /exit:0/);
    assert.deepEqual(exitCodes, [0]);
    assert.equal(harness.created[1]!.closeCalls, 1);
    assert.equal(session.isBrowserConnected(), false);
  });
});
