/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import {GRACEFUL_SHUTDOWN_TIMEOUT_MS} from '../ipc/socketConnection.js';
import {withTimeout} from '../utils/withTimeout.js';

interface ShutdownDependencies {
  contextProvider: {dispose(): void | Promise<void>};
  beforeDispose?: () => Promise<void>;
  exit?: (code: number) => never;
  timeoutMs?: number;
}

/**
 * 创建带本地状态的优雅关闭处理器，避免入口文件持有关闭细节。
 */
export function createGracefulShutdown({
  contextProvider,
  beforeDispose,
  exit = process.exit,
  timeoutMs = GRACEFUL_SHUTDOWN_TIMEOUT_MS,
}: ShutdownDependencies): (signal: string) => Promise<void> {
  let shutdown: Promise<void> | undefined;

  async function cleanup(): Promise<void> {
    try {
      await beforeDispose?.();
    } finally {
      await contextProvider.dispose();
    }
  }

  async function run(signal: string): Promise<void> {
    console.log(`[Worker] 收到 ${signal}，开始优雅关闭...`);

    try {
      await withTimeout(cleanup(), timeoutMs, '释放 DaemonSession 超时');
    } catch (err) {
      console.error('[Worker] 释放 DaemonSession 失败:', err);
    }

    console.log('[Worker] 已关闭');
    exit(0);
  }

  return signal => (shutdown ??= run(signal));
}
