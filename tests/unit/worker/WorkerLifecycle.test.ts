/**
 * @license
 * Copyright 2026 JSReverser-MCP
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert';
import {describe, it} from 'node:test';

import {createGracefulShutdown} from '../../../src/worker/WorkerLifecycle.js';

describe('WorkerLifecycle', () => {
  it('RPC stop and signals wait for the same ordered DaemonSession cleanup', async () => {
    const calls: string[] = [];
    let close!: () => void;
    const closing = new Promise<void>(resolve => {
      close = resolve;
    });
    let finish!: () => void;
    const disposing = new Promise<void>(resolve => {
      finish = resolve;
    });
    const shutdown = createGracefulShutdown({
      beforeDispose: () => {
        calls.push('handle.close');
        return closing;
      },
      contextProvider: {
        dispose: () => {
          calls.push('ctx.dispose');
          return disposing;
        },
      },
      exit: code => {
        calls.push(`exit.${code}`);
        throw new Error('exit');
      },
    });

    const requests = [shutdown('stop'), shutdown('SIGINT')];
    assert.deepStrictEqual(calls, ['handle.close']);
    close();
    await closing;
    requests.push(shutdown('SIGTERM'));
    assert.deepStrictEqual(calls, ['handle.close', 'ctx.dispose']);
    finish();
    await Promise.all(requests.map(request => assert.rejects(request, /exit/)));
    assert.deepStrictEqual(calls, ['handle.close', 'ctx.dispose', 'exit.0']);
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
