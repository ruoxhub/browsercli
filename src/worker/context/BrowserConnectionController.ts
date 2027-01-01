/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * BrowserConnectionController — SessionContext 私有浏览器连接状态机。
 *
 * 收口连接模式判定、同目标去重、指数退避重试、活跃适配器生命周期与断连清理；
 * 外部调用方统一经由 SessionContext 访问，不直接触碰连接内部状态或 BrowserManager 构造细节。
 */

import type {Browser, BrowserContext, Page} from 'patchright';

import {
  BrowserManager,
  type BrowserManagerConfig,
} from '../../modules/browser/index.js';
import type {
  BrowserConnectionMode,
  BrowserConnectionStatus,
} from '../../types/browser.js';
import type {WorkerActivityCoordinator} from '../WorkerActivityCoordinator.js';

export interface ConnectResult {
  connected: boolean;
  mode: Exclude<BrowserConnectionMode, 'disconnected'>;
}

export interface ConnectBrowserOptions {
  maxRetries?: number;
  initialDelayMs?: number;
  force?: boolean;
}

export interface InternalConnectOptions extends ConnectBrowserOptions {
  allowActiveTools?: boolean;
}

export interface DisconnectBrowserOptions {
  force?: boolean;
}

export interface BrowserConnectionAdapter {
  ensureBrowser(): Promise<Browser>;
  getBrowser(): Browser | null;
  getContext(): BrowserContext | null;
  getConfig(): BrowserManagerConfig;
  getCurrentPage(): Page | null;
  setCurrentPage(page: Page | null): void;
  isConnected(): boolean;
  close(): Promise<void>;
  onDisconnected?: () => void;
  onReconnected?: (browser: Browser, context?: BrowserContext) => void;
}

export type BrowserConnectionAdapterFactory = (
  config: BrowserManagerConfig,
) => BrowserConnectionAdapter;

export type SleepFn = (ms: number) => Promise<void>;

export interface BrowserConnectionControllerHost {
  readonly activityCoordinator: WorkerActivityCoordinator;
  isBrowserConnected(): boolean;
  getBrowser(): Browser | null;
  getContext(): BrowserContext | null;
  applyConnection(browser: Browser, context: BrowserContext | null): void;
  clearConnection(): void;
  onConnected(): Promise<void>;
  onReconnected(browser: Browser, context?: BrowserContext): void;
}

export interface BrowserConnectionControllerOptions {
  adapterFactory?: BrowserConnectionAdapterFactory;
  sleep?: SleepFn;
}

const defaultAdapterFactory: BrowserConnectionAdapterFactory = config =>
  new BrowserManager(config);

const defaultSleep: SleepFn = ms =>
  new Promise(resolve => setTimeout(resolve, ms));

/**
 * 连接方式判定。
 */
export function getBrowserConnectionMode(
  config: BrowserManagerConfig,
): Exclude<BrowserConnectionMode, 'disconnected'> {
  if (
    config.wsEndpoint ||
    config.remoteDebuggingUrl?.startsWith('ws://') ||
    config.remoteDebuggingUrl?.startsWith('wss://')
  ) {
    return 'ws-endpoint';
  }
  if (config.browserURL || config.remoteDebuggingUrl || config.autoConnect) {
    return 'attach';
  }
  return 'launch';
}

export function isSameBrowserTarget(
  a: BrowserManagerConfig,
  b: BrowserManagerConfig,
): boolean {
  if (
    getBrowserConnectionMode(a) !== getBrowserConnectionMode(b) ||
    Boolean(a.isolated) !== Boolean(b.isolated)
  ) {
    return false;
  }
  const mode = getBrowserConnectionMode(a);
  if (mode === 'ws-endpoint') {
    return (
      (a.wsEndpoint ?? '') === (b.wsEndpoint ?? '') &&
      (a.remoteDebuggingUrl ?? '') === (b.remoteDebuggingUrl ?? '')
    );
  }
  if (mode === 'attach') {
    return (
      (a.browserURL ?? '') === (b.browserURL ?? '') &&
      (a.remoteDebuggingUrl ?? '') === (b.remoteDebuggingUrl ?? '') &&
      a.remoteDebuggingPort === b.remoteDebuggingPort &&
      Boolean(a.autoConnect) === Boolean(b.autoConnect) &&
      (a.userDataDir ?? '') === (b.userDataDir ?? '')
    );
  }
  return (
    a.channel === b.channel &&
    (a.executablePath ?? '') === (b.executablePath ?? '') &&
    (a.browserPath ?? '') === (b.browserPath ?? '') &&
    (a.userDataDir ?? '') === (b.userDataDir ?? '') &&
    Boolean(a.headless) === Boolean(b.headless) &&
    Boolean(a.cloak) === Boolean(b.cloak)
  );
}

export class BrowserConnectionController {
  private readonly _adapterFactory: BrowserConnectionAdapterFactory;
  private readonly _sleep: SleepFn;
  private _adapter: BrowserConnectionAdapter | null = null;
  private _inFlightTarget: BrowserManagerConfig | null = null;
  private _inFlightPromise: Promise<ConnectResult> | null = null;

  constructor(
    private readonly _host: BrowserConnectionControllerHost,
    options: BrowserConnectionControllerOptions = {},
  ) {
    this._adapterFactory = options.adapterFactory ?? defaultAdapterFactory;
    this._sleep = options.sleep ?? defaultSleep;
  }

