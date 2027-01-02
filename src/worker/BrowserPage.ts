/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * BrowserPage — 单个浏览器标签页的领域聚合根（ADR-0008）
 *
 * 收敛按页状态与控制器，并在页面关闭时统一释放：
 * - Frame 选择与存活回退
 * - Dialog 监听与状态
 * - 网络/CPU 节流及页面超时配置
 * - DebuggerManager + CDPSession
 * - NetworkMockManager & LogpointManager
 * - 单页运行时 Hook 捕获缓冲（PageHookStore）
 * - 快照采集、事件等待、网络/控制台/WS 查询视图
 */

import type {
  CDPSession,
  ConsoleMessage,
  Dialog,
  Frame,
  Locator,
  Page,
  Request,
} from 'patchright';

import {
  PageScreenRecorder,
  type PageDisposeReason,
  startCdpScreenRecording,
  type PageScreenRecorderState,
  type ScreenRecordingHandle,
  type PageScreenRecorderDeps,
  type StartScreenRecordingOptions,
} from '../modules/browser/CdpScreenRecording.js';
import {getPersistentCdpSession} from '../modules/browser/cdpUtils.js';
import {
  applyPageEmulation,
  type EmulateOptions,
} from '../modules/browser/EmulationManager.js';
import {
  WaitForHelper,
  type WaitForEventsOptions,
  type WaitForEventsResult,
} from '../modules/browser/WaitForHelper.js';
import {DebuggerManager} from '../modules/debugger/DebuggerManager.js';
import {
  LogpointManager,
  type Logpoint,
  type LogpointOptions,
} from '../modules/debugger/LogpointManager.js';
import {HookStore, type HookDataRecord} from '../modules/hook/index.js';
import {
  NetworkMockManager,
  type NetworkMockFilter,
  type NetworkMockInput,
  type NetworkOverride,
} from '../modules/network/NetworkMockManager.js';
import {NetworkModule} from '../modules/network/NetworkModule.js';
import type {
  RequestInitiator,
  WebSocketData,
} from '../modules/network/NetworkTypes.js';
import type {ActionWindowProbe} from '../modules/observation/actionObservation.js';
import type {
  ExtendedSnapshotOptions,
  PageSnapshotManager,
  TextSnapshotResult,
} from '../modules/snapshot/PageSnapshotManager.js';
import {
  createPlaywrightWasmPageAdapter,
  PageWasmCollector,
} from '../modules/wasm/PageWasmCollector.js';
import type {HTTPRequest} from '../third_party/index.js';
import type {ContextPage} from '../tools/ToolDefinition.js';

import type {
  ConsoleMessageCollector,
  NetworkRequestCollector,
  WsCollector,
} from './collectors.js';
import type {PageHealthTracker} from './context/PageHealthTracker.js';

export interface PageCollectors {
  network: NetworkRequestCollector;
  console: ConsoleMessageCollector;
  ws: WsCollector;
}

const DEFAULT_TIMEOUT = 5_000;
const NAVIGATION_TIMEOUT = 10_000;

export function getNetworkMultiplierFromString(
  condition: string | null,
): number {
  switch (condition) {
    case 'Fast 4G':
      return 1;
    case 'Slow 4G':
      return 2.5;
    case 'Fast 3G':
      return 5;
    case 'Slow 3G':
      return 10;
    default:
      return 1;
  }
}

export interface BrowserPageDeps {
  collectors: PageCollectors;
  snapshotManager: PageSnapshotManager;
  healthTracker: PageHealthTracker;
  maxHookRecords?: number;
  screenRecorderDeps?: PageScreenRecorderDeps;
}

export class BrowserPage implements ContextPage {
  readonly id: string;
  readonly rawPage: Page;

  private readonly collectors: PageCollectors;
  private readonly snapshotManager: PageSnapshotManager;
  private readonly healthTracker: PageHealthTracker;

  private selectedFrame: Frame | null = null;
  private dialog?: Dialog;
  private dialogListenerAttached = false;
  private networkConditions: string | null = null;
  private cpuThrottlingRate = 1;

  private networkMockManager?: NetworkMockManager;
  private networkModule?: NetworkModule;
  private logpointManager?: LogpointManager;
  private debuggerManager?: DebuggerManager;
  private debuggerSession?: CDPSession;
  private readonly hookStore: HookStore<HookDataRecord>;
  private wasmCollector?: PageWasmCollector;
  private screenRecorder: PageScreenRecorderState | null = null;
  private readonly pageScreenRecorder: PageScreenRecorder;
  private focusEmulationRequested = false;
  private disposed = false;
  /** 正在进行的主 frame 导航失效判定（异步读 loaderId），旧 uid 解析前需先等它落地。 */
  private pendingNavigation?: Promise<void>;

