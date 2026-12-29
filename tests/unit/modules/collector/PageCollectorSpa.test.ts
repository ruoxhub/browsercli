/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */
import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {PageCollector} from '../../../../src/modules/collector/PageCollector.js';

interface Tracked {
  stableId: number;
}

/** Minimal page mock wired like patchright: framenavigated + CDP document and same-document events. */
function makePage() {
  const pageListeners = new Map<string, (...args: unknown[]) => void>();
  const onceListeners = new Map<string, (...args: unknown[]) => void>();
  const cdpListeners = new Map<string, (event: unknown) => void>();
  const detachCalls: number[] = [];
  const mainFrame = {frameId: 'main'};
  const page = {
    mainFrame: () => mainFrame,
    on: (event: string, handler: (...args: unknown[]) => void) => {
      pageListeners.set(event, handler);
    },
    once: (event: string, handler: (...args: unknown[]) => void) => {
      onceListeners.set(event, handler);
    },
    off: (event: string, handler: (...args: unknown[]) => void) => {
      if (pageListeners.get(event) === handler) pageListeners.delete(event);
    },
    context: () => ({
      newCDPSession: async () => ({
        on: (event: string, handler: (e: unknown) => void) => {
          cdpListeners.set(event, handler);
        },
        off: () => undefined,
        send: async (method: string) => {
          sent.push(method);
          if (method === 'Page.getFrameTree') {
            return {frameTree: {frame: {id: 'main'}}};
          }
          return {};
        },
        detach: async () => {
          detachCalls.push(1);
        },
      }),
      pages: () => [page],
    }),
  };
  const sent: string[] = [];
  const emitFrameNav = (frame: unknown) =>
    pageListeners.get('framenavigated')?.(frame);
  const commitNavigation = (parentId?: string) =>
    cdpListeners.get('Page.frameNavigated')?.({frame: {parentId}});
  const emitNwid = (frameId = 'main') =>
    cdpListeners.get('Page.navigatedWithinDocument')?.({frameId});
  const closePage = () => onceListeners.get('close')?.();
  return {
    page,
    emitFrameNav,
    commitNavigation,
    emitNwid,
    closePage,
    mainFrame,
    sent,
    detachCalls,
  };
}

class TestCollector extends PageCollector<Tracked> {
  splitCount = 0;
  useRealSplit = false;
  attachedCount = 0;
  detachedCount = 0;
  protected attachListeners(page: unknown, navigations: Tracked[][]): void {
    this.attachedCount++;
    void page;
    void navigations;
  }
  protected detachListeners(): void {
    this.detachedCount++;
  }
  protected override splitOnNavigation(page: never): void {
    this.splitCount++;
    if (this.useRealSplit) super.splitOnNavigation(page);
  }
  record(page: unknown, stableId: number): void {
    const navs = this.storage.get(page as never);
    if (navs?.[0]) navs[0].push({stableId});
  }
}

/** Yield to the event loop between events from independent protocol sessions. */
const flush = () => new Promise<void>(resolve => setImmediate(() => resolve()));