  getAdapter(): BrowserConnectionAdapter | null {
    return this._adapter;
  }

  isConnectingTarget(config: BrowserManagerConfig): boolean {
    return (
      this._inFlightTarget !== null &&
      isSameBrowserTarget(this._inFlightTarget, config)
    );
  }

  getStatus(fallbackConfig: BrowserManagerConfig): BrowserConnectionStatus {
    try {
      if (!this._host.isBrowserConnected()) {
        return {connected: false, mode: 'disconnected', pages: 0};
      }
      const activeConfig = this._adapter?.getConfig() ?? fallbackConfig;
      return {
        connected: true,
        mode: getBrowserConnectionMode(activeConfig),
        pages: this._host.getContext()?.pages().length ?? 0,
      };
    } catch {
      return {connected: false, mode: 'disconnected', pages: 0};
    }
  }

  async connect(
    config: BrowserManagerConfig,
    options: InternalConnectOptions = {},
  ): Promise<ConnectResult> {
    const mode = getBrowserConnectionMode(config);

    // 幂等复用保护：连接健康、未强制重连且目标一致时直接复用，避免掐断 WebSocket 引发 Chrome 重复弹窗
    if (!options.force) {
      if (this._host.isBrowserConnected()) {
        const existingBrowser = this._host.getBrowser();
        if (
          existingBrowser &&
          (typeof existingBrowser.isConnected !== 'function' ||
            existingBrowser.isConnected())
        ) {
          const activeConfig = this._adapter?.getConfig();
          if (!activeConfig || isSameBrowserTarget(activeConfig, config)) {
            return {
              connected: true,
              mode: getBrowserConnectionMode(activeConfig ?? config),
            };
          }
        }
      }

      // 并发去重：同目标连接正在进行中时共享 Promise，避免并发锁竞争产生 WORKER_BUSY
      if (
        this._inFlightPromise &&
        this._inFlightTarget &&
        isSameBrowserTarget(this._inFlightTarget, config)
      ) {
        return await this._inFlightPromise;
      }
    }

    // 远程连接默认单次尝试，避免快速重试风暴导致外部 Chrome 反复弹出调试授权框
    const isRemote = mode === 'ws-endpoint' || mode === 'attach';
    const maxRetries = options.maxRetries ?? (isRemote ? 1 : 3);
    const initialDelayMs = options.initialDelayMs ?? 200;

    const connectPromise = (async (): Promise<ConnectResult> => {
      try {
        return await this._host.activityCoordinator.runBrowserOperation(
          'connect',
          async () => {
            let lastError: unknown;
            for (let attempt = 0; attempt < maxRetries; attempt++) {
              try {
                const previousAdapter = this._adapter;
                if (previousAdapter) {
                  try {
                    await previousAdapter.close();
                  } catch (err) {
                    throw new Error(
                      'Failed to tear down the previous browser before reconnecting',
                      {cause: err},
                    );
                  }
                  this._adapter = null;
                }
                this._host.clearConnection();

                const adapter = this._adapterFactory(config);
                const browser = await adapter
                  .ensureBrowser()
                  .catch(async (err: unknown) => {
                    await adapter.close().catch(() => undefined);
                    throw err;
                  });
                const context =
                  adapter.getContext() ?? browser.contexts()[0] ?? null;

                this.bindAdapter(adapter);
                this._host.applyConnection(browser, context);
                await this._host.onConnected();

                return {
                  connected: true,
                  mode: getBrowserConnectionMode(config),
                };
              } catch (err) {
                lastError = err;
                if (attempt < maxRetries - 1) {
                  const delay = initialDelayMs * Math.pow(2, attempt);
                  await this._sleep(delay);
                }
              }
            }
            throw lastError;
          },
          {allowActiveTools: options.allowActiveTools === true},
        );
      } finally {
        if (this._inFlightPromise === connectPromise) {
          this._inFlightPromise = null;
          this._inFlightTarget = null;
        }
      }
    })();

    this._inFlightPromise = connectPromise;
    this._inFlightTarget = config;
    return await connectPromise;
  }

  async disconnect(options: DisconnectBrowserOptions = {}): Promise<void> {
    await this._host.activityCoordinator.runBrowserOperation(
      'disconnect',
      async () => {
        this._inFlightPromise = null;
        this._inFlightTarget = null;
        const adapter = this._adapter;
        if (adapter) {
          await adapter.close();
          this._adapter = null;
        }
        this._host.clearConnection();
      },
      {allowActiveTools: options.force === true},
    );
  }

  async dispose(): Promise<void> {
    this._inFlightPromise = null;
    this._inFlightTarget = null;
    const adapter = this._adapter;
    this._adapter = null;
    this._host.clearConnection();
    if (adapter) {
      await adapter.close();
    }
  }

  private bindAdapter(adapter: BrowserConnectionAdapter): void {
    this._adapter = adapter;
    adapter.onDisconnected = () => {
      if (this._adapter !== adapter) return;
      this._host.clearConnection();
    };
    adapter.onReconnected = (browser, context) => {
      if (this._adapter !== adapter) return;
      this._host.onReconnected(browser, context);
    };
  }
}