  private readonly dialogHandler = (dialog: Dialog): void => {
    this.dialog = dialog;
  };

  private readonly navigationHandler?: (frame: Frame) => void;

  constructor(id: string, rawPage: Page, deps: BrowserPageDeps) {
    this.id = id;
    this.rawPage = rawPage;
    this.collectors = deps.collectors;
    this.snapshotManager = deps.snapshotManager;
    this.healthTracker = deps.healthTracker;
    this.hookStore = new HookStore<HookDataRecord>(deps.maxHookRecords ?? 1000);
    this.pageScreenRecorder = new PageScreenRecorder(
      rawPage,
      deps.screenRecorderDeps,
    );

    this.attachDialogListener();
    if (typeof rawPage.once === 'function') {
      rawPage.once('close', () => {
        void this.dispose();
      });
    }
    if (typeof rawPage.on === 'function') {
      this.navigationHandler = (frame: Frame) => {
        // 仅主 frame 导航可能使 uid 失效；同进程子 frame 导航不影响主文档绑定。
        if (typeof rawPage.mainFrame !== 'function') return;
        if (frame !== rawPage.mainFrame()) return;
        // 同步标记待处理的导航，供立即发出的旧 uid 解析等待（避免 fire-and-forget 竞态）。
        this.pendingNavigation = this.snapshotManager.notifyMainFrameNavigated(
          this.rawPage,
        );
        void this.pendingNavigation.catch(() => undefined);
      };
      rawPage.on('framenavigated', this.navigationHandler);
    }
  }

  isClosed(): boolean {
    if (this.disposed) return true;
    try {
      return typeof this.rawPage.isClosed === 'function'
        ? this.rawPage.isClosed()
        : false;
    } catch {
      return true;
    }
  }

  // ─── Frame 管理 ─────────────────────────────────────

  getSelectedFrame(): Frame {
    if (this.selectedFrame) {
      try {
        if (
          typeof this.rawPage.frames === 'function' &&
          this.rawPage.frames().includes(this.selectedFrame)
        ) {
          return this.selectedFrame;
        }
      } catch {
        // frames() 在页面关闭时可能抛错，按失效回退
      }
      this.selectedFrame = null;
    }

    const mainFrame =
      typeof this.rawPage.mainFrame === 'function'
        ? this.rawPage.mainFrame()
        : null;
    if (!mainFrame) {
      throw new Error('没有可用的 Frame，可能页面未选中或已关闭');
    }
    return mainFrame;
  }

  getSelectedFrameOrNull(): Frame | null {
    try {
      return this.getSelectedFrame();
    } catch {
      return null;
    }
  }

  async getLocatorByUid(uid: string): Promise<Locator> {
    // 导航事件刚到时失效判定可能还在读 loaderId；先等它落地再解析，
    // 否则紧跟在导航后的旧 uid 会绕过「因导航失效」直接解析成功或报其它错误。
    if (this.pendingNavigation) {
      const pending = this.pendingNavigation;
      this.pendingNavigation = undefined;
      await pending.catch(() => undefined);
    }
    return await this.snapshotManager.getLocatorByUid(this.rawPage, uid);
  }

  selectFrame(frame: Frame | null): void {
    this.selectedFrame = frame;
  }

  selectFrameByIdx(frameIdx: number): Frame | null {
    const frames = this.rawPage.frames();
    if (frameIdx < 0 || frameIdx >= frames.length) return null;
    this.selectedFrame = frames[frameIdx]!;
    return this.selectedFrame;
  }

  // ─── Dialog 管理 ────────────────────────────────────

  attachDialogListener(): void {
    if (this.dialogListenerAttached) return;
    if (typeof this.rawPage.on === 'function') {
      this.rawPage.on('dialog', this.dialogHandler);
      this.dialogListenerAttached = true;
    }
  }

  detachDialogListener(): void {
    if (!this.dialogListenerAttached) return;
    try {
      if (typeof this.rawPage.off === 'function') {
        this.rawPage.off('dialog', this.dialogHandler);
      }
    } catch {
      // ignore
    }
    this.dialogListenerAttached = false;
  }

  getDialog(): Dialog | undefined {
    return this.dialog;
  }

