/**
 * @license
 * Copyright 2026 JSReverser-MCP
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert';
import {describe, it} from 'node:test';

import {createGracefulShutdown} from '../../../src/worker/WorkerLifecycle.js';

describe('WorkerLifecycle', () => {
  it('disposes contextProvider and exits once', async () => {
    const calls: string[] = [];
    const shutdown = createGracefulShutdown({
      contextProvider: {
        dispose: async () => {
          calls.push('ctx.dispose');
        },
      },
      exit: ((code: number) => {
        calls.push(`exit.${code}`);
        throw new Error('exit');
      }) as never,
      timeoutMs: 100,
    });

    await assert.rejects(async () => await shutdown('SIGTERM'), /exit/);
    await shutdown('SIGINT');

    assert.deepStrictEqual(calls, ['ctx.dispose', 'exit.0']);
  });

  it('contextProvider.dispose() 超时/失败时仍继续退出流程', async () => {
    const calls: string[] = [];
    const shutdown = createGracefulShutdown({
      contextProvider: {
        dispose: async () => {
          // eslint-disable-next-line @typescript-eslint/no-empty-function -- required stub
          await new Promise(() => {}); // 永不 resolve，触发超时
        },
      },
      exit: ((code: number) => {
        calls.push(`exit.${code}`);
        throw new Error('exit');
      }) as never,
      timeoutMs: 10,
    });

    await assert.rejects(async () => await shutdown('SIGTERM'), /exit/);

    assert.deepStrictEqual(calls, ['exit.0']);
  });
});
