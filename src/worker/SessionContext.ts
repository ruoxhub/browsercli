/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * SessionContext — 守护进程级浏览器运行时聚合根（ADR-0008）
 *
 * 取代历史上碎片化的 ToolContextProvider + BrowserContextProvider +
 * DebuggerContextProvider + ServiceLocator + DefineToolContextFactory + getRuntime()：
 * - 持有浏览器连接、默认与隔离 BrowserContext、稳定 pageId 分配与 1:1 BrowserPage 表
 * - 持有跨页复用资产（HookTypeRegistry / PersistentHookRegistry / CodeCollector 共享缓存 /
 *   WasmAnalyzer / PageSnapshotManager /
 *   PageHealthTracker / ExtensionManager）
 * - 通过 `toToolContext(targetPage?)` 为工具执行生成绑定目标 BrowserPage 的 Context 视图
 */

import {mkdir, mkdtemp, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type {Browser, BrowserContext, Frame, Page} from 'patchright';

import {SessionConfig} from '../config/SessionConfig.js';
import {
  createBackgroundPage,
  findForegroundPage,
  type CreatedPage,
} from '../modules/browser/BackgroundPage.js';
import {
  BrowserManager,
  type BrowserManagerConfig,
  BrowserTargetInspector,
} from '../modules/browser/index.js';
import {
  normalizePageId,
  type PageSelector,
  type ResolvedPage,
} from '../modules/browser/PageIdentity.js';
import {ServiceWorkerHistory} from '../modules/browser/ServiceWorkerHistory.js';
import {ServiceWorkerMonitor} from '../modules/browser/ServiceWorkerMonitor.js';
import {CodeCollector} from '../modules/collector/CodeCollector.js';
import {ExtensionManager} from '../modules/extension/ExtensionManager.js';
import {
  HookManager,
  type PersistentHookRegistry,
} from '../modules/hook/index.js';
import {PageSnapshotManager} from '../modules/snapshot/PageSnapshotManager.js';
import {WasmAnalyzer} from '../modules/wasm/WasmAnalyzer.js';
import {WasmCollector} from '../modules/wasm/WasmCollector.js';
import {WasmRuntimeInspector} from '../modules/wasm/WasmRuntimeInspector.js';
import type {
  Context,
  Extension,
  NewPageOptions,
} from '../tools/ToolDefinition.js';
import type {
  BrowserConnectionMode,
  BrowserConnectionStatus,
} from '../types/browser.js';
import {createAppEventBusOptions, type AppEventMap} from '../types/events.js';
import {createToolError, ErrorCodes} from '../utils/errors.js';
import {EventBus} from '../utils/EventBus.js';
import {validateOutputPath} from '../utils/fsSafe.js';
import {TokenBudgetManager} from '../utils/TokenBudgetManager.js';

import {BrowserPage, type PageCollectors} from './BrowserPage.js';
import {
  ConsoleMessageCollector,
  NetworkRequestCollector,
  WsCollector,
} from './collectors.js';
import {
  BrowserConnectionController,
  getBrowserConnectionMode,
  isSameBrowserTarget,
  type BrowserConnectionAdapter,
  type BrowserConnectionAdapterFactory,
  type ConnectBrowserOptions,
  type ConnectResult,
  type DisconnectBrowserOptions,
  type SleepFn,
} from './context/BrowserConnectionController.js';
import {PageHealthTracker} from './context/PageHealthTracker.js';
import {WorkerActivityCoordinator} from './WorkerActivityCoordinator.js';

export {getBrowserConnectionMode, isSameBrowserTarget};
export type {
  BrowserConnectionAdapter,
  BrowserConnectionAdapterFactory,
  BrowserConnectionMode,
  BrowserConnectionStatus,
  ConnectBrowserOptions,
  ConnectResult,
  DisconnectBrowserOptions,
};

export interface ToolTabContext {
  url: string | null;
  title: string | null;
  tabIndex: number | null;
  pageId: string | null;
}

export interface SessionContextOptions {
  snapshotManager?: PageSnapshotManager;
  healthTracker?: PageHealthTracker;
  tokenBudgetManager?: TokenBudgetManager;
  sessionConfig?: SessionConfig;
  browserAdapterFactory?: BrowserConnectionAdapterFactory;
  autoConnectBrowser?: boolean;
  sleep?: SleepFn;
}

const MIME_TO_EXT: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpeg',
  'image/webp': '.webp',
};

