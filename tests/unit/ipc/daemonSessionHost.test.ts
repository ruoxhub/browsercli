/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {once} from 'node:events';
import fs from 'node:fs';
import {describe, it, mock} from 'node:test';
import {setImmediate} from 'node:timers/promises';

import {formatToolResponse} from '../../../src/cli/formatResponse.js';
import {SessionConfig} from '../../../src/config/SessionConfig.js';
import {
  createDaemonSessionHost,
  STOP_REPLY_TIMEOUT_MS,
  type DaemonDeps,
  type DaemonSessionHost,
} from '../../../src/ipc/daemonSessionHost.js';
import type {ServerEventFrame} from '../../../src/ipc/eventHub.js';
import {makePipePath} from '../../../src/ipc/registry.js';
import {
  PROTOCOL_VERSION,
  createNetSocketTransport,
  type DaemonTransport,
  type DaemonPeer,
  type DaemonResponse,
  type DaemonMessage,
} from '../../../src/ipc/socketConnection.js';
import {ToolCategory} from '../../../src/tools/categories.js';
import {defineStatelessTool} from '../../../src/tools/ToolDefinition.js';
import type {ToolMeta} from '../../../src/tools/ToolManifest.js';
import type {BrowserManagerConfig} from '../../../src/types/browser.js';
import {createToolError, ErrorCodes} from '../../../src/utils/errors.js';
import {JobStore} from '../../../src/worker/JobStore.js';
import {SessionContext} from '../../../src/worker/SessionContext.js';
import {ToolExecutor} from '../../../src/worker/ToolExecutor.js';
import {createFakeBrowserAdapter} from '../helpers/fakeBrowserFixtures.js';

interface Gate {
  signal: AbortSignal;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
}

function createStubExecutor() {
  let started: (gate: Gate) => void;
  const pending = new Promise<Gate>(resolve => {
    started = resolve;
  });
  return {
    pending,
    execute: async (
      _meta: ToolMeta,
      params: Record<string, unknown>,
      signal: AbortSignal,
    ): Promise<unknown> => {
      if (params.immediate !== undefined) {
        return params.immediate;
      }
      return new Promise((resolve, reject) => {
        started({resolve, reject, signal});
      });
    },
  };
}

class TestClient implements DaemonPeer {
  isOpen = true;
  readonly messages: Array<DaemonResponse | ServerEventFrame> = [];
  private receive!: (message: DaemonMessage) => void;
  private disconnect!: () => void;
  private nextId = 1;
  onMessage(handler: (message: DaemonMessage) => void) {
    this.receive = handler;
  }
  onClose(handler: () => void) {
    this.disconnect = handler;
  }
  async send(frame: DaemonResponse | ServerEventFrame) {
    this.messages.push(frame);
  }
  async request(method: string, params?: Record<string, unknown>) {
    const id = this.nextId++;
    this.receive({id, method, params});
    return id;
  }
  async responseFor(id: number) {
    await setImmediate();
    const response = this.messages.find(
      (m): m is DaemonResponse => 'id' in m && m.id === id,
    );
    assert.ok(response);
    return response;
  }
  close() {
    if (this.isOpen) {
      this.isOpen = false;
      this.disconnect();
    }
  }
}
class InMemoryDaemonTransport implements DaemonTransport {
  readonly socketPath = 'memory';
  private accept!: (peer: DaemonPeer) => void;
  private clients = new Set<TestClient>();
  async start(accept: (peer: DaemonPeer) => void) {
    this.accept = accept;
  }
  connect() {
    const client = new TestClient();
    this.clients.add(client);
    this.accept(client);
    return client;
  }
  async close() {
    for (const c of this.clients) c.close();
  }
}
function stubMeta(name: string): ToolMeta {
  return {
    name,
    description: '',
    argSpecs: {},
    modulePath: './stub.js',
    handlerName: 'stub',
  } as ToolMeta;
}

interface Fixture {
  deps: DaemonDeps;
  handle: DaemonSessionHost;
  adapter: ReturnType<typeof createStubExecutor>;
  transport: InMemoryDaemonTransport;
  stopCalls: {count: number};
  connectConfigs: BrowserManagerConfig[];
}