  clearDialog(): void {
    this.dialog = undefined;
  }

  // ─── 网络/CPU 节流与超时 ─────────────────────────────

  setNetworkConditions(conditions: string | null): void {
    this.networkConditions = conditions;
    this.updateTimeouts();
  }

  getNetworkConditions(): string | null {
    return this.networkConditions;
  }

  setCpuThrottlingRate(rate: number): void {
    this.cpuThrottlingRate = rate;
    this.updateTimeouts();
  }

  getCpuThrottlingRate(): number {
    return this.cpuThrottlingRate;
  }

  updateTimeouts(): void {
    try {
      if (typeof this.rawPage.setDefaultTimeout === 'function') {
        this.rawPage.setDefaultTimeout(
          DEFAULT_TIMEOUT * this.cpuThrottlingRate,
        );
      }
      if (typeof this.rawPage.setDefaultNavigationTimeout === 'function') {
        this.rawPage.setDefaultNavigationTimeout(
          NAVIGATION_TIMEOUT *
            getNetworkMultiplierFromString(this.networkConditions),
        );
      }
    } catch {
      // 页面可能已关闭
    }
  }

  async emulate(options: EmulateOptions): Promise<void> {
    await applyPageEmulation(this.rawPage, options, {
      setNetworkConditions: c => this.setNetworkConditions(c),
      setCpuThrottlingRate: r => this.setCpuThrottlingRate(r),
    });
  }

  async waitForEventsAfterAction(
    action: (signal: AbortSignal) => Promise<unknown>,
    options?: WaitForEventsOptions,
  ): Promise<WaitForEventsResult> {
    // 仅 observe 动作需要页面 JS 异常兜底采集（常驻采集器抓不到时的备用路径）
    const exceptionCapture =
      options?.observe === true
        ? await this.startExceptionCapture()
        : undefined;
    const helper = new WaitForHelper(
      this.rawPage,
      this.cpuThrottlingRate,
      getNetworkMultiplierFromString(this.networkConditions),
      this.createActionWindowProbe(exceptionCapture?.errors),
    );
    try {
      return await helper.waitForEventsAfterAction(action, {
        ...options,
        onDialogHandled: dialog => {
          if (this.dialog === dialog) this.clearDialog();
        },
      });
    } finally {
      await exceptionCapture?.stop();
    }
  }

  /**
   * 页面 JS 异常兜底采集（spec #29 `--observe`）：
   * 部分 Chromium 构建（例如 ungoogled/fingerprint 的 148）不会派发
   * `Runtime.exceptionThrown` / Playwright `pageerror`，常驻采集器因此抓不到异常。
   * 这里在动作窗口期间临时启用 Debugger 域的 uncaught 断点，捕获后立即 resume，
   * 不改变页面执行结果；窗口结束即关闭并 detach。仅当常驻采集器没有抓到异常时使用。
   */
  private async startExceptionCapture(): Promise<
    {errors: string[]; stop: () => Promise<void>} | undefined
  > {
    let client: CDPSession;
    try {
      if (typeof this.rawPage.context !== 'function') return undefined;
      const ctx = this.rawPage.context();
      if (!ctx || typeof ctx.newCDPSession !== 'function') return undefined;
      client = await ctx.newCDPSession(this.rawPage);
    } catch {
      return undefined;
    }
    const errors: string[] = [];
    let paused = false;
    const onPaused = (event: {
      reason?: string;
      data?: {description?: string; value?: unknown};
    }): void => {
      const reason = event?.reason;
      if (reason !== 'exception' && reason !== 'promiseRejection') return;
      paused = true;
      const desc =
        event.data?.description ??
        (event.data?.value !== undefined
          ? String(event.data.value)
          : undefined);
      if (desc) {
        const firstLine = desc.split('\n')[0]?.trim();
        if (firstLine) errors.push(firstLine);
      }
      void client
        .send('Debugger.resume')
        .catch(() => undefined)
        .finally(() => {
          paused = false;
        });
    };
    try {
      client.on('Debugger.paused', onPaused);
      await client.send('Debugger.enable');
      await client.send('Debugger.setPauseOnExceptions', {state: 'uncaught'});
    } catch {
      await this.disposeExceptionCapture(client, onPaused);
      return undefined;
    }
    return {
      errors,
      stop: async () => {
        if (paused) {
          await client.send('Debugger.resume').catch(() => undefined);
        }
        await this.disposeExceptionCapture(client, onPaused);
      },
    };
  }