export class SessionContext {
  private _browser: Browser | null = null;
  private _context: BrowserContext | null = null;
  private readonly _connection: BrowserConnectionController;
  private readonly _autoConnectBrowser: boolean;
  private readonly _sessionConfig: SessionConfig;

  private readonly _collectors: PageCollectors;
  private readonly _snapshotManager: PageSnapshotManager;
  private readonly _healthTracker: PageHealthTracker;
  private readonly _tokenBudgetManager: TokenBudgetManager;
  private readonly _isolatedContexts = new Map<string, BrowserContext>();
  private readonly workerMonitors = new Map<
    BrowserContext,
    ServiceWorkerMonitor
  >();
  private readonly workerHistory = new ServiceWorkerHistory();

  // 1:1 Page -> BrowserPage 聚合根表
  private _browserPages = new WeakMap<Page, BrowserPage>();
  private readonly _browserPagesById = new Map<string, BrowserPage>();
  private _pagesList: Page[] = [];
  /** 本会话通过 newPage 新建的页面：dispose 时只关闭这些页面，不碰接入浏览器里的用户标签页。 */
  private readonly _createdPages = new Set<Page>();
  private _selectedPage: BrowserPage | null = null;
  private foregroundProbe?: Promise<Page | undefined>;
  private lastForeground?: Page;
  private _detachedSelectedFrame: Frame | null = null;
  private _nextPageId = 1;

  // Session 级跨页复用服务（按需惰性创建）
  private _codeCollector?: CodeCollector;
  private _hookManager?: HookManager;
  private _wasmAnalyzer?: WasmAnalyzer;
  private _wasmRuntimeInspector?: WasmRuntimeInspector;
  private _wasmCollector?: WasmCollector;
  private _browserTargetInspector?: BrowserTargetInspector;
  private _extensionManager?: ExtensionManager;

  private _isDisposed = false;
  public readonly eventBus: EventBus<AppEventMap>;
  public readonly activityCoordinator = new WorkerActivityCoordinator();

  constructor(options: SessionContextOptions = {}) {
    this._snapshotManager =
      options.snapshotManager ?? new PageSnapshotManager();
    this._healthTracker = options.healthTracker ?? new PageHealthTracker();
    this._tokenBudgetManager =
      options.tokenBudgetManager ?? new TokenBudgetManager();
    this._sessionConfig =
      options.sessionConfig ?? SessionConfig.create({validate: false});
    const maxNavigationSaved = this._sessionConfig.resolved.maxNavigationSaved;
    this._collectors = {
      network: new NetworkRequestCollector(maxNavigationSaved),
      console: new ConsoleMessageCollector(maxNavigationSaved),
      ws: new WsCollector(maxNavigationSaved),
    };
    this._autoConnectBrowser = options.autoConnectBrowser === true;
    this.eventBus = new EventBus<AppEventMap>(createAppEventBusOptions());
    this._connection = new BrowserConnectionController(
      {
        activityCoordinator: this.activityCoordinator,
        isBrowserConnected: () => this.isBrowserConnected(),
        getBrowser: () => this.getBrowser(),
        getContext: () => this.getContext(),
        applyConnection: (browser, context) => {
          this.setBrowser(browser);
          if (context) {
            this.setContext(context);
          } else {
            this.clearContext();
          }
        },
        clearConnection: () => {
          this.setBrowser(null);
          this.clearContext('connection_lost');
        },
        onConnected: async () => {
          await this.init();
        },
        onReconnected: (browser, context) => {
          this.setBrowser(browser);
          const resolvedContext = context ?? browser.contexts()[0];
          if (resolvedContext) {
            this.setContext(resolvedContext);
          } else {
            this.clearContext();
          }
          void this.syncPages().catch(() => undefined);
        },
      },
      {
        adapterFactory: options.browserAdapterFactory,
        sleep: options.sleep,
      },
    );
  }

  get sessionConfig(): SessionConfig {
    return this._sessionConfig;
  }

