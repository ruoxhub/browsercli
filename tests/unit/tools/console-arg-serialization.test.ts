/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert';
import {describe, it} from 'node:test';

import type {Page} from 'patchright';

import {stringifyConsoleArg} from '../../../src/tools/console.js';
import {ConsoleMessageCollector} from '../../../src/worker/collectors.js';

describe('console arg serialization', () => {
  it('prefers jsonValue() so object args keep their payload', async () => {
    const arg = {
      remoteObject: () => ({description: 'Object'}),
      jsonValue: async () => ({monitor: 'e2e_dbg_mon', event: 'click'}),
    };
    const out = await stringifyConsoleArg(arg);
    assert.strictEqual(out, '{"monitor":"e2e_dbg_mon","event":"click"}');
  });

  it('falls back to remoteObject value / description when jsonValue is absent', async () => {
    const valueArg = {remoteObject: () => ({value: 42})};
    const descArg = {remoteObject: () => ({description: 'Object'})};
    assert.strictEqual(await stringifyConsoleArg(valueArg), '42');
    assert.strictEqual(await stringifyConsoleArg(descArg), 'Object');
  });

  it('falls back when jsonValue() rejects', async () => {
    const arg = {
      remoteObject: () => ({description: 'Object'}),
      jsonValue: async () => {
        throw new Error('detached');
      },
    };
    assert.strictEqual(await stringifyConsoleArg(arg), 'Object');
  });

  it('captured CDP console args expose jsonValue() resolved via Runtime.callFunctionOn', async () => {
    const collector = new ConsoleMessageCollector();
    const cdpListeners = new Map<string, (...args: unknown[]) => void>();
    const sent: Array<{method: string; params?: Record<string, unknown>}> = [];
    const mockPage = {
      on: () => undefined,
      once: () => undefined,
      off: () => undefined,
      isClosed: () => false,
      mainFrame: () => ({}),
      context: () => ({
        newCDPSession: async () => ({
          on: (event: string, listener: (...args: unknown[]) => void) => {
            cdpListeners.set(event, listener);
          },
          off: () => undefined,
          send: async (method: string, params?: Record<string, unknown>) => {
            sent.push({method, params});
            if (method === 'Runtime.callFunctionOn') {
              return {
                result: {value: {monitor: 'e2e_dbg_mon', event: 'click'}},
              };
            }
            return undefined;
          },
          detach: async () => undefined,
        }),
      }),
    } as unknown as Page;

    collector.attachToPage(mockPage);
    await new Promise(resolve => setTimeout(resolve, 50));
    await collector.ensureCdpSession(mockPage);

    cdpListeners.get('Runtime.consoleAPICalled')?.({
      type: 'log',
      args: [
        {type: 'string', value: '[MCP Event]'},
        {type: 'object', description: 'Object', objectId: 'obj-1'},
      ],
    });

    const messages = collector.getData(mockPage);
    assert.strictEqual(messages.length, 1);
    const entry = messages[0]!.message as unknown as {
      args(): Array<{jsonValue?: () => Promise<unknown>}>;
    };
    const args = entry.args();
    assert.strictEqual(args.length, 2);
    assert.strictEqual(typeof args[1]!.jsonValue, 'function');

    const serialized = await Promise.all(
      args.map(arg => stringifyConsoleArg(arg as never)),
    );
    assert.deepStrictEqual(serialized, [
      '[MCP Event]',
      '{"monitor":"e2e_dbg_mon","event":"click"}',
    ]);
    assert.ok(
      sent.some(
        c =>
          c.method === 'Runtime.callFunctionOn' &&
          c.params?.objectId === 'obj-1' &&
          c.params?.returnByValue === true,
      ),
    );
  });
});