  private async disposeExceptionCapture(
    client: CDPSession,
    onPaused: (event: {
      reason?: string;
      data?: {description?: string; value?: unknown};
    }) => void,
  ): Promise<void> {
    try {
      client.off('Debugger.paused', onPaused);
    } catch {
      // 忽略已断开的会话
    }
    try {
      await client.send('Debugger.setPauseOnExceptions', {state: 'none'});
    } catch {
      // 忽略
    }
    try {
      await client.send('Debugger.disable');
    } catch {
      // 忽略
    }
    try {
      await client.detach();
    } catch {
      // 忽略 Target closed / Session closed
    }
  }

  /**
   * 动作窗口观测探针：复用常驻 request / console 采集器订阅，只做稳定 ID 增量对比。
   * 另可接收 Debugger 兜底采集到的异常文本（常驻采集器无结果时使用）。
   */
  private createActionWindowProbe(
    fallbackPageErrors?: readonly string[],
  ): ActionWindowProbe {
    const {network, console: consoleCollector} = this.collectors;
    let requestBaseline = new Set<number>();
    let consoleBaseline = new Set<number>();
    return {
      mark: () => {
        requestBaseline = new Set(
          network.getData(this.rawPage, true).map(t => t.stableId),
        );
        consoleBaseline = new Set(
          consoleCollector.getData(this.rawPage, true).map(t => t.stableId),
        );
      },
      collect: () => {
        const windowRequests = network
          .getData(this.rawPage, true)
          .filter(t => !requestBaseline.has(t.stableId));
        const pageErrors: string[] = [];
        for (const item of consoleCollector.getData(this.rawPage, true)) {
          if (consoleBaseline.has(item.stableId)) continue;
          const raw: unknown = item.message;
          const message = raw as {
            type?: () => string;
            text?: () => string;
            message?: string;
          };
          // 只把真正的页面 JS 异常当 pageErrors：`console.error(...)` 是普通日志，
          // 不是异常；pageerror / Runtime.exceptionThrown 采集的条目是 Error 实例。
          if (!(raw instanceof Error)) continue;
          const text =
            typeof message.text === 'function'
              ? message.text()
              : (message.message ?? String(raw));
          if (text) pageErrors.push(text);
        }
        if (pageErrors.length === 0 && fallbackPageErrors?.length) {
          pageErrors.push(...fallbackPageErrors);
        }
        return {requests: windowRequests, pageErrors};
      },
    };
  }

  async waitForTextOnPage(params: {
    text: string | string[];
    timeout?: number;
    visible?: boolean;
  }): Promise<void> {
    const texts = Array.isArray(params.text) ? params.text : [params.text];
    if (texts.length === 0) {
      throw new Error('At least one text string is required.');
    }
    const timeout = params.timeout ?? 5_000;
    const visibleOnly = params.visible ?? false;
    await this.rawPage.waitForFunction(
      ({
        targets,
        requireVisible,
      }: {
        targets: string[];
        requireVisible: boolean;
      }) => {
        const isVisible = (el: Element): boolean => {
          const style = window.getComputedStyle(el);
          if (
            style.display === 'none' ||
            style.visibility === 'hidden' ||
            style.opacity === '0'
          ) {
            return false;
          }
          const rect = el.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        };

        const checkNodeText = (node: Element): boolean => {
          const ariaLabel = node.getAttribute('aria-label');
          const title = node.getAttribute('title');
          const alt = node.getAttribute('alt');
          const rawText = requireVisible
            ? ((node as HTMLElement).innerText ?? node.textContent ?? '')
            : (node.textContent ?? '');
          for (const target of targets) {
            if (
              ariaLabel === target ||
              title === target ||
              alt === target ||
              rawText.includes(target)
            ) {
              if (!requireVisible || isVisible(node)) {
                return true;
              }
            }
          }
          return false;
        };

        if (!document.body) {
          return false;
        }
        if (!requireVisible) {
          const bodyText = document.body.textContent ?? '';
          if (targets.some(t => bodyText.includes(t))) {
            return true;
          }
        }
        const elements = document.body.querySelectorAll('*');
        for (const el of Array.from(elements)) {
          if (checkNodeText(el)) {
            return true;
          }
        }
        return checkNodeText(document.body);
      },
      {targets: texts, requireVisible: visibleOnly},
      {timeout},
    );
  }

  async bringToFront(): Promise<void> {
    await this.rawPage.bringToFront();
  }