  getTokenBudgetManager(): TokenBudgetManager {
    return this._tokenBudgetManager;
  }

  // ─── 生命周期 ────────────────────────────────────────

  async init(): Promise<void> {
    if (this._isDisposed) {
      throw new Error('SessionContext 已销毁，无法重新初始化');
    }
    await this.syncPages();
    const context = this.getContext();
    if (context) this.startCollectors(context);
    await this.listServiceWorkers();
  }

  private watchServiceWorkers(context: BrowserContext): void {
    if (
      this._isDisposed ||
      this.workerMonitors.has(context) ||
      typeof this._browser?.newBrowserCDPSession !== 'function'
    )
      return;
    const monitor = new ServiceWorkerMonitor(
      context,
      this.workerHistory,
      () => {
        this.workerMonitors.delete(context);
      },
    );
    this.workerMonitors.set(context, monitor);
  }

  async listServiceWorkers() {
    const lists = await Promise.all(
      [...this.workerMonitors.values()].map(monitor => monitor.list()),
    );
    return lists.flat();
  }

  async getServiceWorkerHistory(id: string) {
    const workers = await this.listServiceWorkers();
    if (!workers.some(worker => worker.serviceWorkerId === id))
      throw createToolError(
        ErrorCodes.NOT_FOUND,
        'Service Worker 不存在或已过期',
        {serviceWorkerId: id},
      );
    return this.workerHistory;
  }

  private clearServiceWorkers() {
    for (const monitor of this.workerMonitors.values()) monitor.dispose();
    this.workerMonitors.clear();
  }

  private startCollectors(context: BrowserContext): void {
    this.watchServiceWorkers(context);
    this._collectors.network.startContextCollection(context);
    this._collectors.console.startContextCollection(context);
    this._collectors.ws.startContextCollection(context);
  }

  private attachPageCollectors(page: Page): void {
    this._collectors.network.attachToPage(page);
    this._collectors.console.attachToPage(page);
    this._collectors.ws.attachToPage(page);
  }

  private disposeCollectors(): void {
    this._collectors.network.dispose();
    this._collectors.console.dispose();
    this._collectors.ws.dispose();
  }

  async dispose(): Promise<void> {
    if (this._isDisposed) return;
    this._isDisposed = true;
    this.clearServiceWorkers();

    const pagesToDispose = Array.from(this._browserPagesById.values());
    for (const bp of pagesToDispose) {
      await bp.dispose().catch(err => {
        console.error('[SessionContext] 释放 BrowserPage 失败:', err);
      });
    }

    this.disposeCollectors();
    // 关闭本会话新建的页面（接入已有浏览器时避免残留标签页；用户原有页面不在其中）
    for (const page of Array.from(this._createdPages)) {
      this._createdPages.delete(page);
      try {
        if (typeof page.isClosed !== 'function' || !page.isClosed()) {
          await page.close();
        }
      } catch {
        // 页面可能已被关闭
      }
    }
    for (const isoCtx of this._isolatedContexts.values()) {
      void isoCtx.close().catch(() => undefined);
    }
    this._isolatedContexts.clear();
    await this._connection.dispose().catch(err => {
      console.error('[SessionContext] 关闭浏览器连接失败:', err);
    });
  }

  // ─── Browser / BrowserContext 管理 ───────────────────

  private setBrowser(browser: Browser | null): void {
    if (this._browser === browser) return;
    this._browser = browser;
    if (browser && typeof browser.once === 'function') {
      browser.once('disconnected', () => {
        if (this._browser === browser) {
          this._browser = null;
          this.clearContext();
        }
      });
    }
  }

  getBrowser(): Browser | null {
    if (this._browser && this._browser.isConnected()) {
      return this._browser;
    }
    const adapter = this._connection.getAdapter();
    const mgrBrowser = adapter?.getBrowser();
    if (mgrBrowser && mgrBrowser.isConnected()) {
      this._browser = mgrBrowser;
      this._context = adapter?.getContext() ?? mgrBrowser.contexts()[0] ?? null;
      return mgrBrowser;
    }
    return null;
  }

  getBrowserManager(): BrowserManager | null {
    return this._connection.getAdapter() as BrowserManager | null;
  }

