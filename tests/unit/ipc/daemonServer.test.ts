/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {once} from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import {describe, it, mock} from 'node:test';
import {setImmediate} from 'node:timers/promises';

import {formatToolResponse} from '../../../src/cli/formatResponse.js';
import {SessionConfig} from '../../../src/config/SessionConfig.js';
import {
  startDaemonServer,
  type DaemonDeps,
  type DaemonHandle,
} from '../../../src/ipc/daemonServer.js';
import {WsHub} from '../../../src/ipc/eventHub.js';
import {makePipePath} from '../../../src/ipc/registry.js';
import {
  PROTOCOL_VERSION,
  SocketConnection,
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

class TestClient {
  private readonly messages: DaemonMessage[] = [];
  private readonly waiters: Array<() => void> = [];
  private nextId = 1;
  private constructor(private readonly conn: SocketConnection) {
    conn.onmessage = message => {
      this.messages.push(message);
      for (const wake of this.waiters.splice(0)) wake();
    };
  }

  static async connect(socketPath: string): Promise<TestClient> {
    const socket = net.connect(socketPath);
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
    });
    return new TestClient(new SocketConnection(socket));
  }

  async request(method: string, params?: Record<string, unknown>) {
    const id = this.nextId++;
    await this.conn.send({id, method, params});
    return id;
  }

  async waitFor(
    predicate: (message: DaemonMessage) => boolean,
    timeoutMs = 5_000,
  ): Promise<DaemonMessage> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = this.messages.find(predicate);
      if (found) return found;
      assert.ok(Date.now() < deadline, 'timed out waiting for daemon message');
      await new Promise<void>(resolve => {
        this.waiters.push(resolve);
        setTimeout(resolve, 25);
      });
    }
  }

  async responseFor(id: number): Promise<DaemonMessage> {
    return this.waitFor(message => message['id'] === id);
  }

  close(): void {
    this.conn.close();
  }
}

function stubMeta(name: string): ToolMeta {
  return {
    name,
    description: '',
    schema: {},
    argSpecs: {},
    modulePath: './stub.js',
    handlerName: 'stub',
  } as ToolMeta;
}

interface Fixture {
  deps: DaemonDeps;
  handle: DaemonHandle;
  adapter: ReturnType<typeof createStubExecutor>;
  jobStore: JobStore;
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
  const jobStore = new JobStore();
  const stopCalls = {count: 0};
  const connectConfigs: BrowserManagerConfig[] = [];
  const deps: DaemonDeps = {
    sessionName: 't',
    version: '9.9.9',
    startedAt: Date.now(),
    contextProvider: createTestSessionContext(connectConfigs),
    toolExecutor: adapter,
    jobStore,
    wsHub: new WsHub(),
    listToolsMeta: () => [stubMeta('alpha'), stubMeta('beta')],
    getToolMeta: (name: string) =>
      name === 'alpha' || name === 'echo' ? stubMeta(name) : undefined,
    onStop: async () => {
      stopCalls.count += 1;
    },
  };
  const handle = await startDaemonServer(
    deps,
    makePipePath(cryptoRandom(), 't'),
  );
  return {deps, handle, adapter, jobStore, stopCalls, connectConfigs};
}

function cryptoRandom(): string {
  return Math.random().toString(36).slice(2, 8);
}

async function withFixture(
  run: (fixture: Fixture, client: TestClient) => Promise<void>,
): Promise<void> {
  const fixture = await startFixture();
  const client = await TestClient.connect(fixture.handle.socketPath);
  try {
    await run(fixture, client);
  } finally {
    client.close();
    await fixture.handle.close();
  }
}

