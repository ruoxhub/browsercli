/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

export interface IdleTimeoutControllerOptions {
  timeoutMs: number;
  isBusy: () => boolean;
  onIdle: () => void | Promise<void>;
}

const MAX_TIMEOUT_MS = 2_147_483_647;

/**
 * DaemonSession 空闲超时控制器：
 * - `timeoutMs === 0` 时禁用；
 * - IPC 请求到达调用 `touch()` 重置计时；
 * - 配置热重载调用 `updateTimeout()` 立即生效（含 `0 <-> >0`）；
 * - 到期时若 `isBusy()` 为真则顺延一个完整周期，否则仅触发一次 `onIdle()`。
 */
export class IdleTimeoutController {
  private timeoutMs: number;
  private readonly isBusy: () => boolean;
  private readonly onIdle: () => void | Promise<void>;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private started = false;
  private triggered = false;
  private disposed = false;

  constructor(options: IdleTimeoutControllerOptions) {
    this.timeoutMs = normalizeTimeoutMs(options.timeoutMs);
    this.isBusy = options.isBusy;
    this.onIdle = options.onIdle;
  }

  start(): void {
    if (this.disposed || this.triggered) return;
    this.started = true;
    this.schedule();
  }

  touch(): void {
    if (!this.started || this.disposed || this.triggered) return;
    this.schedule();
  }

  updateTimeout(nextTimeoutMs: number): void {
    if (this.disposed || this.triggered) return;
    this.timeoutMs = normalizeTimeoutMs(nextTimeoutMs);
    if (!this.started) return;
    if (this.timeoutMs === 0) {
      this.clearTimer();
      return;
    }
    this.schedule();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.clearTimer();
  }

  private schedule(remainingMs = this.timeoutMs): void {
    this.clearTimer();
    if (remainingMs <= 0 || this.disposed || this.triggered) return;
    const delay = Math.min(remainingMs, MAX_TIMEOUT_MS);
    const nextRemaining = remainingMs - delay;
    const handle = setTimeout(() => {
      this.timer = undefined;
      if (this.disposed || this.triggered) return;
      if (nextRemaining > 0) {
        this.schedule(nextRemaining);
        return;
      }
      if (this.checkBusy()) {
        this.schedule(this.timeoutMs);
        return;
      }
      this.triggered = true;
      void Promise.resolve(this.onIdle()).catch(() => undefined);
    }, delay);
    handle.unref?.();
    this.timer = handle;
  }

  private checkBusy(): boolean {
    try {
      return this.isBusy();
    } catch {
      // 保守策略：探针异常时视为忙碌并顺延周期，避免定时器回调未捕获异常导致进程崩溃
      return true;
    }
  }

  private clearTimer(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }
}

function normalizeTimeoutMs(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.trunc(value);
}