  private setContext(context: BrowserContext): void {
    if (this._context !== context) {
      this.resetPageIdentityState();
      this._context = context;
      this.startCollectors(context);
      return;
    }
    this._context = context;
    this.startCollectors(context);
  }

  private clearContext(
    reason: 'page_disposed' | 'connection_lost' = 'page_disposed',
  ): void {
    this.clearServiceWorkers();
    this._isolatedContexts.clear();
    this._context = null;
    this.resetPageIdentityState(reason);
  }

  getContext(): BrowserContext | null {
    if (this._context && this._browser?.isConnected()) {
      return this._context;
    }
    const browser = this.getBrowser();
    if (browser && browser.isConnected()) {
      this._context =
        this._connection.getAdapter()?.getContext() ??
        browser.contexts()[0] ??
        null;
      return this._context;
    }
    return null;
  }

  getBrowserContext(): BrowserContext | null {
    return this.getContext();
  }

  isBrowserConnected(): boolean {
    return (
      (this._browser?.isConnected() ?? false) ||
      (this._connection.getAdapter()?.isConnected() ?? false)
    );
  }

  async connectBrowser(
    config: BrowserManagerConfig = this._sessionConfig.toBrowserManagerConfig(),
    options?: ConnectBrowserOptions,
  ): Promise<ConnectResult> {
    const result = await this._connection.connect(config, options);
    // 远程自动连接可能早于 CLI 的 viewport 补丁，复用连接时按页面实际尺寸同步。
    if (result.mode !== 'launch' && config.viewport) {
      const page = this.getSelectedPage();
      const current = page?.viewportSize();
      const {width, height} = config.viewport;
      if (page && (current?.width !== width || current.height !== height)) {
        await page.setViewportSize(config.viewport);
      }
    }
    return result;
  }

  async disconnectBrowser(options?: DisconnectBrowserOptions): Promise<void> {
    await this._connection.disconnect(options);
  }

  getBrowserConnectionStatus(
    fallbackConfig: BrowserManagerConfig = this._sessionConfig.toBrowserManagerConfig(),
  ): BrowserConnectionStatus {
    return this._connection.getStatus(fallbackConfig);
  }

  isConnectingTarget(config: BrowserManagerConfig): boolean {
    return this._connection.isConnectingTarget(config);
  }

  async ensureConnectedBrowser(): Promise<Browser | null> {
    if (this.isBrowserConnected()) {
      return this.getBrowser();
    }
    const activeAdapter = this._connection.getAdapter();
    if (!activeAdapter && !this._autoConnectBrowser) {
      return null;
    }
    try {
      await this._connection.connect(
        activeAdapter?.getConfig() ??
          this._sessionConfig.toBrowserManagerConfig(),
        {allowActiveTools: true},
      );
      return this.getBrowser();
    } catch {
      return null;
    }
  }

  async isCollectorRunning(): Promise<boolean> {
    return this.getContext() !== null;
  }

  // ─── BrowserPage 聚合根管理 ─────────────────────────

  getOrCreateBrowserPage(page: Page): BrowserPage {
    let bp = this._browserPages.get(page);
    if (!bp) {
      const pageId = String(this._nextPageId++);
      bp = new BrowserPage(pageId, page, {
        collectors: this._collectors,
        snapshotManager: this._snapshotManager,
        healthTracker: this._healthTracker,
      });
      this._browserPages.set(page, bp);
    }
    this._browserPagesById.set(bp.id, bp);
    return bp;
  }

  getSelectedBrowserPage(): BrowserPage | null {
    return this._selectedPage;
  }

  getBrowserPageById(pageId: string): BrowserPage | undefined {
    this.getPages();
    return this._browserPagesById.get(normalizePageId(pageId));
  }

  resolveBrowserPage(selector?: PageSelector): BrowserPage {
    const resolved = this.resolvePage(selector ?? {fallbackToSelected: true});
    return this.getOrCreateBrowserPage(resolved.page);
  }

