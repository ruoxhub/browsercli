/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * CollectorContextProvider — 网络/Console/WebSocket 三个 PageCollector 的 Facade/Provider
 *
 * 职责：
 * - 统一创建/销毁 NetworkRequestCollector、ConsoleMessageCollector、WsCollector
 * - 在 BrowserContext 就绪后启动上下文级别的新页面自动注册
 * - 对外暴露数据查询 API
 */

import type {BrowserContext, ConsoleMessage, Page, Request} from 'patchright';

import type {PageCollector} from '../../modules/collector/PageCollector.js';
import type {WebSocketData} from '../../modules/network/NetworkTypes.js';
import type {HTTPRequest} from '../../third_party/index.js';
import {
  ConsoleMessageCollector,
  NetworkRequestCollector,
  WsCollector,
  type TrackedRequest,
  type TrackedConsoleMessage,
  type TrackedWebSocketData,
} from '../collectors.js';

export class CollectorContextProvider {
  private readonly _networkCollector = new NetworkRequestCollector();
  private readonly _consoleCollector = new ConsoleMessageCollector();
  private readonly _wsCollector = new WsCollector();

  private readonly _maxNavigationSaved = 3;
  private _started = false;
  private _context: BrowserContext | null = null;

  // ─── 生命周期 ────────────────────────────────────────

  get networkCollector(): NetworkRequestCollector {
    return this._networkCollector;
  }

  get consoleCollector(): ConsoleMessageCollector {
    return this._consoleCollector;
  }

  get wsCollector(): WsCollector {
    return this._wsCollector;
  }

  /**
   * 启动上下文级别的收集（监听新页面创建、为已有页面注册收集器）。
   */
  start(context: BrowserContext): void {
    // 幂等：同一 context 重复 start（重连路径）不应重复注册监听器。
    if (this._started && this._context === context) return;
    // context 已换（重连/重启）时先释放旧 context 上的监听。
    if (this._started) this.dispose();
    this._networkCollector.startContextCollection(context);
    this._consoleCollector.startContextCollection(context);
    this._wsCollector.startContextCollection(context);
    this._context = context;
    this._started = true;
  }

  /**
   * 为单个 Page 手动注册收集器。
   */
  attachPage(page: Page): void {
    this._networkCollector.attachToPage(page);
    this._consoleCollector.attachToPage(page);
    this._wsCollector.attachToPage(page);
  }

  dispose(): void {
    this._networkCollector.dispose();
    this._consoleCollector.dispose();
    this._wsCollector.dispose();
    this._context = null;
    this._started = false;
  }

  isStarted(): boolean {
    return this._started;
  }

  // ─── Network 数据查询 ────────────────────────────────

  getNetworkRequests(
    page: Page | null,
    includePreservedRequests = false,
  ): HTTPRequest[] {
    if (!page) return [];
    const navigations = this._networkCollector.getNavigations(page);
    if (!navigations) return [];

    if (!includePreservedRequests) {
      return navigations[0]!.map(t => t.request as unknown as HTTPRequest);
    }

    const requests: HTTPRequest[] = [];
    for (let i = this._maxNavigationSaved - 1; i >= 0; i--) {
      if (navigations[i]) {
        requests.push(
          ...navigations[i]!.map(t => t.request as unknown as HTTPRequest),
        );
      }
    }
    return requests;
  }

  getNetworkRequestById(candidatePages: Page[], reqid: number): HTTPRequest {
    if (candidatePages.length === 0) {
      throw new Error('未选中页面');
    }
    const found = this._networkCollector.getById(reqid, candidatePages);
    if (!found) {
      throw new Error(`请求 ID ${reqid} 未找到`);
    }
    return found.request as unknown as HTTPRequest;
  }

  /**
   * 清空指定页面的网络请求缓存。
   *
   * 调用后该页面已收集到的所有网络请求会从当前导航段中移除，
   * 稳定 ID 计数器也会重置——后续新产生的请求会从 1 重新分配 stableId。
   *
   * 监听器（page.on('request', …)）保持挂载状态，新事件继续按原样收集。
   */
  clearNetworkRequests(page: Page | null): void {
    if (!page) return;
    this._networkCollector.clear(page);
  }