function createTestSessionContext(
  connectConfigs: BrowserManagerConfig[],
): SessionContext {
  const fakeContext = {
    pages: () => [],
    on: () => undefined,
    off: () => undefined,
  };
  const fakeBrowser = {
    isConnected: () => true,
    contexts: () => [fakeContext],
    once: () => undefined,
  };
  return new SessionContext({
    browserAdapterFactory: config => {
      connectConfigs.push(config);
      return createFakeBrowserAdapter({
        browser: fakeBrowser as never,
        context: fakeContext as never,
        config,
      });
    },
  });
}

async function startFixture(): Promise<Fixture> {
  const adapter = createStubExecutor();
  const stopCalls = {count: 0};
  const connectConfigs: BrowserManagerConfig[] = [];
  const deps: DaemonDeps = {
    sessionName: 't',
    version: '9.9.9',
    startedAt: Date.now(),
    contextProvider: createTestSessionContext(connectConfigs),
    toolExecutor: adapter,
    listToolsMeta: () => [stubMeta('alpha'), stubMeta('beta')],
    getToolMeta: (name: string) =>
      name === 'alpha' || name === 'echo' ? stubMeta(name) : undefined,
    onExit: async () => {
      stopCalls.count += 1;
    },
  };
  const transport = new InMemoryDaemonTransport();
  const handle = createDaemonSessionHost(deps, transport);
  await handle.start();
  return {transport, deps, handle, adapter, stopCalls, connectConfigs};
}
function cryptoRandom(): string {
  return Math.random().toString(36).slice(2, 8);
}

async function withFixture(
  run: (fixture: Fixture, client: TestClient) => Promise<void>,
): Promise<void> {
  const fixture = await startFixture();
  const client = fixture.transport.connect();
  try {
    await run(fixture, client);
  } finally {
    client.close();
    await fixture.handle.shutdown('SIGTERM');
  }
}