  /**
   * 只读探针：检查受管 BrowserPage 中是否有已启用且处于断点暂停态的调试器。
   * 不触发任何懒加载 CDP Debugger 会话。
   */
  hasPausedDebugger(): boolean {
    for (const bp of this._browserPagesById.values()) {
      if (bp.getExistingDebugger()?.isPaused() === true) {
        return true;
      }
    }
    return false;
  }

  /**
   * 只读探针：检查受管 BrowserPage 中是否存在运行中的录屏会话。
   */
  hasActiveScreenRecording(): boolean {
    for (const bp of this._browserPagesById.values()) {
      if (bp.hasActiveScreenRecording()) {
        return true;
      }
    }
    return false;
  }

  getPages(): Page[] {
    if (this._context) {
      const seen = new Set<Page>();
      const collected: Page[] = [];
      for (const page of this._context.pages()) {
        if (!seen.has(page)) {
          seen.add(page);
          collected.push(page);
        }
      }
      for (const isoCtx of this._isolatedContexts.values()) {
        for (const page of isoCtx.pages()) {
          if (!seen.has(page)) {
            seen.add(page);
            collected.push(page);
          }
        }
      }
      return this.reconcilePages(collected);
    }
    return this.reconcilePages(this._pagesList);
  }

  async syncPages(): Promise<Page[]> {
    const context = this._context;
    if (context) {
      const pages = this.getPages();
      if (this._selectedPage || !pages.length) return pages;
      // 并发工具共用同一次探测，避免相互干扰焦点模拟。
      const probe = (this.foregroundProbe ??= findForegroundPage(pages));
      const page = await probe;
      if (this.foregroundProbe === probe) this.foregroundProbe = undefined;
      // 探测期间可能切换连接、显式选页或关页，不能覆盖更新的选择。
      if (
        this._context === context &&
        !this._selectedPage &&
        page &&
        !page.isClosed()
      ) {
        this.setSelectedPage(page);
        this._connection.getAdapter()?.setCurrentPage(page);
      }
      return this.getPages();
    }
    const browser = this.getBrowser();
    if (browser) {
      return this.reconcilePages(
        browser.contexts().flatMap(ctx => ctx.pages()),
      );
    }
    return this.reconcilePages(this._pagesList);
  }

  setPages(pages: Page[]): void {
    this.reconcilePages(pages);
  }

  getPageId(page: Page): string {
    const pages = this.getPages();
    if (!pages.includes(page)) {
      throw new Error('页面不属于当前 BrowserContext，请重新调用 list_pages');
    }
    return this.getOrCreateBrowserPage(page).id;
  }

  resolvePage(selector: PageSelector): ResolvedPage {
    const pages = this.getPages();
    let pageById: Page | undefined;
    let pageByIdx: Page | undefined;

    if (selector.pageId !== undefined) {
      const normalizedId = normalizePageId(selector.pageId);
      pageById = this._browserPagesById.get(normalizedId)?.rawPage;
      if (!pageById) {
        const state = this.wasIssuedPageId(normalizedId) ? '已失效' : '未知';
        throw new Error(
          `${state}页面 ID ${selector.pageId}，请重新调用 list_pages`,
        );
      }
    }

    if (selector.pageIdx !== undefined) {
      if (!Number.isInteger(selector.pageIdx) || selector.pageIdx < 0) {
        throw new Error(`页面索引 ${selector.pageIdx} 必须是非负整数`);
      }
      pageByIdx = pages[selector.pageIdx];
      if (!pageByIdx) {
        throw new Error(
          `页面索引 ${selector.pageIdx} 超出范围（共 ${pages.length} 个页面）`,
        );
      }
    }

    if (pageById && pageByIdx && pageById !== pageByIdx) {
      throw new Error(
        `pageId ${selector.pageId} 与 pageIdx ${selector.pageIdx} 指向不同页面`,
      );
    }

    let page = pageById ?? pageByIdx;
    if (!page) {
      if (!selector.fallbackToSelected) {
        throw new Error('未提供 pageId 或 pageIdx');
      }
      page = this._selectedPage?.rawPage ?? undefined;
      if (!page) {
        throw new Error('当前没有选中的页面，请先调用 new_page 或 select_page');
      }
    }

    const pageIdx = pages.indexOf(page);
    if (pageIdx < 0) {
      throw new Error('当前没有选中的页面，请先调用 new_page 或 select_page');
    }
    return {page, pageId: this.getOrCreateBrowserPage(page).id, pageIdx};
  }

