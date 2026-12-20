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
    this.storage.delete(page);
    this.idGenerators.delete(page);
  }

  startContextCollection(context: BrowserContext): void {
    this.context = context;
    for (const page of context.pages()) this.attachToPage(page);
    const onPage = (page: Page): void => this.attachToPage(page);
    this.contextPageHandler = onPage;
    context.on('page', onPage);
  }

  dispose(): void {
    if (this.contextPageHandler && this.context)
      this.context.off('page', this.contextPageHandler);
    this.contextPageHandler = null;
    if (this.context) {
      let pages: Page[] = [];
      try {
        pages = this.context.pages();
      } catch {
        /* closed */
      }
      for (const page of pages) this.detachFromPage(page);
    }
    this.context = null;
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

  getNavigations(page: Page): T[][] | undefined {
    return this.storage.get(page);
  }

  getById(id: number, pages: Page[]): T | undefined {
    return this.findBy(pages, item => item.stableId === id);
  }

  findBy(pages: Page[], predicate: (item: T) => boolean): T | undefined {
    for (const page of pages) {
      for (const nav of this.storage.get(page) ?? []) {
        const found = nav.find(predicate);
        if (found) return found;
      }
    }
    return undefined;
  }

  clear(page: Page): void {
    const navigations = this.storage.get(page);
    if (!navigations) return;
    navigations.length = 0;
    navigations.push([]);
    this.idGenerators.set(page, this.createIdGenerator());
  }

  seedPageData(page: Page, navigations: T[][]): void {
    const existing = this.storage.get(page);
    if (existing) {
      existing.length = 0;
      existing.push(...navigations);
    } else this.storage.set(page, navigations);
  }

  protected createIdGenerator(): () => number {
    let i = 1;
    return () => {
      if (i === Number.MAX_SAFE_INTEGER) i = 0;
      return i++;
    };
  }
}
