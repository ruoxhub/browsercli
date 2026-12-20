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

import type {
  Browser,
  BrowserContext,
  ConsoleMessage,
  Dialog,
  Frame,
  Page,
} from 'patchright';

import {SessionConfig} from '../config/SessionConfig.js';
import type {EmulateOptions} from '../modules/browser/EmulationManager.js';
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
import type {
  WaitForEventsOptions,
  WaitForEventsResult,
} from '../modules/browser/WaitForHelper.js';
import {CodeCollector} from '../modules/collector/CodeCollector.js';
import type {DebuggerManager} from '../modules/debugger/DebuggerManager.js';
import type {
  Logpoint,
  LogpointOptions,
} from '../modules/debugger/LogpointManager.js';
import {ExtensionManager} from '../modules/extension/ExtensionManager.js';
import {
  HookManager,
  type PersistentHookRegistry,
} from '../modules/hook/index.js';
import {NetworkModule} from '../modules/network/index.js';
import type {
  NetworkMockFilter,
  NetworkMockInput,
  NetworkOverride,
} from '../modules/network/NetworkMockManager.js';
import type {
  RequestInitiator,
  WebSocketData,
} from '../modules/network/NetworkTypes.js';
import {PageSnapshotManager} from '../modules/snapshot/PageSnapshotManager.js';
import {WasmAnalyzer} from '../modules/wasm/WasmAnalyzer.js';
import {WasmCollector} from '../modules/wasm/WasmCollector.js';
import {WasmRuntimeInspector} from '../modules/wasm/WasmRuntimeInspector.js';
import type {HTTPRequest} from '../third_party/index.js';
import type {
  Context,
  Extension,
  NewPageOptions,
} from '../tools/ToolDefinition.js';
import {createAppEventBusOptions, type AppEventMap} from '../types/events.js';
import {EventBus} from '../utils/EventBus.js';
import {validateOutputPath} from '../utils/fsSafe.js';
import {TokenBudgetManager} from '../utils/TokenBudgetManager.js';

import {BrowserPage} from './BrowserPage.js';
import type {
  ConsoleMessageCollector,
  NetworkRequestCollector,
  WsCollector,
} from './collectors.js';
import {CollectorContextProvider} from './context/CollectorContextProvider.js';
import {PageHealthTracker} from './context/PageHealthTracker.js';
import {WorkerActivityCoordinator} from './WorkerActivityCoordinator.js';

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
}

const MIME_TO_EXT: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpeg',
  'image/webp': '.webp',
};

export class SessionContext {
  private _browser: Browser | null = null;
  private _context: BrowserContext | null = null;
  private _browserManager: BrowserManager | null = null;
  private _browserConnector?: () => Promise<Browser | null>;
  private readonly _sessionConfig: SessionConfig;

  private readonly _collectorContext = new CollectorContextProvider();
  private readonly _snapshotManager: PageSnapshotManager;
  private readonly _healthTracker: PageHealthTracker;
  private readonly _tokenBudgetManager: TokenBudgetManager;
  private readonly _isolatedContexts = new Map<string, BrowserContext>();
  inFlightBrowserConnectTarget: BrowserManagerConfig | null = null;
  inFlightBrowserConnectPromise: Promise<unknown> | null = null;

  // 1:1 Page -> BrowserPage 聚合根表
  private _browserPages = new WeakMap<Page, BrowserPage>();
  private readonly _browserPagesById = new Map<string, BrowserPage>();
  private _pagesList: Page[] = [];
  private _selectedPage: BrowserPage | null = null;
  private _detachedSelectedFrame: Frame | null = null;
  private _nextPageId = 1;

  // Session 级跨页复用服务（按需惰性创建）
  private _codeCollector?: CodeCollector;
  private _hookManager?: HookManager;
  private _networkModule?: NetworkModule;
  private _wasmAnalyzer?: WasmAnalyzer;
  private _wasmRuntimeInspector?: WasmRuntimeInspector;
  private _wasmCollector?: WasmCollector;
  private _browserTargetInspector?: BrowserTargetInspector;
  private _extensionManager?: ExtensionManager;

  private _isDisposed = false;
  public readonly eventBus: EventBus<AppEventMap>;
  public readonly activityCoordinator = new WorkerActivityCoordinator();

  constructor(options: SessionContextOptions = {}) {
    this._snapshotManager = options.snapshotManager ?? new PageSnapshotManager();
    this._healthTracker = options.healthTracker ?? new PageHealthTracker();
    this._tokenBudgetManager =
      options.tokenBudgetManager ?? new TokenBudgetManager();
    this._sessionConfig =
      options.sessionConfig ?? SessionConfig.create({validate: false});
    this.eventBus = new EventBus<AppEventMap>(createAppEventBusOptions());
  }

  get sessionConfig(): SessionConfig {
    return this._sessionConfig;
  }

  getTokenBudgetManager(): TokenBudgetManager {
    return this._tokenBudgetManager;
  }

  getOrCreateBrowserManager(): BrowserManager {
    if (!this._browserManager) {
      this.setBrowserManager(
        new BrowserManager(this._sessionConfig.toBrowserManagerConfig()),
      );
    }
    return this._browserManager!;
  }

  // ─── 生命周期 ────────────────────────────────────────

  async init(): Promise<void> {
    if (this._isDisposed) {
      throw new Error('SessionContext 已销毁，无法重新初始化');
    }
    await this.syncPages();
    this.syncBrowserState();
  }

  private syncBrowserState(): void {
    const context = this.getContext();
    if (context) {
      this._collectorContext.start(context);
    }

    if (!this._selectedPage) {
      const currentPage = this._browserManager?.getCurrentPage();
      if (currentPage && !currentPage.isClosed()) {
        this._selectedPage = this.getOrCreateBrowserPage(currentPage);
      }
    }
  }