  getPageByIdx(idx: number): Page {
    return this.resolvePage({pageIdx: idx}).page;
  }

  getSelectedPage(): Page | null {
    return this._selectedPage?.rawPage ?? null;
  }

  setSelectedPage(page: Page | null): void {
    if (!page) {
      this._selectedPage = null;
      return;
    }
    const bp = this.getOrCreateBrowserPage(page);
    bp.selectFrame(
      typeof page.mainFrame === 'function' ? page.mainFrame() : null,
    );
    this._selectedPage = bp;
    this._detachedSelectedFrame = null;
  }

  selectPage(page: Page): void {
    const bp = this.getOrCreateBrowserPage(page);
    bp.selectFrame(
      typeof page.mainFrame === 'function' ? page.mainFrame() : null,
    );
    bp.attachDialogListener();
    bp.updateTimeouts();
    bp.ensureFocusEmulation();
    this._selectedPage = bp;
    this._detachedSelectedFrame = null;
    this._connection.getAdapter()?.setCurrentPage(page);
  }

  async bringPageToFront(page: Page): Promise<void> {
    await this.getOrCreateBrowserPage(page).bringToFront();
    this.lastForeground = page;
  }

  async getActivePage(): Promise<Page> {
    if (this._selectedPage && !this._selectedPage.isClosed()) {
      return this._selectedPage.rawPage;
    }
    await this.syncPages();
    const activePage = this.getSelectedPage();
    if (activePage) return activePage;
    throw new Error('没有可用的页面');
  }

  async getActiveBrowserPage(): Promise<BrowserPage> {
    const page = await this.getActivePage();
    return this.getOrCreateBrowserPage(page);
  }

  getSelectedPageIndex(): number | null {
    const page = this.getSelectedPage();
    if (!page) return null;
    const index = this.getPages().indexOf(page);
    return index >= 0 ? index : null;
  }

  getContextMeta(): ToolTabContext {
    const page = this.getSelectedPage();
    const pages = this.getPages();
    const tabIndex = page ? pages.indexOf(page) : null;
    const pageId =
      page && tabIndex !== null && tabIndex >= 0 ? this.getPageId(page) : null;
    return {
      url: page?.url() ?? null,
      title: null,
      tabIndex,
      pageId,
    };
  }

  getContextMetaForPage(bp: BrowserPage): ToolTabContext {
    const page = bp.rawPage;
    const pages = this.getPages();
    const idx = pages.indexOf(page);
    return {
      url: typeof page.url === 'function' ? page.url() : null,
      title: null,
      tabIndex: idx >= 0 ? idx : null,
      pageId: bp.id,
    };
  }

  async newPage(options?: NewPageOptions): Promise<Page> {
    return (await this.createPage(options)).page;
  }

  private async createPage(options?: NewPageOptions): Promise<CreatedPage> {
    if (!this._context) throw new Error('BrowserContext 未初始化');

    let targetContext = this._context;
    if (options?.isolatedContext) {
      let isoCtx = this._isolatedContexts.get(options.isolatedContext);
      if (!isoCtx) {
        const browser = this.getBrowser();
        if (!browser || typeof browser.newContext !== 'function') {
          throw new Error(
            '当前浏览器实例不支持创建隔离上下文 (isolatedContext)',
          );
        }
        isoCtx = await browser.newContext();
        this._isolatedContexts.set(options.isolatedContext, isoCtx);
        isoCtx.once?.('close', () => {
          if (this._isolatedContexts.get(options.isolatedContext) === isoCtx)
            this._isolatedContexts.delete(options.isolatedContext);
        });
        this.watchServiceWorkers(isoCtx);
      }
      targetContext = isoCtx;
    }

    const created = options?.background
      ? await createBackgroundPage(
          targetContext,
          this.getPages(),
          this.lastForeground,
        )
      : {page: await targetContext.newPage()};
    const {page} = created;
    if (!options?.background || created.backgroundMode === 'firstPage')
      this.lastForeground = page;
    this._createdPages.add(page);
    if (typeof page.once === 'function') {
      page.once('close', () => {
        this._createdPages.delete(page);
      });
    }
    this.getPages();
    if (!options?.background || !this._selectedPage) {
      this.selectPage(page);
    }
    this.attachPageCollectors(page);
    return created;
  }