  /**
   * 为后台选中页启用 CDP 焦点模拟（对齐 chrome-devtools-mcp 的 emulateFocusedPage(true)）。
   * 不切换浏览器前台标签，同时避免后台页因未聚焦被节流或影响交互。
   */
  ensureFocusEmulation(): void {
    if (this.disposed || this.focusEmulationRequested) {
      return;
    }
    const ctx =
      typeof this.rawPage.context === 'function'
        ? this.rawPage.context()
        : undefined;
    if (!ctx || typeof ctx.newCDPSession !== 'function') {
      return;
    }
    this.focusEmulationRequested = true;
    void getPersistentCdpSession(this.rawPage)
      .then(client =>
        client.send('Emulation.setFocusEmulationEnabled', {enabled: true}),
      )
      .catch(() => {
        this.focusEmulationRequested = false;
      });
  }

  // ─── Debugger 管理 ──────────────────────────────────

  getExistingDebugger(): DebuggerManager | undefined {
    return this.debuggerManager?.isEnabled() ? this.debuggerManager : undefined;
  }

  async ensureDebugger(): Promise<DebuggerManager> {
    if (this.debuggerManager?.isEnabled()) {
      return this.debuggerManager;
    }

    const client = await this.rawPage.context().newCDPSession(this.rawPage);
    const manager = new DebuggerManager({
      getActivePage: async () => this.rawPage,
    });
    await manager.enable(client);

    this.debuggerManager = manager;
    this.debuggerSession = client;
    return manager;
  }

  async disposeDebugger(): Promise<void> {
    const manager = this.debuggerManager;
    this.debuggerManager = undefined;
    if (manager) {
      try {
        await manager.disable();
      } catch {
        // Ignore cleanup errors when page/session is already gone.
      }
    }

    const session = this.debuggerSession;
    this.debuggerSession = undefined;
    if (session) {
      try {
        await session.detach();
      } catch {
        // Ignore cleanup errors when page/session is already gone.
      }
    }
  }

  // ─── Network Mock / Logpoint / HookStore ────────────

  getNetworkModule(): NetworkModule {
    return (this.networkModule ??= new NetworkModule(this));
  }

  getNetworkMockManager(): NetworkMockManager {
    if (!this.networkMockManager) {
      this.networkMockManager = new NetworkMockManager(this.rawPage);
    }
    return this.networkMockManager;
  }

  async mockNetwork(input: NetworkMockInput): Promise<NetworkOverride> {
    return await this.getNetworkMockManager().mock(input);
  }

  listNetworkMocks(filter?: NetworkMockFilter): NetworkOverride[] {
    return this.getNetworkMockManager().list(filter);
  }

  async removeNetworkMocks(filter: NetworkMockFilter): Promise<number> {
    return await this.getNetworkMockManager().remove(filter);
  }

  getLogpointManager(): LogpointManager {
    if (!this.logpointManager) {
      this.logpointManager = new LogpointManager(this.rawPage);
    }
    return this.logpointManager;
  }

  async setLogpoints(
    desired: LogpointOptions[],
    sourceMaps?: Record<string, string>,
  ): Promise<Logpoint[]> {
    const debuggerManager = await this.ensureDebugger();
    return await this.getLogpointManager().setLogpoints(
      debuggerManager,
      desired,
      sourceMaps,
    );
  }

  getLogpoints(): Logpoint[] {
    return this.getLogpointManager().getLogpoints();
  }

  getHookStore(): HookStore<HookDataRecord> {
    return this.hookStore;
  }

  getPageWasmCollector(): PageWasmCollector {
    return (this.wasmCollector ??= new PageWasmCollector(
      createPlaywrightWasmPageAdapter(this.rawPage),
    ));
  }

  // ─── Screencast 管理 ────────────────────────────────

  getPageScreenRecorderState(): PageScreenRecorderState | null {
    return this.screenRecorder;
  }

  setPageScreenRecorderState(data: PageScreenRecorderState | null): void {
    this.screenRecorder = data;
  }

  hasActiveScreenRecording(): boolean {
    return (
      this.pageScreenRecorder.isActive() ||
      (this.screenRecorder !== null &&
        this.screenRecorder.stopping === undefined)
    );
  }

  async startScreencast(
    options: Parameters<PageScreenRecorder['start']>[0] = {},
  ) {
    return await this.pageScreenRecorder.start(options);
  }

  async stopScreencast() {
    return await this.pageScreenRecorder.stop();
  }

  async startScreenRecording(
    options: StartScreenRecordingOptions,
  ): Promise<ScreenRecordingHandle> {
    return await startCdpScreenRecording(this.rawPage, options);
  }

