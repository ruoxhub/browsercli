/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {after, before, describe, it} from 'node:test';

import {
  resolveChromiumExecutable,
  startIsolatedBrowserSession,
} from '../helpers/browserFixture.js';
import {runCliJson, spawnCliWatch} from '../helpers/cliRunner.js';
import {
  startFixtureServer,
  type FixtureServerHandle,
} from '../helpers/fixtureServer.js';
import {
  connectIpc,
  IpcRpcError,
  PROTOCOL_VERSION,
  type IpcEventMessage,
} from '../helpers/ipcClient.js';

interface StatusRpcResult {
  version: string;
  protocol: number;
  pid: number;
  session: string;
  socketPath: string;
  startDate: string;
  uptimeMs: number;
  args: string[];
}

interface ToolsListResult {
  tools: Array<{name: string; domain: string; profile: string}>;
}

interface BrowserStatusResult {
  connected: boolean;
  mode: string;
  pages: number;
}

interface ToolInvokeResult {
  structuredContent?: {
    success?: boolean;
    value?: unknown;
    data?: Record<string, unknown>;
    pages?: Array<{pageId: string}>;
  };
  pages?: Array<{pageId: string}>;
}

describe('Tier 1: NDJSON IPC v1, WsHub EventHub, Profiles, ToolError & >16KB Payload (F2, F5, F6, F7)', () => {
  let server: FixtureServerHandle;

  before(async () => {
    server = await startFixtureServer();
  });

  after(async () => {
    await server.close();
  });

  it('F6 & F7 & F2: exercises all 9 NDJSON IPC v1 RPCs, 5 EventHub channels, --watch streaming, ToolError contract & >16KB payloads', async () => {
    const session = await startIsolatedBrowserSession('ipc-full', {
      profile: 'full',
    });
    const exe = resolveChromiumExecutable();

    try {
      const client = await connectIpc(session.socketPath);
      try {
        // 1. status & 2. hello
        const statusRes = await client.call<StatusRpcResult>('status');
        assert.equal(statusRes.protocol, PROTOCOL_VERSION);
        assert.equal(statusRes.session, session.sessionName);
        assert.equal(statusRes.socketPath, session.socketPath);
        assert.ok(statusRes.pid > 0);
        assert.ok(Array.isArray(statusRes.args));

        const helloRes = await client.call<StatusRpcResult>('hello');
        assert.equal(helloRes.protocol, PROTOCOL_VERSION);
        assert.equal(helloRes.session, session.sessionName);
        assert.equal(helloRes.version, statusRes.version);

        // 3. tools.list (full = 90)
        const toolsRes = await client.call<ToolsListResult>('tools.list');
        assert.equal(toolsRes.tools.length, 107);

        // 4. browser.status
        const bStatus =
          await client.call<BrowserStatusResult>('browser.status');
        assert.equal(bStatus.connected, true);
        assert.equal(bStatus.mode, 'launch');
        assert.equal(bStatus.pages, 0);

        // 5. subscribe to all 5 valid EventHub channels
        const events: IpcEventMessage[] = [];
        const subRes = await client.subscribe(
          ['worker.status', 'tool.invoke', 'hook.event', 'hook.sample', 'log'],
          ev => {
            events.push(ev);
          },
        );
        assert.deepEqual(subRes.subscribed.sort(), [
          'hook.event',
          'hook.sample',
          'log',
          'tool.invoke',
          'worker.status',
        ]);

        // Wait briefly for immediate snapshot on worker.status
        await new Promise(resolve => setTimeout(resolve, 150));
        const wsSnapshot = events.find(
          e => e.type === 'snapshot' && e.channel === 'worker.status',
        );
        assert.ok(
          wsSnapshot,
          'Expected immediate worker.status snapshot upon subscribe',
        );

        // F2 & F7: ToolError throw-only contract before new_page -> PAGE_REQUIRED
        await assert.rejects(
          async () => {
            await client.call('tool.invoke', {
              tool: 'evaluate_script',
              params: {function: '() => 1'},
            });
          },
          err => {
            assert.ok(err instanceof IpcRpcError);
            assert.equal(err.code, 'PAGE_REQUIRED');
            return true;
          },
        );

        // Unknown tool -> TOOL_NOT_FOUND
        await assert.rejects(
          async () => {
            await client.call('tool.invoke', {
              tool: 'nonexistent_tool_xyz',
              params: {},
            });
          },
          err => {
            assert.ok(err instanceof IpcRpcError);
            assert.equal(err.code, 'TOOL_NOT_FOUND');
            return true;
          },
        );

        // 6. browser.disconnect & 7. browser.connect (verify worker.status events)
        const discRes = await client.call<BrowserStatusResult>(
          'browser.disconnect',
          {body: {force: true}},
        );
        assert.equal(discRes.connected, false);
        assert.equal(discRes.mode, 'disconnected');

        const connRes = await client.call<BrowserStatusResult>(
          'browser.connect',
          {
            body: {
              headless: true,
              isolated: true,
              executablePath: exe,
            },
          },
        );
        assert.equal(connRes.connected, true);

        await new Promise(resolve => setTimeout(resolve, 150));
        const workerStatusEvents = events.filter(
          e => e.type === 'event' && e.channel === 'worker.status',
        );
        assert.ok(workerStatusEvents.length >= 2);

        // 8. tool.invoke: new_page + evaluate_script (check tool.invoke start/end events)
        const newPageRes = await client.call<ToolInvokeResult>('tool.invoke', {
          tool: 'new_page',
          params: {url: `${server.baseUrl}/`},
        });
        assert.ok(newPageRes.structuredContent ?? newPageRes.pages);

        // Invalid params -> VALIDATION
        await assert.rejects(
          async () => {
            await client.call('tool.invoke', {
              tool: 'evaluate_script',
              params: {},
            });
          },
          err => {
            assert.ok(err instanceof IpcRpcError);
            assert.equal(err.code, 'VALIDATION');
            return true;
          },
        );

        // >16KB JSON payload handling via /api/large without truncation
        const largeEval = await client.call<ToolInvokeResult>('tool.invoke', {
          tool: 'evaluate_script',
          params: {
            function:
              'async () => { const res = await fetch("/api/large"); return await res.json(); }',
          },
        });
        const largeVal = largeEval.structuredContent?.data?.value as {
          ok: boolean;
          count: number;
          items: Array<{id: number; token: string}>;
        };
        assert.equal(largeVal.ok, true);
        assert.equal(largeVal.count, 300);
        assert.equal(largeVal.items.length, 300);
        assert.ok(Buffer.byteLength(JSON.stringify(largeVal), 'utf-8') > 16384);

        const netListRes = await client.call<ToolInvokeResult>('tool.invoke', {
          tool: 'list_network_requests',
          params: {urlFilter: '/api/large'},
        });
        const requests = (
          netListRes.structuredContent?.data as {
            requests: Array<{reqid: number; url: string}>;
          }
        ).requests;
        assert.ok(requests.length >= 1);
        const largeReqId = requests[0].reqid;

        const netDetailRes = await client.call<ToolInvokeResult>(
          'tool.invoke',
          {
            tool: 'get_network_request',
            params: {reqid: largeReqId, fullBody: true},
          },
        );
        const detailJson = JSON.stringify(netDetailRes.structuredContent);
        assert.ok(Buffer.byteLength(detailJson, 'utf-8') > 16384);
        assert.ok(detailJson.includes('300') && detailJson.includes('tok_'));

        await new Promise(resolve => setTimeout(resolve, 150));
        const invokeEvents = events.filter(
          e => e.type === 'event' && e.channel === 'tool.invoke',
        );
        assert.ok(
          invokeEvents.some(
            e =>
              (
                e.payload as {
                  phase?: string;
                  toolName?: string;
                  success?: boolean;
                }
              )?.phase === 'end' &&
              (e.payload as {toolName?: string})?.toolName ===
                'evaluate_script' &&
              (e.payload as {success?: boolean})?.success === true,
          ),
        );
      } finally {
        client.close();
      }

      // CLI --watch streaming check
      const watchRes = await spawnCliWatch(
        ['evaluate_script', '() => 40 + 2', '--json'],
        session.envCtx,
      );
      assert.equal(watchRes.status, 0);
      assert.ok(watchRes.stdout.includes('[stream] '));
      assert.ok(watchRes.events.length >= 1);
      assert.ok(
        watchRes.events.some(
          e =>
            e.channel === 'tool.invoke' &&
            (
              e.payload as {
                phase?: string;
                toolName?: string;
                success?: boolean;
              }
            )?.phase === 'end' &&
            (e.payload as {toolName?: string})?.toolName ===
              'evaluate_script' &&
            (e.payload as {success?: boolean})?.success === true,
        ),
      );
      assert.equal(
        (watchRes.json as ToolInvokeResult).structuredContent?.data?.value,
        42,
      );
    } finally {
      await session.stop();
    }
  });

  it('F6 & F7: verifies workflow profile (64 tools) vs full (107) and stop RPC', async () => {
    const wfSession = await startIsolatedBrowserSession('ipc-wf', {
      profile: 'workflow',
      initialUrl: `${server.baseUrl}/`,
    });

    try {
      const client = await connectIpc(wfSession.socketPath);
      try {
        const listed = await client.call<ToolsListResult>('tools.list');
        assert.equal(listed.tools.length, 64);
        assert.equal(
          listed.tools.some(t => t.name === 'reveal_in_devtools'),
          false,
        );

        await assert.rejects(
          async () => {
            await client.call('tool.invoke', {
              tool: 'reveal_in_devtools',
              params: {selector: '#main-heading', durationMs: 200},
            });
          },
          err => {
            assert.ok(err instanceof IpcRpcError);
            assert.equal(err.code, 'TOOL_NOT_FOUND');
            return true;
          },
        );

        // 9. stop RPC
        const stopRes = await client.call<string>('stop');
        assert.equal(stopRes, 'ok');
      } finally {
        client.close();
      }

      // Confirm daemon exited after stop RPC
      await new Promise(resolve => setTimeout(resolve, 400));
      const statusCheck = await runCliJson(['status'], wfSession.envCtx);
      assert.equal((statusCheck.json as {online: boolean}).online, false);
    } finally {
      await wfSession.stop();
    }
  });
});
