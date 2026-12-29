/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */
import type {BrowserContext, Frame, Page} from 'patchright';

export abstract class PageCollector<T extends {stableId: number}> {
  protected storage = new WeakMap<Page, T[][]>();
  protected idGenerators = new WeakMap<Page, () => number>();
  protected readonly maxNavigationSaved: number;

  private stopNavigation = new WeakMap<Page, () => void>();
  private attachedPages = new Set<Page>();
  private contextPageHandler: ((page: Page) => void) | null = null;
  private context: BrowserContext | null = null;

  constructor(maxNavigationSaved = 3) {
    this.maxNavigationSaved = maxNavigationSaved;
  }

  protected abstract attachListeners(page: Page, navigations: T[][]): void;
  protected abstract detachListeners(page: Page): void;

  protected splitOnNavigation(page: Page): void {
    const navigations = this.storage.get(page);
    if (!navigations) return;
    navigations.unshift([]);
    navigations.splice(this.maxNavigationSaved);
  }

  attachToPage(page: Page): void {
    if (this.storage.has(page)) return;
    this.idGenerators.set(page, this.createIdGenerator());
    const navigations: T[][] = [[]];
    this.storage.set(page, navigations);
    this.attachedPages.add(page);
    this.attachListeners(page, navigations);

    // Patchright 的 framenavigated 会合并同文档和跨文档事件。独立 CDP
    // 会话的通知可能跨 tick 乱序，主文档提交按 Page.frameNavigated 判定。
    const fallback = (frame: Frame): void => {
      if (frame === page.mainFrame()) this.splitOnNavigation(page);
    };
    page.on('framenavigated', fallback);
    this.stopNavigation.set(page, () => page.off('framenavigated', fallback));
    void page
      .context()
      .newCDPSession(page)
      .then(async client => {
        if (this.storage.get(page) !== navigations) {
          await client.detach();
          return;
        }
        const onCommit = ({frame}: {frame: {parentId?: string}}): void => {
          if (!frame.parentId && this.storage.get(page) === navigations) {
            this.splitOnNavigation(page);
          }
        };
        page.off('framenavigated', fallback);
        client.on('Page.frameNavigated', onCommit);
        this.stopNavigation.set(page, () => {
          client.off('Page.frameNavigated', onCommit);
          void client.detach().catch(() => undefined);
        });
        try {
          await client.send('Page.enable');
        } catch {
          if (this.storage.get(page) !== navigations) return;
          this.stopNavigation.get(page)?.();
          page.on('framenavigated', fallback);
          this.stopNavigation.set(page, () =>
            page.off('framenavigated', fallback),
          );
        }
      })
      .catch(() => undefined);

    page.once('close', () => this.detachFromPage(page));
  }

  detachFromPage(page: Page): void {
    this.detachListeners(page);
    this.stopNavigation.get(page)?.();
    this.stopNavigation.delete(page);
    this.attachedPages.delete(page);
    this.storage.delete(page);
    this.idGenerators.delete(page);
  }

  startContextCollection(context: BrowserContext): void {
    // 幂等：同一 context 重复启动时不重复注册监听器。
    if (this.context === context && this.contextPageHandler) return;
    // context 切换（重连/重启）时先释放旧监听与旧页面采集状态。
    if (this.context || this.contextPageHandler) {
      this.dispose();
    }
    this.context = context;
    for (const page of context.pages()) this.attachToPage(page);
    const onPage = (page: Page): void => this.attachToPage(page);
    this.contextPageHandler = onPage;
    context.on('page', onPage);
  }

  dispose(): void {
    if (this.contextPageHandler && this.context) {
      this.context.off('page', this.contextPageHandler);
    }
    this.contextPageHandler = null;
    const pagesToDetach = new Set<Page>(this.attachedPages);
    if (this.context) {
      try {
        for (const page of this.context.pages()) {
          pagesToDetach.add(page);
        }
      } catch {
        /* closed */
      }
    }
    for (const page of pagesToDetach) this.detachFromPage(page);
    this.context = null;
  }

  hasPage(page: Page): boolean {
    return this.storage.has(page);
  }

  getData(page: Page, includeHistory = false): T[] {
    const navigations = this.storage.get(page);
    if (!navigations) return [];
    if (!includeHistory) return navigations[0] ?? [];
    const data: T[] = [];
    for (let i = this.maxNavigationSaved - 1; i >= 0; i--)
      if (navigations[i]) data.push(...navigations[i]!);
    return data;
  }

  getById(page: Page, id: number): T | undefined {
    for (const nav of this.storage.get(page) ?? []) {
      const found = nav.find(item => item.stableId === id);
      if (found) return found;
    }
    return undefined;
  }

  findStableId(page: Page, predicate: (item: T) => boolean): number {
    for (const nav of this.storage.get(page) ?? []) {
      const found = nav.find(predicate);
      if (found) return found.stableId;
    }
    return -1;
  }

  clear(page: Page): void {
    const navigations = this.storage.get(page);
    if (!navigations) return;
    navigations.length = 0;
    navigations.push([]);
    this.idGenerators.set(page, this.createIdGenerator());
  }

  protected createIdGenerator(): () => number {
    let i = 1;
    return () => {
      if (i === Number.MAX_SAFE_INTEGER) i = 0;
      return i++;
    };
  }
}