  // ─── 快照与观测数据 ─────────────────────────────────

  async captureSnapshot(
    options?: ExtendedSnapshotOptions,
  ): Promise<TextSnapshotResult> {
    return await this.snapshotManager.capture(this.rawPage, options);
  }

  getNetworkRequests(includePreserved = false): HTTPRequest[] {
    return this.collectors.network
      .getData(this.rawPage, includePreserved)
      .map(t => t.request as unknown as HTTPRequest);
  }

  getNetworkRequestById(reqid: number): HTTPRequest {
    const found = this.collectors.network.getById(this.rawPage, reqid);
    if (!found) {
      throw new Error(`请求 ID ${reqid} 未找到`);
    }
    return found.request as unknown as HTTPRequest;
  }

  hasEmptyRequestBody(reqid: number, request: HTTPRequest): boolean {
    const tracked = this.collectors.network.getById(this.rawPage, reqid);
    return tracked?.request === request && tracked.emptyBody === true;
  }

  getNetworkRequestStableId(request: unknown): number {
    return this.collectors.network.findStableId(
      this.rawPage,
      t => t.request === (request as Request),
    );
  }

  clearNetworkRequests(): void {
    this.collectors.network.clear(this.rawPage);
  }

  getRequestInitiator(request: HTTPRequest): RequestInitiator | undefined {
    const req = request as {initiator?: () => RequestInitiator};
    return typeof req.initiator === 'function' ? req.initiator() : undefined;
  }

  async ensureConsoleEnabled(): Promise<void> {
    await this.collectors.console.ensureCdpSession(this.rawPage);
  }

  getConsoleData(includePreserved = false): Array<ConsoleMessage | Error> {
    return this.collectors.console
      .getData(this.rawPage, includePreserved)
      .map(t => t.message);
  }

  getConsoleMessageById(id: number): ConsoleMessage | Error {
    if (!this.collectors.console.hasPage(this.rawPage)) {
      throw new Error('Console 收集器未初始化');
    }
    const found = this.collectors.console.getById(this.rawPage, id);
    if (!found) {
      throw new Error(`Console ID ${id} 未找到`);
    }
    return found.message;
  }

  getConsoleMessageStableId(message: unknown): number {
    return this.collectors.console.findStableId(
      this.rawPage,
      t => t.message === message,
    );
  }

  getWebSocketConnections(includePreserved = false): WebSocketData[] {
    return this.collectors.ws.getData(this.rawPage, includePreserved);
  }

  getWebSocketConnectionById(wsid: number): WebSocketData {
    if (!this.collectors.ws.hasPage(this.rawPage)) {
      throw new Error('WebSocket 收集器未初始化');
    }
    const found = this.collectors.ws.getById(this.rawPage, wsid);
    if (!found) {
      throw new Error(`WebSocket ID ${wsid} 未找到`);
    }
    return found;
  }

  getWebSocketStableId(ws: unknown): number {
    return this.collectors.ws.findStableId(this.rawPage, t => t === ws);
  }

  recordHealthy(): void {
    this.healthTracker.recordSuccess(this.id);
  }

  recordTimeout(error?: string): void {
    this.healthTracker.recordTimeout(this.id, error);
  }

  // ─── 统一释放 ───────────────────────────────────────

  async dispose(reason: PageDisposeReason = 'page_disposed'): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;

    this.detachDialogListener();
    if (this.navigationHandler && typeof this.rawPage.off === 'function') {
      try {
        this.rawPage.off('framenavigated', this.navigationHandler);
      } catch {
        // 页面已关闭
      }
    }
    this.dialog = undefined;
    this.selectedFrame = null;
    this.hookStore.clear();
    this.wasmCollector?.dispose();
    this.wasmCollector = undefined;
    this.healthTracker.clear(this.id);

    if (this.screenRecorder) {
      const {recorder, timer} = this.screenRecorder;
      this.screenRecorder = null;
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      await recorder.stop().catch(() => undefined);
    }
    await this.pageScreenRecorder.dispose(reason);

    if (this.networkMockManager) {
      await this.networkMockManager.dispose().catch(() => undefined);
      this.networkMockManager = undefined;
    }

    if (this.networkModule) {
      this.networkModule.clearCaches();
      this.networkModule = undefined;
    }

    if (this.logpointManager) {
      this.logpointManager.clear();
      this.logpointManager = undefined;
    }

    await this.disposeDebugger();
  }
}