describe('PageCollector SPA navigation handling', () => {
  it('does not split storage on same-document navigation (nwid arrives after framenavigated)', async () => {
    const {page, emitFrameNav, emitNwid, mainFrame} = makePage();
    const collector = new TestCollector();
    collector.attachToPage(page as never);

    await flush(); // let the CDP session attach resolve
    emitFrameNav(mainFrame);
    await flush();
    emitNwid(); // different protocol sessions can report the same event in different turns
    await flush();

    assert.equal(
      collector.splitCount,
      0,
      'SPA same-doc navigation must NOT split',
    );
  });

  it('splits storage on cross-document navigation (no nwid)', async () => {
    const {page, emitFrameNav, commitNavigation, mainFrame} = makePage();
    const collector = new TestCollector();
    collector.attachToPage(page as never);

    await flush();
    emitFrameNav(mainFrame);
    commitNavigation();
    await flush();

    assert.equal(collector.splitCount, 1, 'cross-doc navigation must split');
  });

  it('splits after a same-document navigation when a real navigation follows', async () => {
    const {page, commitNavigation, emitFrameNav, emitNwid, mainFrame} =
      makePage();
    const collector = new TestCollector();
    collector.attachToPage(page as never);

    await flush();
    // SPA route change
    emitFrameNav(mainFrame);
    emitNwid();
    await flush();
    assert.equal(collector.splitCount, 0);
    // then a real navigation
    emitFrameNav(mainFrame);
    commitNavigation();
    await flush();
    assert.equal(collector.splitCount, 1);
  });

  it('ignores sub-frame navigations entirely', async () => {
    const {page, commitNavigation, emitFrameNav} = makePage();
    const collector = new TestCollector();
    collector.attachToPage(page as never);

    await flush();
    emitFrameNav({frameId: 'iframe-1'});
    commitNavigation('main');
    await flush();

    assert.equal(collector.splitCount, 0);
  });

  it('does not let a sub-frame nwid cancel a pending main-frame split', async () => {
    const {page, commitNavigation, emitFrameNav, emitNwid, mainFrame} =
      makePage();
    const collector = new TestCollector();
    collector.attachToPage(page as never);

    await flush();
    // 主 frame 跨文档导航，同 tick 内子 frame 发 nwid（如 iframe pushState）。
    emitFrameNav(mainFrame);
    commitNavigation();
    emitNwid('iframe-1');
    await flush();

    assert.equal(
      collector.splitCount,
      1,
      'sub-frame nwid must not cancel the main-frame cross-doc split',
    );
  });

  it('handles rapid successive same-doc navigations', async () => {
    const {page, emitFrameNav, emitNwid, mainFrame} = makePage();
    const collector = new TestCollector();
    collector.attachToPage(page as never);

    await flush();
    emitFrameNav(mainFrame);
    emitNwid();
    emitFrameNav(mainFrame);
    emitNwid();
    emitFrameNav(mainFrame);
    emitNwid();
    await flush();

    assert.equal(collector.splitCount, 0);
  });

  it('detaches a CDP session that resolves after the page closed', async () => {
    const {page, closePage, detachCalls} = makePage();
    const collector = new TestCollector();
    collector.attachToPage(page as never);
    closePage(); // page detaches before newCDPSession resolves
    await flush();
    assert.equal(detachCalls.length, 1, 'late session must be detached');
    collector.dispose();
  });

  it('detaches every tracked page on dispose()', async () => {
    const {page, detachCalls} = makePage();
    const collector = new TestCollector();
    const context = {
      pages: () => [page],
      on: () => undefined,
      off: () => undefined,
    };
    collector.startContextCollection(context as never);
    await flush();
    detachCalls.length = 0; // 忽略 attach 期间可能发生的 detach

    collector.dispose();

    assert.equal(
      detachCalls.length,
      1,
      'dispose 必须解挂已注册页面的 CDP 会话（重连路径不再泄漏）',
    );
  });

  it('startContextCollection is idempotent on same context and disposes old context on switch', async () => {
    const p1 = makePage();
    const p2 = makePage();
    const makeContext = (pages: unknown[]) => {
      const pageHandlers: Array<(p: unknown) => void> = [];
      return {
        pageHandlers,
        pages: () => pages,
        on: (event: string, fn: (p: unknown) => void) => {
          if (event === 'page') pageHandlers.push(fn);
        },
        off: (event: string, fn: (p: unknown) => void) => {
          if (event === 'page') {
            const idx = pageHandlers.indexOf(fn);
            if (idx >= 0) pageHandlers.splice(idx, 1);
          }
        },
      };
    };
    const ctx1 = makeContext([p1.page]);
    const ctx2 = makeContext([p2.page]);
    const collector = new TestCollector();

    collector.startContextCollection(ctx1 as never);
    collector.startContextCollection(ctx1 as never);
    assert.equal(ctx1.pageHandlers.length, 1);
    assert.equal(collector.attachedCount, 1);

    await flush();
    p1.detachCalls.length = 0;

    collector.startContextCollection(ctx2 as never);
    assert.equal(ctx1.pageHandlers.length, 0);
    assert.equal(p1.detachCalls.length, 1);
    assert.equal(collector.detachedCount, 1);
    assert.equal(ctx2.pageHandlers.length, 1);
    assert.equal(collector.attachedCount, 2);
    assert.equal(collector.hasPage(p1.page as never), false);
    assert.equal(collector.hasPage(p2.page as never), true);

    collector.dispose();
  });

  it('disposes manually attached pages outside the default context', async () => {
    const iso = makePage();
    const collector = new TestCollector();
    const defaultCtx = {
      pages: () => [],
      on: () => undefined,
      off: () => undefined,
    };
    collector.startContextCollection(defaultCtx as never);
    collector.attachToPage(iso.page as never);
    await flush();
    iso.detachCalls.length = 0;

    collector.dispose();
    assert.equal(iso.detachCalls.length, 1);
    assert.equal(collector.hasPage(iso.page as never), false);
  });

  it('caps navigation buckets strictly at maxNavigationSaved and supports single-page queries', async () => {
    const {page, emitFrameNav, commitNavigation, mainFrame} = makePage();
    const other = makePage();
    const collector = new TestCollector(3);
    collector.useRealSplit = true;
    collector.attachToPage(page as never);
    collector.attachToPage(other.page as never);
    await flush();

    for (let nav = 1; nav <= 4; nav++) {
      collector.record(page, nav);
      if (nav < 4) {
        emitFrameNav(mainFrame);
        commitNavigation();
        await flush();
      }
    }
    collector.record(other.page, 99);

    assert.deepEqual(
      collector.getData(page as never, false).map(t => t.stableId),
      [4],
    );
    assert.deepEqual(
      collector.getData(page as never, true).map(t => t.stableId),
      [2, 3, 4],
    );
    assert.equal(collector.getById(page as never, 1), undefined);
    assert.equal(collector.getById(page as never, 2)?.stableId, 2);
    assert.equal(collector.getById(page as never, 99), undefined);
    assert.equal(
      collector.findStableId(page as never, t => t.stableId === 3),
      3,
    );
    assert.equal(
      collector.findStableId(page as never, t => t.stableId === 99),
      -1,
    );

    collector.clear(page as never);
    assert.deepEqual(collector.getData(page as never, true), []);
    collector.record(page, 10);
    assert.equal(collector.getById(page as never, 10)?.stableId, 10);

    collector.dispose();
  });
});