describe('daemonServer', () => {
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
            annotations: {category: ToolCategory.PAGES, readOnlyHint: true},
            schema: {},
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
      const jobs = fixture.jobStore.list();
      assert.equal(jobs.length, 1);
      assert.equal(jobs[0].status, 'done');
      assert.deepEqual(jobs[0].result, expected);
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
      const [job] = fixture.jobStore.list();
      assert.equal(job.status, 'cancelled');
      assert.deepEqual(job.error, expected);
      assert.equal(job.result, undefined);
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
      const [job] = fixture.jobStore.list();
      assert.equal(job.status, 'cancelled');
      assert.deepEqual(job.error, {
        code: 'JOB_CANCELLED',
        message: 'client disconnected',
      });
    });
  });

  it('unrelated client disconnect does not abort running job', async () => {
    await withFixture(async (fixture, client) => {
      const invokeId = await client.request('tool.invoke', {tool: 'alpha'});
      const gate = await fixture.adapter.pending;
      const other = await TestClient.connect(fixture.handle.socketPath);
      const hub = fixture.deps.wsHub;
      const handleDisconnect = hub.handleDisconnect.bind(hub);
      const disconnected = new Promise<void>(resolve => {
        hub.handleDisconnect = socket => {
          handleDisconnect(socket);
          resolve();
        };
      });
      other.close();
      await disconnected;
      assert.equal(fixture.jobStore.list()[0].status, 'running');
      gate.resolve({success: true});
      const response = await client.responseFor(invokeId);
      assert.deepEqual(response['result'], {success: true});
      assert.equal(fixture.jobStore.list()[0].status, 'done');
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
      });
      const [job] = fixture.jobStore.list();
      const finishedAt = job.finishedAt;
      fixture.jobStore.complete(job.jobId, {success: true});
      assert.equal(job.status, 'timed_out');
      assert.equal(job.finishedAt, finishedAt);
      assert.equal(job.error.code, ErrorCodes.TIMEOUT);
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
      assert.deepEqual(response['error'], {code: 'DEBUGGER_PAUSED', message});
      const [{jobId}] = fixture.jobStore.list();
      fixture.jobStore.cancel(jobId, {code: 'JOB_CANCELLED', message: 'late'});
      const job = fixture.jobStore.get(jobId);
      assert.equal(job.status, 'failed');
      assert.equal(job.result, undefined);
      assert.deepEqual(job.error, {
        code: 'DEBUGGER_PAUSED',
        message,
        retryable: true,
        recovery,
        details,
      });
    });
  });

  it('subscribe forwards wsHub broadcasts as event frames', async () => {
    await withFixture(async (fixture, client) => {
      const subId = await client.request('subscribe', {channels: ['log']});
      const subResponse = await client.responseFor(subId);
      assert.deepStrictEqual(subResponse['result'], {subscribed: ['log']});
      fixture.deps.wsHub.broadcast('log', {m: 1});
      const event = await client.waitFor(
        message => message['type'] === 'event',
      );
      assert.equal(event['channel'], 'log');
      assert.deepStrictEqual(event['payload'], {m: 1});
    });
  });

  it('stop replies ok then invokes onStop once', async () => {
    await withFixture(async (fixture, client) => {
      const id = await client.request('stop');
      const response = await client.responseFor(id);
      assert.equal(response['result'], 'ok');
      for (let i = 0; i < 100 && fixture.stopCalls.count === 0; i++) {
        await new Promise(resolve => setTimeout(resolve, 5));
      }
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

  it('invokes onActivity callback on each incoming IPC request', async () => {
    let activityCount = 0;
    const adapter = createStubExecutor();
    const jobStore = new JobStore();
    const connectConfigs: BrowserManagerConfig[] = [];
    const deps: DaemonDeps = {
      sessionName: 'activity-test',
      version: '9.9.9',
      startedAt: Date.now(),
      contextProvider: createTestSessionContext(connectConfigs),
      toolExecutor: adapter,
      jobStore,
      wsHub: new WsHub(),
      listToolsMeta: () => [stubMeta('alpha')],
      getToolMeta: () => undefined,
      onStop: async () => undefined,
      onActivity: () => {
        activityCount++;
      },
    };
    const handle = await startDaemonServer(
      deps,
      makePipePath(cryptoRandom(), 'activity-test'),
    );
    const client = await TestClient.connect(handle.socketPath);
    try {
      const id1 = await client.request('hello');
      await client.responseFor(id1);
      const id2 = await client.request('tools.list');
      await client.responseFor(id2);
      assert.equal(activityCount, 2);
    } finally {
      client.close();
      await handle.close();
    }
  });

  it(
    'close({unlinkSocket: false}) keeps the Unix socket file intact on POSIX',
    {skip: process.platform === 'win32'},
    async () => {
      const fixture = await startFixture();
      const socketPath = fixture.handle.socketPath;
      assert.ok(fs.existsSync(socketPath));
      try {
        await fixture.handle.close({unlinkSocket: false});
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