describe('DaemonSessionHost', () => {
  it('hello returns version/protocol/pid/session', async () => {
    await withFixture(async (fixture, client) => {
      const id = await client.request('hello');
      const response = await client.responseFor(id);
      assert.deepStrictEqual(response['error'], undefined);
      const result = response['result'] as Record<string, unknown>;
      assert.equal(result.version, '9.9.9');
      assert.equal(result.protocol, PROTOCOL_VERSION);
      assert.equal(result.pid, process.pid);
      assert.equal(result.session, 't');
    });
  });

  it('status returns full DaemonStatusResult with socketPath/startDate/args', async () => {
    await withFixture(async (fixture, client) => {
      const id = await client.request('status');
      const response = await client.responseFor(id);
      assert.deepStrictEqual(response['error'], undefined);
      const result = response['result'] as Record<string, unknown>;
      assert.equal(result.version, '9.9.9');
      assert.equal(result.protocol, PROTOCOL_VERSION);
      assert.equal(result.pid, process.pid);
      assert.equal(result.session, 't');
      assert.equal(result.socketPath, fixture.handle.socketPath);
      assert.ok(typeof result.startDate === 'string');
      assert.ok(typeof result.uptimeMs === 'number');
      assert.ok(Array.isArray(result.args));
    });
  });

  it('tools.list passes through listToolsMeta', async () => {
    await withFixture(async (fixture, client) => {
      const id = await client.request('tools.list');
      const response = await client.responseFor(id);
      const result = response['result'] as {tools: ToolMeta[]};
      assert.deepEqual(
        result.tools.map(tool => tool.name),
        ['alpha', 'beta'],
      );
    });
  });

  it('preserves an empty tool response across the Job, IPC and CLI JSON output', async () => {
    await withFixture(async (fixture, client) => {
      fixture.deps.toolExecutor = new ToolExecutor({
        session: fixture.deps.contextProvider,
        staticHandlers: {
          './stub.js:stub': defineStatelessTool({
            name: 'echo',
            description: '',
            schema: {},
            annotations: {category: ToolCategory.PAGES, readOnlyHint: true},
            handler: async () => undefined,
          }),
        },
      });
      const id = await client.request('tool.invoke', {tool: 'echo'});
      const response = await client.responseFor(id);
      const expected = {structuredContent: {}};
      assert.deepEqual(response['result'], expected);
      const json = await formatToolResponse('echo', response['result'], 'json');
      assert.deepEqual(JSON.parse(json), expected);
      assert.equal(fixture.handle.isBusy(), false);
    });
  });

  it('JobStore preserves the first terminal state across late transitions', () => {
    const store = new JobStore();
    const finishes = {
      done: (id: string) => store.complete(id, 'first'),
      failed: (id: string) =>
        store.fail(id, {code: 'RUNTIME', message: 'failed'}),
      timed_out: (id: string) =>
        store.markTimedOut(id, {code: 'TIMEOUT', message: 'timeout'}),
      cancelled: (id: string) =>
        store.cancel(id, {code: 'JOB_CANCELLED', message: 'first'}),
    };
    for (const [status, finish] of Object.entries(finishes)) {
      const {jobId} = store.create('t', 'alpha', {});
      store.markRunning(jobId);
      finish(jobId);
      const first = structuredClone(store.get(jobId));
      assert.equal(first.status, status);
      store.cancel(jobId, {code: 'JOB_CANCELLED', message: 'second'});
      store.complete(jobId, 'late');
      store.fail(jobId, {code: 'RUNTIME', message: 'late'});
      store.markTimedOut(jobId, {code: 'TIMEOUT', message: 'late'});
      store.markRunning(jobId);
      assert.deepEqual(store.get(jobId), first);
    }
  });

  it('second tool.invoke while busy gets WORKER_BUSY', async () => {
    await withFixture(async (fixture, client) => {
      const firstId = await client.request('tool.invoke', {
        tool: 'alpha',
        params: {},
      });
      const secondId = await client.request('tool.invoke', {
        tool: 'alpha',
        params: {immediate: true},
      });
      const second = await client.responseFor(secondId);
      const error = second['error'] as {code: string};
      assert.equal(error.code, 'WORKER_BUSY');
      const gate = await fixture.adapter.pending;
      gate.resolve({echo: 'first'});
      const first = await client.responseFor(firstId);
      assert.deepStrictEqual(first['result'], {echo: 'first'});
    });
  });

  it('forced browser disconnect preserves the cancellation reason after a late result', async () => {
    await withFixture(async (fixture, client) => {
      const invokeId = await client.request('tool.invoke', {tool: 'alpha'});
      const gate = await fixture.adapter.pending;
      const disconnectId = await client.request('browser.disconnect', {
        body: {force: true},
      });
      const disconnect = await client.responseFor(disconnectId);
      assert.equal(disconnect['error'], undefined);
      const response = await client.responseFor(invokeId);
      const expected = {
        code: 'JOB_CANCELLED',
        message: 'job cancelled by browser disconnect',
      };
      assert.deepEqual(response['error'], expected);
      gate.resolve({echo: 'late'});
      await setImmediate();
      assert.equal(fixture.handle.isBusy(), false);
      assert.deepEqual(
        client.messages.filter(m => 'id' in m && m.id === invokeId),
        [{id: invokeId, error: expected}],
      );
    });
  });

  it('client disconnect cancels the job even if the tool fails later', async () => {
    await withFixture(async (fixture, client) => {
      await client.request('tool.invoke', {tool: 'alpha'});
      const gate = await fixture.adapter.pending;
      const aborted = once(gate.signal, 'abort');
      client.close();
      await aborted;
      gate.reject(new Error('late failure'));
      await setImmediate();
      assert.equal(fixture.handle.isBusy(), false);
      assert.equal(gate.signal.reason.code, 'JOB_CANCELLED');
      assert.equal(gate.signal.reason.message, 'client disconnected');
    });
  });

  it('unrelated client disconnect does not abort running job', async () => {
    await withFixture(async (fixture, client) => {
      const invokeId = await client.request('tool.invoke', {tool: 'alpha'});
      const gate = await fixture.adapter.pending;
      fixture.transport.connect().close();
      assert.equal(gate.signal.aborted, false);
      assert.equal(fixture.handle.isBusy(), true);
      gate.resolve({success: true});
      const response = await client.responseFor(invokeId);
      assert.deepEqual(response['result'], {success: true});
      assert.equal(fixture.handle.isBusy(), false);
    });
  });

  it('records execution timeout as the first terminal state even after late completion', async () => {
    await withFixture(async (fixture, client) => {
      const id = await client.request('tool.invoke', {tool: 'alpha'});
      const gate = await fixture.adapter.pending;
      gate.reject(createToolError(ErrorCodes.TIMEOUT, 'execution timeout'));
      assert.deepEqual((await client.responseFor(id))['error'], {
        code: 'TIMEOUT',
        message: 'execution timeout',
        retryable: true,
      });
      gate.resolve({success: true});
      await setImmediate();
      assert.equal(fixture.handle.isBusy(), false);
      assert.equal(client.messages.length, 1);
    });
  });

  it('tool.invoke keeps the first ToolError details on the failed Job', async () => {
    await withFixture(async (fixture, client) => {
      const id = await client.request('tool.invoke', {tool: 'alpha'});
      const gate = await fixture.adapter.pending;
      const recovery = {
        tool: 'resume',
        command: 'browsercli resume',
        reason: 'Debugger is paused; resume execution first',
      };
      const details = {pageId: 'page_123', reason: 'paused_at_breakpoint'};
      const message = 'Page execution is paused at breakpoint';
      gate.reject(
        createToolError(
          ErrorCodes.DEBUGGER_PAUSED,
          message,
          {toolName: 'alpha'},
          {
            retryable: true,
            recovery,
            details,
          },
        ),
      );
      const response = await client.responseFor(id);
      assert.equal(fixture.handle.isBusy(), false);
      assert.deepEqual(response.error, {
        code: 'DEBUGGER_PAUSED',
        message,
        retryable: true,
        recovery,
        details,
      });
    });
  });

  it('hook.sample filters by hookId and preserves the invalid channel contract', async () =>
    withFixture(async (f, a) => {
      const clients = [a, f.transport.connect(), f.transport.connect()];
      for (const [i, c] of clients.entries()) {
        const channels = ['hook.sample', 'invalid'];
        const sub = await c.responseFor(
          await c.request('subscribe', {
            channels,
            filter: i < 2 ? {hookId: 'h' + (i + 1)} : undefined,
          }),
        );
        assert.deepEqual(sub.result, {subscribed: channels});
        assert.partialDeepStrictEqual(c.messages[0], {
          type: 'error',
          channel: 'invalid',
          code: 'INVALID_CHANNEL',
        });
      }
      const data = {hookId: 'h1', timestamp: 1, m: 1};
      f.deps.contextProvider
        .getHookManager()
        .getHookStore()
        .events.emit('sample', 'h1', data);
      const events = clients.map(c =>
        c.messages.filter(m => 'type' in m && m.type === 'event'),
      );
      assert.deepEqual(
        events.map(e => e.length),
        [1, 0, 1],
      );
      assert.partialDeepStrictEqual(events[0][0], {
        channel: 'hook.sample',
        payload: {hookId: 'h1', m: 1},
      });
    }));
  it('stop replies ok then invokes onExit once', async () => {
    await withFixture(async (fixture, client) => {
      const id = await client.request('stop');
      const response = await client.responseFor(id);
      assert.equal(response['result'], 'ok');
      await fixture.handle.shutdown('stop');
      assert.equal(fixture.stopCalls.count, 1);
    });
  });

  it('a rejected connect leaves no trace: later status/disconnect still work', async () => {
    await withFixture(async (_fixture, client) => {
      const rejectedId = await client.request('browser.connect', {
        body: {browserURL: 'ftp://invalid-url'},
      });
      const rejected = await client.responseFor(rejectedId);
      const rejectedError = rejected['error'] as {
        code?: string;
        message?: string;
      };
      assert.equal(rejectedError.code, 'VALIDATION');

      const statusId = await client.request('browser.status');
      const status = await client.responseFor(statusId);
      assert.deepStrictEqual(
        status['error'],
        undefined,
        'browser.status must keep working after a rejected connect',
      );

      const disconnectId = await client.request('browser.disconnect', {
        body: {},
      });
      const disconnect = await client.responseFor(disconnectId);
      assert.deepStrictEqual(
        disconnect['error'],
        undefined,
        'browser.disconnect must keep working after a rejected connect',
      );
    });
  });

  it('a store commit failure is not reported as a connect failure', async () => {
    const preview = mock.method(
      SessionConfig.prototype,
      'previewBrowserPatch',
      () => ({
        commit: () => {
          throw new Error('disk is full');
        },
        config: {headless: true},
      }),
    );
    try {
      await withFixture(async (fixture, client) => {
        const id = await client.request('browser.connect', {
          body: {headless: true},
        });
        const response = await client.responseFor(id);
        const error = response['error'] as {code?: string; message?: string};
        assert.equal(error.code, 'BROWSER_CONFIG_COMMIT_FAILED');
        assert.match(error.message ?? '', /persist/);
        assert.strictEqual(fixture.connectConfigs.length, 0);
      });
    } finally {
      preview.mock.restore();
    }
  });

  it('browser.connect updates live status and browser.disconnect validates force', async () => {
    await withFixture(async (fixture, client) => {
      const connectId = await client.request('browser.connect', {
        body: {headless: true},
      });
      const connected = await client.responseFor(connectId);
      assert.deepStrictEqual(connected['error'], undefined);
      assert.deepStrictEqual(connected['result'], {
        connected: true,
        mode: 'launch',
        pages: 0,
      });
      assert.strictEqual(fixture.connectConfigs.length, 1);

      for (const body of [{}, {force: false}, {force: true}]) {
        const id = await client.request('browser.disconnect', {body});
        const response = await client.responseFor(id);
        assert.deepStrictEqual(
          response['error'],
          undefined,
          `expected valid disconnect body for ${JSON.stringify(body)}`,
        );
      }

      for (const body of [
        {force: 'true'},
        {force: 1},
        {force: true, extra: 1},
      ]) {
        const id = await client.request('browser.disconnect', {body});
        const response = await client.responseFor(id);
        const error = response['error'] as {code?: string};
        assert.equal(
          error.code,
          'VALIDATION',
          `expected VALIDATION for ${JSON.stringify(body)}`,
        );
      }
    });
  });

  it('idle timer resets for each RPC and extends for each busy signal', async t => {
    t.mock.timers.enable({apis: ['setTimeout']});
    await withFixture(async (f, c) => {
      const {handle, stopCalls} = f;
      const session = f.deps.contextProvider;
      handle.updateIdleTimeout(100);
      for (const method of ['hello', 'tools.list']) {
        t.mock.timers.tick(90);
        await c.responseFor(await c.request(method));
      }
      t.mock.timers.tick(90);
      assert.equal(stopCalls.count, 0);
      const busy = async () => {
        assert.equal(handle.isBusy(), true);
        t.mock.timers.tick(100);
        await setImmediate();
        assert.equal(stopCalls.count, 0);
      };
      await session.activityCoordinator.runTool(busy);
      await session.activityCoordinator.runBrowserOperation('connect', busy);
      const id = await c.request('tool.invoke', {tool: 'alpha'});
      await busy();
      (await f.adapter.pending).resolve(1);
      await c.responseFor(id);
      for (const key of [
        'hasPausedDebugger',
        'hasActiveScreenRecording',
      ] as const) {
        const probe = t.mock.method(session, key, () => true);
        await busy();
        probe.mock.restore();
      }
      await c.request('subscribe', {channels: ['log']});
      await busy();
      c.close();
      assert.equal(handle.isBusy(), false);
      t.mock.timers.tick(100);
      await setImmediate();
      assert.equal(stopCalls.count, 1);
      t.mock.timers.tick(100);
      assert.equal(stopCalls.count, 1);
    });
  });
  it('stop drains before concurrent signals close and dispose exactly once', async t =>
    withFixture(async (f, c) => {
      const order: string[] = [];
      t.mock.timers.enable({apis: ['setTimeout']});
      const gate = Promise.withResolvers<void>();
      const done = Promise.withResolvers<void>();
      const send = c.send.bind(c);
      t.mock.method(
        c,
        'send',
        async (frame: DaemonResponse | ServerEventFrame) => {
          if ('result' in frame && frame.result === 'ok') {
            await gate.promise;
            order.push('sent');
          }
          await send(frame);
        },
      );
      const close = f.transport.close.bind(f.transport);
      t.mock.method(f.transport, 'close', async () => {
        order.push('close');
        await close();
      });
      f.deps.beforeDispose = async () => {
        order.push('before');
      };
      t.mock.method(f.deps.contextProvider, 'dispose', async () => {
        order.push('dispose');
        await done.promise;
      });
      f.deps.onExit = code => order.push('exit.' + code);
      await c.request('tool.invoke', {tool: 'alpha'});
      await f.adapter.pending;
      const id = await c.request('stop');
      const first = f.handle.shutdown('SIGINT');
      const second = f.handle.shutdown('SIGTERM');
      assert.equal(first, second);
      for (const method of ['stop', 'hello'])
        assert.equal(
          (await c.responseFor(await c.request(method))).error?.code,
          'DAEMON_STOPPING',
        );
      assert.deepEqual(order, []);
      t.mock.timers.tick(STOP_REPLY_TIMEOUT_MS - 1);
      await setImmediate();
      assert.deepEqual(order, []);
      gate.resolve();
      assert.equal((await c.responseFor(id)).result, 'ok');
      assert.deepEqual(order, ['sent', 'close', 'before', 'dispose']);
      t.mock.timers.tick(9999);
      await setImmediate();
      assert.deepEqual(order, ['sent', 'close', 'before', 'dispose']);
      done.resolve();
      await first;
      assert.deepEqual(order, ['sent', 'close', 'before', 'dispose', 'exit.0']);
    }));
  it('bounds a blocked stop reply even with concurrent SIGTERM', async t => {
    t.mock.timers.enable({apis: ['setTimeout']});
    const f = await startFixture();
    const client = f.transport.connect();
    const order: string[] = [];
    const write = t.mock.method(
      client,
      'send',
      () => new Promise<void>(() => undefined),
    );
    const close = f.transport.close.bind(f.transport);
    t.mock.method(f.transport, 'close', async () => {
      order.push('close');
      await close();
    });
    f.deps.beforeDispose = async () => {
      order.push('before');
    };
    t.mock.method(f.deps.contextProvider, 'dispose', async () => {
      order.push('dispose');
    });
    f.deps.onExit = code => order.push('exit.' + code);
    const id = await client.request('stop');
    const closing = f.handle.shutdown('SIGTERM');
    await setImmediate();
    assert.deepEqual(write.mock.calls[0].arguments, [{id, result: 'ok'}]);
    t.mock.timers.tick(STOP_REPLY_TIMEOUT_MS - 1);
    await setImmediate();
    assert.deepEqual(order, []);
    t.mock.timers.tick(1);
    await setImmediate();
    assert.deepEqual(order, ['close', 'before', 'dispose', 'exit.0']);
    await closing;
    assert.equal(write.mock.callCount(), 1);
  });
  it('exits after disposal timeout', async t => {
    t.mock.timers.enable({apis: ['setTimeout']});
    const f = await startFixture();
    t.mock.method(
      f.deps.contextProvider,
      'dispose',
      () => new Promise<void>(() => undefined),
    );
    const closing = f.handle.shutdown('SIGTERM');
    await setImmediate();
    t.mock.timers.tick(10000);
    await closing;
    assert.equal(f.stopCalls.count, 1);
  });
  it(
    'close({unlinkSocket: false}) keeps the Unix socket file intact on POSIX',
    {skip: process.platform === 'win32'},
    async () => {
      const socketPath = makePipePath(cryptoRandom(), 't');
      const transport = createNetSocketTransport(socketPath);
      await transport.start(peer => peer.close());
      assert.ok(fs.existsSync(socketPath));
      try {
        await transport.close({unlinkSocket: false});
        assert.ok(
          fs.existsSync(socketPath),
          'socket file must remain when unlinkSocket is false',
        );
      } finally {
        fs.rmSync(socketPath, {force: true});
      }
    },
  );
});
describe('JobStore.hasActiveJobs', () => {
  it('returns true for pending and running jobs, false once finalized', () => {
    const store = new JobStore();
    assert.equal(store.hasActiveJobs(), false);

    const pending = store.create('s1', 'tool_a', {});
    assert.equal(store.hasActiveJobs(), true);

    store.markRunning(pending.jobId);
    assert.equal(store.hasActiveJobs(), true);

    store.complete(pending.jobId, {ok: true});
    assert.equal(store.hasActiveJobs(), false);

    const failed = store.create('s1', 'tool_b', {});
    store.fail(failed.jobId, {code: 'ERR', message: 'boom'});
    assert.equal(store.hasActiveJobs(), false);

    const cancelled = store.create('s1', 'tool_c', {});
    store.cancel(cancelled.jobId, {code: 'JOB_CANCELLED', message: 'cancel'});
    assert.equal(store.hasActiveJobs(), false);
  });
});