  async dispose(): Promise<void> {
    if (this._isDisposed) return;
    this._isDisposed = true;

    const pagesToDispose = Array.from(this._browserPagesById.values());
    for (const bp of pagesToDispose) {
      await bp.dispose().catch(err => {
        console.error('[SessionContext] 释放 BrowserPage 失败:', err);
      });
    }

    this._collectorContext.dispose();
    this.clearContext();
    for (const isoCtx of this._isolatedContexts.values()) {
      void isoCtx.close().catch(() => undefined);
    }
    this._isolatedContexts.clear();
  }

  // ─── Browser / BrowserContext 管理 ───────────────────

  setBrowser(browser: Browser | null): void {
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
    const mgrBrowser = this._browserManager?.getBrowser();
    if (mgrBrowser && mgrBrowser.isConnected()) {
      this._browser = mgrBrowser;
      this._context =
        this._browserManager?.getContext() ?? mgrBrowser.contexts()[0] ?? null;
      return mgrBrowser;
    }
    return null;
  }

  setBrowserManager(browserManager: BrowserManager | null): void {
    this._browserManager = browserManager;
    if (!browserManager) return;
    browserManager.onDisconnected = () => {
      this._browser = null;
      this.clearContext();
    };
    browserManager.onReconnected = (browser, context) => {
      this.setBrowser(browser);
      if (context) {
        this.setContext(context);
      } else {
        const ctx = browser.contexts()[0];
        if (ctx) this.setContext(ctx);
      }
      void this.syncPages().catch(() => undefined);
    };
  }

  getBrowserManager(): BrowserManager | null {
    return this._browserManager;
  }

  setBrowserConnector(connector: () => Promise<Browser | null>): void {
    this._browserConnector = connector;
  }

  setContext(context: BrowserContext): void {
    if (this._context !== context) {
      this.resetPageIdentityState();
      this._context = context;
      this._collectorContext.start(context);
      return;
    }
    this._context = context;
    this._collectorContext.start(context);
  }

  clearContext(): void {
    this._context = null;
    this.resetPageIdentityState();
  }

  getContext(): BrowserContext | null {
    if (this._context && this._browser?.isConnected()) {
      return this._context;
    }
    const browser = this.getBrowser();
    if (browser && browser.isConnected()) {
      this._context =
        this._browserManager?.getContext() ?? browser.contexts()[0] ?? null;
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
      (this._browserManager?.isConnected() ?? false)
    );
  }

  async ensureConnectedBrowser(): Promise<Browser | null> {
    if (this.isBrowserConnected()) {
      return this.getBrowser();
    }
    if (this._browserManager) {
      try {
        const browser = await this._browserManager.ensureBrowser();
        if (browser && browser.isConnected()) {
          this.setBrowser(browser);
          const context =
            this._browserManager.getContext() ?? browser.contexts()[0] ?? null;
          if (context) {
            this.setContext(context);
          }
          await this.syncPages();
          this.syncBrowserState();
          return browser;
        }
      } catch {
        // 连接失败保持未连接状态
      }
    }
    if (this._browserConnector) {
      const browser = await this._browserConnector().catch(() => null);
      if (browser) {
        this.syncBrowserState();
      }
      return browser;
    }
    return null;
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
        collectors: this._collectorContext,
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
      return this.reconcilePages(context.pages());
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
    this._browserManager?.setCurrentPage(page);
    this._codeCollector?.setPageResolver?.(() => page);
  }

  async bringPageToFront(page: Page): Promise<void> {
    await this.getOrCreateBrowserPage(page).bringToFront();
  }

  async getActivePage(): Promise<Page> {
    if (this._selectedPage && !this._selectedPage.isClosed()) {
      return this._selectedPage.rawPage;
    }
    const pages = this.getPages();
    const activePage = pages.find(p => !p.isClosed()) ?? null;
    if (activePage) {
      this._selectedPage = this.getOrCreateBrowserPage(activePage);
      return activePage;
    }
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
      }
      targetContext = isoCtx;
    }

    const page = await targetContext.newPage();
    this.getPages();
    if (!options?.background || !this._selectedPage) {
      this.selectPage(page);
    }
    if (!this._collectorContext.isStarted()) {
      this._collectorContext.attachPage(page);
    }
    return page;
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
    const mgr = this._browserManager ?? this.getOrCreateBrowserManager();
    const config = {
      timeout: 30000,
      maxCollectedUrls: 10000,
      maxFilesPerCollect: 200,
      maxTotalContentSize: 512 * 1024,
      maxSingleFileSize: 200 * 1024,
    };
    this._codeCollector = new CodeCollector(config, mgr);
    this._codeCollector.setPageResolver?.(() => this.getSelectedPage());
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

  getNetworkModule(): NetworkModule {
    return (this._networkModule ??= new NetworkModule());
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
      getSelectedPage: () => targetPage?.rawPage ?? this.getSelectedPage(),
      getBrowserContext: () => this.getContext(),
      getPersistentHookRegistry: () => this.getPersistentHookRegistry(),
      getPageId: page => this.getPageId(page),
      resolvePage: selector => this.resolvePage(selector),
      newPage: options => this.newPage(options),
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
      getNetworkModule: () => this.getNetworkModule(),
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
      const firstAvailable = activePages[0];
      if (firstAvailable) {
        this.setSelectedPage(firstAvailable);
      } else {
        this._selectedPage = null;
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

  private resetPageIdentityState(): void {
    for (const bp of this._browserPagesById.values()) {
      void bp.dispose().catch(() => undefined);
    }
    this._browserPages = new WeakMap();
    this._browserPagesById.clear();
    this._pagesList = [];
    this._selectedPage = null;
  }
}
