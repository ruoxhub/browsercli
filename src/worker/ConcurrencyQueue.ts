/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import type {ToolConcurrency} from '../tools/ToolDefinition.js';
import {Mutex} from '../utils/Mutex.js';

import {raceWithAbort} from './WorkerActivityCoordinator.js';

async function acquireWithAbort(
  mutex: Mutex,
  signal?: AbortSignal,
): Promise<Awaited<ReturnType<Mutex['acquire']>>> {
  if (signal?.aborted) {
    throw signal.reason ?? new Error('operation aborted');
  }
  const acquirePromise = mutex.acquire();
  if (!signal) {
    return await acquirePromise;
  }
  try {
    return await raceWithAbort(acquirePromise, signal);
  } catch (err) {
    // 若在等待锁期间被中止，锁最终获取到时必须立刻释放，防止永久死锁
    void acquirePromise.then(guard => guard.dispose()).catch(() => undefined);
    throw err;
  }
}

/**
 * 按 ToolConcurrency ('exclusive' | 'page' | 'none') 协调工具执行顺序：
 * - `'none'` 直接并发放行
 * - `'page'` 对同一 pageId 串行，不同页面可并发
 * - `'exclusive'` 等待并阻塞所有页面队列与独占队列
 */
export class ConcurrencyQueue {
  private readonly exclusiveMutex = new Mutex();
  private readonly pageMutexes = new Map<string, Mutex>();
  private activePageCount = 0;
  private pageDrainWaiters: Array<() => void> = [];

  private getPageMutex(pageKey: string): Mutex {
    let mutex = this.pageMutexes.get(pageKey);
    if (!mutex) {
      mutex = new Mutex();
      this.pageMutexes.set(pageKey, mutex);
    }
    return mutex;
  }

  async run<T>(
    concurrency: ToolConcurrency | undefined,
    pageKey: string,
    fn: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    if (!concurrency || concurrency === 'none') {
      return await raceWithAbort(fn(), signal);
    }

    if (concurrency === 'exclusive') {
      const guard = await acquireWithAbort(this.exclusiveMutex, signal);
      try {
        if (this.activePageCount > 0) {
          await raceWithAbort(
            new Promise<void>(resolve => {
              this.pageDrainWaiters.push(resolve);
            }),
            signal,
          );
        }
        const task = fn();
        void task.catch(() => undefined);
        return await raceWithAbort(task, signal);
      } finally {
        guard.dispose();
      }
    }

    const exclusiveGuard = await acquireWithAbort(this.exclusiveMutex, signal);
    exclusiveGuard.dispose();

    const pageGuard = await acquireWithAbort(
      this.getPageMutex(pageKey),
      signal,
    );
    this.activePageCount += 1;
    try {
      const task = fn();
      void task.catch(() => undefined);
      return await raceWithAbort(task, signal);
    } finally {
      this.activePageCount -= 1;
      if (this.activePageCount === 0 && this.pageDrainWaiters.length > 0) {
        const waiters = this.pageDrainWaiters.splice(0);
        for (const resolve of waiters) {
          resolve();
        }
      }
      pageGuard.dispose();
    }
  }
}
