/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';

export const DEFAULT_SOCKET_WATCHDOG_INTERVAL_MS = 1000;

export interface SocketWatchdogOptions {
  socketPath: string;
  intervalMs?: number;
  platform?: NodeJS.Platform;
  onSocketGone: () => void | Promise<void>;
}

interface SocketIdentity {
  dev: number;
  ino: number;
}

/**
 * POSIX Unix Socket 自愈巡检器：
 * - Windows 命名管道平台直接跳过（no-op）；
 * - POSIX 启动时记录 socket 的 `(dev, ino)`，定时复查路径是否存在、
 *   仍为 socket 且 `(dev, ino)` 未变化；
 * - 任一不匹配时停止巡检并仅触发一次 `onSocketGone()`。
 */
export class SocketWatchdog {
  private readonly socketPath: string;
  private readonly intervalMs: number;
  private readonly platform: NodeJS.Platform;
  private readonly onSocketGone: () => void | Promise<void>;
  private initial: SocketIdentity | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private started = false;
  private triggered = false;
  private disposed = false;

  constructor(options: SocketWatchdogOptions) {
    this.socketPath = options.socketPath;
    const rawInterval = options.intervalMs;
    this.intervalMs =
      rawInterval !== undefined && Number.isFinite(rawInterval)
        ? Math.max(1, Math.trunc(rawInterval))
        : DEFAULT_SOCKET_WATCHDOG_INTERVAL_MS;
    this.platform = options.platform ?? process.platform;
    this.onSocketGone = options.onSocketGone;
  }

  async start(): Promise<void> {
    if (this.disposed || this.started || this.triggered) return;
    if (this.platform === 'win32') return;
    this.started = true;

    const identity = await this.probeIdentity();
    if (this.disposed || this.triggered) return;
    if (!identity) {
      this.triggerGone();
      return;
    }
    this.initial = identity;
    this.scheduleNextPoll();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearTimer();
  }

  private scheduleNextPoll(): void {
    this.clearTimer();
    if (this.disposed || this.triggered) return;
    const handle = setTimeout(() => {
      this.timer = undefined;
      void this.poll();
    }, this.intervalMs);
    handle.unref?.();
    this.timer = handle;
  }

  private async poll(): Promise<void> {
    if (this.disposed || this.triggered || !this.initial) return;
    const current = await this.probeIdentity();
    if (this.disposed || this.triggered) return;
    if (
      !current ||
      current.dev !== this.initial.dev ||
      current.ino !== this.initial.ino
    ) {
      this.triggerGone();
      return;
    }
    this.scheduleNextPoll();
  }

  private async probeIdentity(): Promise<SocketIdentity | undefined> {
    try {
      const st = await fs.promises.stat(this.socketPath);
      if (!st.isSocket()) return undefined;
      return {dev: st.dev, ino: st.ino};
    } catch {
      return undefined;
    }
  }

  private triggerGone(): void {
    if (this.disposed || this.triggered) return;
    this.triggered = true;
    this.clearTimer();
    void Promise.resolve(this.onSocketGone()).catch(() => undefined);
  }

  private clearTimer(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }
}
