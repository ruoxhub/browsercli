/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */
import type {BrowserContext, CDPSession, Frame, Page} from 'patchright';

export abstract class PageCollector<T extends {stableId: number}> {
  protected storage = new WeakMap<Page, T[][]>();
  protected idGenerators = new WeakMap<Page, () => number>();
  protected readonly maxNavigationSaved: number;

  private frameNavHandlers = new WeakMap<Page, (frame: Frame) => void>();
  private attachedPages = new Set<Page>();
  private contextPageHandler: ((page: Page) => void) | null = null;
  private context: BrowserContext | null = null;
  private cdpSessions = new WeakMap<Page, CDPSession>();
  private nwdListeners = new WeakMap<
    Page,
    (event: {frameId?: string}) => void
  >();
  private pendingSameDocNavs = new WeakMap<Page, number>();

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

    const onFrameNavigated = (frame: Frame): void => {
      if (frame !== page.mainFrame()) return;
      this.pendingSameDocNavs.set(
        page,
        (this.pendingSameDocNavs.get(page) ?? 0) - 1,
      );
      setImmediate(() => {
        if ((this.pendingSameDocNavs.get(page) ?? 0) < 0) {
          this.pendingSameDocNavs.set(page, 0);
          if (this.storage.has(page)) this.splitOnNavigation(page);
        }
      });
    };
    page.on('framenavigated', onFrameNavigated);
    this.frameNavHandlers.set(page, onFrameNavigated);

    void page
      .context()
      .newCDPSession(page)
      .then(async client => {
        if (!this.storage.has(page)) {
          void client.detach().catch(() => undefined);
          return;
        }
        this.cdpSessions.set(page, client);
        let mainFrameId: string | undefined;
        try {
          const {frameTree} = (await client.send('Page.getFrameTree')) as {
            frameTree?: {frame?: {id?: string}};
          };
          mainFrameId = frameTree?.frame?.id;
        } catch {
          /* ignore */
        }
        const onNwid = (event: {frameId?: string} = {}): void => {
          if (mainFrameId && event.frameId && event.frameId !== mainFrameId)
            return;
          if ((this.pendingSameDocNavs.get(page) ?? 0) < 0)
            this.pendingSameDocNavs.set(page, 0);
        };
        client.on('Page.navigatedWithinDocument', onNwid as never);
        this.nwdListeners.set(page, onNwid);
        void client.send('Page.enable').catch(() => undefined);
      })
      .catch(() => undefined);

    page.once('close', () => this.detachFromPage(page));
  }

  detachFromPage(page: Page): void {
    this.detachListeners(page);
    const navHandler = this.frameNavHandlers.get(page);
    if (navHandler) {
      try {
        page.off('framenavigated', navHandler);
      } catch {
        /* closed */
      }
      this.frameNavHandlers.delete(page);
    }
    const nwdListener = this.nwdListeners.get(page),
      cdpSession = this.cdpSessions.get(page);
    if (nwdListener && cdpSession) {
      try {
        cdpSession.off('Page.navigatedWithinDocument', nwdListener as never);
      } catch {
        /* detached */
      }
    }
    this.nwdListeners.delete(page);
    this.cdpSessions.delete(page);
    this.pendingSameDocNavs.delete(page);
    if (cdpSession) void cdpSession.detach().catch(() => undefined);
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