  getNetworkRequestStableId(candidatePages: Page[], request: unknown): number {
    const found = this._networkCollector.findBy(
      candidatePages,
      (t: TrackedRequest) => t.request === (request as Request),
    );
    return found?.stableId ?? -1;
  }

  /**
   * 返回页面最近几个导航段内已记录的请求（含稳定 ID），供动作窗口观测增量对比。
   *
   * 动作窗口内发生导航（含 SPA pushState）时，PageCollector 会把新条目放进新的桶，
   * 导航前采集到的请求就落到旧桶里；只读当前桶会丢掉窗口前半段，因此这里展平历史。
   * 只读：不触发任何额外 CDP 调用。
   */
  getTrackedRequests(page: Page | null): TrackedRequest[] {
    if (!page) return [];
    return this._networkCollector.getData(page, true);
  }

  // ─── Console 数据查询 ────────────────────────────────

  async ensureConsoleEnabled(page: Page | null): Promise<void> {
    if (!page) return;
    await this._consoleCollector.ensureCdpSession(page);
  }

  getConsoleData(
    page: Page | null,
    includePreservedMessages = false,
  ): Array<ConsoleMessage | Error> {
    if (!page) return [];
    const navigations = this._consoleCollector.getNavigations(page);
    if (!navigations) return [];

    if (!includePreservedMessages) {
      return navigations[0]!.map(t => t.message);
    }

    const data: Array<ConsoleMessage | Error> = [];
    for (let i = this._maxNavigationSaved; i >= 0; i--) {
      if (navigations[i]) {
        data.push(...navigations[i]!.map(t => t.message));
      }
    }
    return data;
  }

  getConsoleMessageById(page: Page | null, id: number): ConsoleMessage | Error {
    return this.findById(
      this._consoleCollector,
      page,
      id,
      'Console',
      t => t.stableId === id,
      t => t.message,
    );
  }

  getConsoleMessageStableId(candidatePages: Page[], message: unknown): number {
    const found = this._consoleCollector.findBy(
      candidatePages,
      (t: TrackedConsoleMessage) => t.message === message,
    );
    return found?.stableId ?? -1;
  }

  /**
   * 返回页面最近几个导航段内已记录的 console / pageerror 条目（含稳定 ID），
   * 供动作窗口观测增量对比（展平历史桶，避免导航丢掉窗口前半段的错误）。
   * 只读：不触发任何额外 CDP 调用。
   */
  getTrackedConsoleMessages(page: Page | null): TrackedConsoleMessage[] {
    if (!page) return [];
    return this._consoleCollector.getData(page, true);
  }

  // ─── WebSocket 数据查询 ──────────────────────────────

  getWebSocketConnections(
    page: Page | null,
    includePreservedData = false,
  ): WebSocketData[] {
    if (!page) return [];
    const navigations = this._wsCollector.getNavigations(page);
    if (!navigations) return [];

    if (!includePreservedData) {
      return navigations[0] ?? [];
    }

    const data: WebSocketData[] = [];
    for (let i = this._maxNavigationSaved; i >= 0; i--) {
      if (navigations[i]) {
        data.push(...navigations[i]);
      }
    }
    return data;
  }

  getWebSocketConnectionById(page: Page | null, wsid: number): WebSocketData {
    return this.findById(
      this._wsCollector,
      page,
      wsid,
      'WebSocket',
      t => t.stableId === wsid,
      t => t,
    );
  }

  getWebSocketStableId(candidatePages: Page[], ws: unknown): number {
    const found = this._wsCollector.findBy(
      candidatePages,
      (t: TrackedWebSocketData) => t === ws,
    );
    return found?.stableId ?? -1;
  }

  // ─── 辅助方法 ──────────────────────────────────────────

  private findById<T extends {stableId: number}, R>(
    collector: PageCollector<T>,
    page: Page | null,
    id: number,
    typeName: string,
    predicate: (item: T) => boolean,
    extract: (item: T) => R,
  ): R {
    if (!page) throw new Error('未选中页面');
    const navigations = collector.getNavigations(page);
    if (!navigations) throw new Error(`${typeName} 收集器未初始化`);
    for (const navigation of navigations) {
      const found = navigation.find(predicate);
      if (found) return extract(found);
    }
    throw new Error(`${typeName} ID ${id} 未找到`);
  }
}