  async closePage(pageIdxOrSelector: number | PageSelector): Promise<void> {
    const pages = this.getPages();
    if (pages.length <= 1) {
      throw new Error(
        'The last open page cannot be closed. It is fine to keep it open.',
      );
    }
    const resolved =
      typeof pageIdxOrSelector === 'number'
        ? this.resolvePage({pageIdx: pageIdxOrSelector})
        : this.resolvePage(pageIdxOrSelector);

    const bp = this._browserPages.get(resolved.page);
    if (bp) {
      await bp.dispose().catch(() => undefined);
      this._browserPagesById.delete(bp.id);
    }
    await resolved.page.close();
    await this.syncPages();
  }

  // ─── Collectors ─────────────────────────────────────

  get healthTracker(): PageHealthTracker {
    return this._healthTracker;
  }

  getBrowserTargetInspector(): BrowserTargetInspector {
    this._browserTargetInspector ??= new BrowserTargetInspector(() =>
      this.getBrowser(),
    );
    return this._browserTargetInspector;
  }

  get collector(): CodeCollector {
    return this.getCodeCollector();
  }

  getCodeCollector(): CodeCollector {
    if (this._codeCollector) return this._codeCollector;
    const mgr =
      this.getBrowserManager() ??
      new BrowserManager(this._sessionConfig.toBrowserManagerConfig());
    const config = {
      timeout: 30000,
      maxCollectedUrls: 10000,
      maxFilesPerCollect: 200,
      maxTotalContentSize: 512 * 1024,
      maxSingleFileSize: 200 * 1024,
    };
    this._codeCollector = new CodeCollector(config, mgr);
    return this._codeCollector;
  }

  get hookManager(): HookManager {
    return this.getHookManager();
  }

  getHookManager(): HookManager {
    return (this._hookManager ??= new HookManager());
  }

  getPersistentHookRegistry(): PersistentHookRegistry {
    return this.getHookManager().getPersistentHookRegistry();
  }

  getWasmAnalyzer(): WasmAnalyzer {
    return (this._wasmAnalyzer ??= new WasmAnalyzer());
  }

  getWasmRuntimeInspector(): WasmRuntimeInspector {
    return (this._wasmRuntimeInspector ??= new WasmRuntimeInspector());
  }

  getWasmCollector(): WasmCollector {
    return (this._wasmCollector ??= new WasmCollector(
      () => this.getActivePage(),
      this.getWasmAnalyzer(),
      this.getWasmRuntimeInspector(),
    ));
  }

  getExtensionManager(): ExtensionManager {
    return (this._extensionManager ??= new ExtensionManager({
      getBrowser: () => this.getBrowser(),
      getSelectedPage: () => this.getSelectedPage(),
    }));
  }

  async installExtension(filePath: string): Promise<string> {
    return this.getExtensionManager().installExtension(filePath);
  }

  async uninstallExtension(id: string): Promise<void> {
    return this.getExtensionManager().uninstallExtension(id);
  }

  async listExtensions(): Promise<Map<string, Extension>> {
    return this.getExtensionManager().listExtensions();
  }

  async getExtension(id: string): Promise<Extension | undefined> {
    return this.getExtensionManager().getExtension(id);
  }

  async triggerExtensionAction(id: string): Promise<void> {
    return this.getExtensionManager().triggerExtensionAction(id);
  }

  // ─── Context 视图构造 ────────────────────────────────

  toToolContext(targetPage?: BrowserPage): Context {
    return {
      getBrowserTargetInspector: () => this.getBrowserTargetInspector(),
      listServiceWorkers: () => this.listServiceWorkers(),
      getSelectedPage: () => targetPage?.rawPage ?? this.getSelectedPage(),
      getBrowserContext: () => this.getContext(),
      getPersistentHookRegistry: () => this.getPersistentHookRegistry(),
      getPageId: page => this.getPageId(page),
      resolvePage: selector => this.resolvePage(selector),
      newPage: options => this.createPage(options),
      closePage: async (pageIdx: number) => {
        await this.closePage(pageIdx);
      },
      closePageBySelector: async selector => {
        await this.closePage(selector);
      },
      selectPage: page => this.selectPage(page),
      bringPageToFront: page => this.bringPageToFront(page),
      getPages: () => this.getPages(),
      isBrowserConnected: () => this.isBrowserConnected(),
      saveTemporaryFile: async (data, mimeType) => {
        const ext = MIME_TO_EXT[mimeType] ?? '.bin';
        const dir = await mkdtemp(path.join(os.tmpdir(), 'browsercli-'));
        const filename = path.join(dir, `artifact${ext}`);
        await writeFile(filename, data);
        return {filename};
      },
      saveFile: async (data, filename) => {
        const resolved = validateOutputPath(filename);
        await mkdir(path.dirname(resolved), {recursive: true});
        await writeFile(resolved, data);
        return {filename: resolved};
      },
      ensureExtension: async <Extension extends `.${string}`>(
        filePath: string,
        extension: Extension,
      ): Promise<`${string}${Extension}`> => {
        const resolved = validateOutputPath(filePath);
        const currentExtension = path.extname(resolved);
        return `${resolved.slice(
          0,
          resolved.length - currentExtension.length,
        )}${extension}`;
      },
      getScreencastFps: () => this.sessionConfig.getScreencastFps(),
      installExtension: filePath => this.installExtension(filePath),
      uninstallExtension: id => this.uninstallExtension(id),
      listExtensions: () => this.listExtensions(),
      getExtension: id => this.getExtension(id),
      triggerExtensionAction: id => this.triggerExtensionAction(id),
      getBrowserManager: () => this.getBrowserManager(),
      getCodeCollector: () => this.getCodeCollector(),
      getHookManager: () => this.getHookManager(),
      isCollectorRunning: () => this.isCollectorRunning(),
      getWasmCollector: () => this.getWasmCollector(),
    };
  }

  // ─── 内部页表同步 ────────────────────────────────────

  private reconcilePages(pages: Page[]): Page[] {
    const activePages = pages.filter(page => {
      try {
        return typeof page.isClosed === 'function' ? !page.isClosed() : true;
      } catch {
        return false;
      }
    });
    const activeSet = new Set(activePages);
    if (this.lastForeground && !activeSet.has(this.lastForeground))
      this.lastForeground = undefined;

    for (const page of activePages) {
      this.getOrCreateBrowserPage(page);
    }

    for (const [pageId, bp] of this._browserPagesById) {
      if (!activeSet.has(bp.rawPage)) {
        this._browserPagesById.delete(pageId);
        void bp.dispose().catch(() => undefined);
      }
    }

    this._pagesList = activePages;

    if (!this._selectedPage || !activeSet.has(this._selectedPage.rawPage)) {
      const adapter = this._connection.getAdapter();
      const current = adapter?.getCurrentPage();
      // 接入已有浏览器且有多个候选时，留给 syncPages 异步识别前台页。
      if (current && activeSet.has(current)) {
        this.setSelectedPage(current);
      } else if (
        activePages.length > 1 &&
        adapter &&
        getBrowserConnectionMode(adapter.getConfig()) !== 'launch'
      ) {
        this.setSelectedPage(null);
      } else {
        this.setSelectedPage(activePages[0] ?? null);
      }
    }
    return this._pagesList;
  }

  private wasIssuedPageId(pageId: string): boolean {
    const normalized = normalizePageId(pageId);
    if (!/^\d+$/.test(normalized)) return false;
    const value = Number(normalized);
    return value >= 1 && value < this._nextPageId;
  }

  private resetPageIdentityState(
    reason: 'page_disposed' | 'connection_lost' = 'page_disposed',
  ): void {
    for (const bp of this._browserPagesById.values()) {
      void bp.dispose(reason).catch(() => undefined);
    }
    this._browserPages = new WeakMap();
    this._browserPagesById.clear();
    this._pagesList = [];
    this.foregroundProbe = undefined;
    this.lastForeground = undefined;
    this._selectedPage = null;
  }
}
