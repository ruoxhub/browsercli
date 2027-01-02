/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import type {Page} from 'patchright';

import {loadStaticToolsManifest} from '../../../src/cli/tools-manifest-loader.js';
import {ServiceWorkerHistory} from '../../../src/modules/browser/ServiceWorkerHistory.js';
import {STATIC_TOOL_HANDLERS} from '../../../src/tools/generated-tools-index.js';
import {
  definePageTool,
  isPageToolDefinition,
} from '../../../src/tools/ToolDefinition.js';
import {ToolManifest} from '../../../src/tools/ToolManifest.js';
import {type ToolMeta} from '../../../src/tools/ToolManifest.js';
import {ErrorCodes, ToolError} from '../../../src/utils/errors.js';
import {PageHealthTracker} from '../../../src/worker/context/PageHealthTracker.js';
import {SessionContext} from '../../../src/worker/SessionContext.js';
import {ToolExecutor} from '../../../src/worker/ToolExecutor.js';
import {
  createConnectedSession,
  createFakeBrowserPage,
  createFakeFrame,
} from '../helpers/fakeBrowserFixtures.js';

const BROWSER_SCOPED_TOOLS = new Set([
  'list_pages',
  'select_page',
  'close_page',
  'new_page',
  'check_browser_health',
  'list_persistent_hooks',
  'wasm_dump',
  'list_targets',
  'dump_target_scripts',
  'install_extension',
  'uninstall_extension',
  'list_extensions',
  'reload_extension',
  'trigger_extension_action',
]);

const STATELESS_TOOLS = new Set([
  'diagnose_environment',
  'collection_diff',
  'validate_scenario',
  'export_scripts',
  'analyze_bundle',
  'trace_module_imports',
  'trace_source_location',
  'compare_screenshots',
  'inspect_network_capture',
  'compare_static_and_observed_endpoints',
  'compare_captures',
]);

function createFakePage(initialUrl: string) {
  let currentUrl = initialUrl;
  const navigatedUrls: string[] = [];
  const mainFrame = createFakeFrame({
    url: () => currentUrl,
    name: `main:${initialUrl}`,
    parentFrame: () => null,
    evaluate: async () => ({}),
  });
  const childFrame = createFakeFrame({
    url: () => `${currentUrl}iframe`,
    name: `child:${initialUrl}`,
    parentFrame: () => mainFrame,
    evaluate: async () => ({}),
  });
  const page = createFakeBrowserPage({
    url: () => currentUrl,
    title: async () => `Title:${currentUrl}`,
    evaluate: async () => 'scrolled',
    goto: async (url: string) => {
      currentUrl = url;
      navigatedUrls.push(url);
    },
    mainFrame,
    frames: [mainFrame, childFrame],
    viewport: null,
    getNavigatedUrls: () => navigatedUrls,
  });
  mainFrame.page = () => page;
  childFrame.page = () => page;
  return page;
}

describe('pageId multi-tab routing across browsercli tools', () => {
  it('selects the foreground tab on attach and rechecks only after selection closes', async () => {
    let focused = 2;
    let probes = 0;
    const pages = [0, 1, 2].map(index =>
      createFakeBrowserPage({
        evaluate: async () => {
          probes++;
          return {hasFocus: index === focused, visibilityState: 'visible'};
        },
      }),
    );
    const {session} = await createConnectedSession({
      config: {browserURL: 'http://localhost:9222'},
      pages: () => pages,
    });
    try {
      const executor = new ToolExecutor({session});
      const list = ToolManifest.default().get('list_pages')!;
      assert.equal(session.getSelectedPage(), pages[2]);
      const initialProbes = probes;
      focused = 1;
      await executor.execute(list, {});
      assert.equal(probes, initialProbes);
      assert.equal(session.getSelectedPage(), pages[2]);
      await pages[2].close();
      await executor.execute(list, {});
      assert.equal(session.getSelectedPage(), pages[1]);
      await pages[1].close();
      await pages[0].close();
      await assert.rejects(
        executor.execute(ToolManifest.default().get('navigate_page')!, {
          type: 'reload',
        }),
        {code: ErrorCodes.PAGE_REQUIRED},
      );
    } finally {
      await session.dispose();
    }
  });

  it('falls back to a unique visible page and then the first live page', async () => {
    const pages = ['hidden', 'visible', 'hidden'].map(visibilityState =>
      createFakeBrowserPage({
        evaluate: async () => ({hasFocus: false, visibilityState}),
      }),
    );
    const {session} = await createConnectedSession({
      config: {autoConnect: true},
      pages: () => pages,
    });
    try {
      assert.equal(session.getSelectedPage(), pages[1]);
      await session.closePage({pageId: session.getPageId(pages[1])});
      assert.equal(session.getSelectedPage(), pages[0]);
    } finally {
      await session.dispose();
    }
  });

  it('assigns explicit scope to all 107 tools and exposes optional pageId on every page-scoped tool', async () => {
    const manifest = loadStaticToolsManifest();
    assert.ok(manifest, 'tools-manifest.json must exist');
    const manifestByName = new Map(manifest.tools.map(t => [t.name, t]));

    let pageScopedCount = 0;
    let browserScopedCount = 0;
    let statelessCount = 0;

    for (const def of Object.values(STATIC_TOOL_HANDLERS)) {
      assert.ok(
        def.scope === 'page' ||
          def.scope === 'browser' ||
          def.scope === 'stateless',
        `tool "${def.name}" must declare an explicit scope (page/browser/stateless)`,
      );

      const meta = manifestByName.get(def.name);
      assert.ok(meta, `tool "${def.name}" must exist in tools-manifest.json`);

      if (def.scope === 'page') {
        pageScopedCount += 1;
        assert.ok(
          isPageToolDefinition(def),
          `${def.name} must satisfy isPageToolDefinition`,
        );
        assert.ok(
          'pageId' in def.schema,
          `page-scoped tool "${def.name}" must include pageId in schema`,
        );
        const pageIdSpec = meta.argSpecs.pageId;
        assert.ok(
          pageIdSpec,
          `page-scoped tool "${def.name}" must expose pageId in tools-manifest.json`,
        );
        assert.equal(pageIdSpec.type, 'string', def.name);
        assert.equal(pageIdSpec.required, false, def.name);
      } else if (def.scope === 'browser') {
        browserScopedCount += 1;
        assert.ok(
          BROWSER_SCOPED_TOOLS.has(def.name),
          `unexpected browser-scoped tool "${def.name}"`,
        );
        if (def.name !== 'select_page' && def.name !== 'close_page') {
          assert.equal(
            meta.argSpecs.pageId,
            undefined,
            `browser-scoped tool "${def.name}" should not inject pageId`,
          );
        }
      } else {
        statelessCount += 1;
        assert.ok(
          STATELESS_TOOLS.has(def.name),
          `unexpected stateless tool "${def.name}"`,
        );
        assert.equal(
          meta.argSpecs.pageId,
          undefined,
          `stateless tool "${def.name}" should not inject pageId`,
        );
      }
    }

    assert.equal(pageScopedCount, 82);
    assert.equal(browserScopedCount, 14);
    assert.equal(statelessCount, 11);
  });

  it('reports the clicked tab without switching the selected page', async t => {
    const pageA = createFakePage('https://a.example/');
    const pageB = createFakePage('https://b.example/');
    const clicked: string[] = [];
    pageB.mainFrame().locator = (selector: string) => ({
      click: async () => clicked.push(selector),
    });
    const {session} = await createConnectedSession({
      pages: () => [pageA, pageB],
    });
    t.after(() => session.dispose());
    session.selectPage(pageA);
    const pageId = session.getPageId(pageB);
    const result = (await new ToolExecutor({session}).execute(
      ToolManifest.default().get('click')!,
      {pageId, selector: '#submit'},
    )) as {structuredContent: Record<string, unknown>};
    assert.deepEqual(clicked, ['#submit']);
    assert.equal(session.getSelectedPage(), pageA);
    assert.deepEqual(result.structuredContent._tabContext, {
      pageId,
      tabIndex: 1,
      title: null,
      url: 'https://b.example/',
    });
  });

  it('omits selected page metadata from Service Worker history', async t => {
    const page = createFakePage('https://selected.example/');
    const {session} = await createConnectedSession({pages: () => [page]});
    t.after(() => session.dispose());
    assert.equal(session.getSelectedPage(), page);
    const history = t.mock.method(
      session,
      'getServiceWorkerHistory',
      async () => new ServiceWorkerHistory(),
    );
    const result = (await new ToolExecutor({session}).execute(
      ToolManifest.default().get('list_network_requests')!,
      {serviceWorkerId: 'sw-1'},
    )) as {structuredContent: Record<string, unknown>};
    assert.deepEqual(history.mock.calls[0].arguments, ['sw-1']);
    assert.equal(result.structuredContent.success, true);
    assert.equal('_tabContext' in result.structuredContent, false);
  });

  it('routes navigate_page, resize_page, list_frames, and select_frame via pageId without switching selectedPage', async () => {
    const session = new SessionContext();
    const pageA = createFakePage('https://a.example/');
    const pageB = createFakePage('https://b.example/');
    session.setPages([pageA as unknown as Page, pageB as unknown as Page]);
    session.selectPage(pageA as unknown as Page);

    const pageAId = session.getPageId(pageA as unknown as Page);
    const pageBId = session.getPageId(pageB as unknown as Page);
    assert.equal(pageAId, '1');
    assert.equal(pageBId, '2');
    const executor = new ToolExecutor({session});

    // 1. navigate_page targeting page 2 using numeric pageId (2)
    const navMeta = ToolManifest.default().get('navigate_page')!;
    const navRes = (await executor.execute(navMeta, {
      url: 'https://b-next.example/',
      pageId: 2,
    })) as {structuredContent: Record<string, unknown>};

    assert.equal(navRes.structuredContent.success, true);
    assert.deepEqual(pageB.getNavigatedUrls(), ['https://b-next.example/']);
    assert.deepEqual(pageA.getNavigatedUrls(), []);
    assert.equal(session.getSelectedPage(), pageA as unknown as Page);

    // 2. resize_page targeting page 2 using legacy "page-2" prefix (backward compatible)
    const resizeMeta = ToolManifest.default().get('resize_page')!;
    await executor.execute(resizeMeta, {
      width: 1440,
      height: 900,
      pageId: 'page-2',
    });
    assert.deepEqual(pageB.getViewport(), {width: 1440, height: 900});
    assert.equal(pageA.getViewport(), null);
    assert.equal(session.getSelectedPage(), pageA as unknown as Page);

    // 3. select_frame on page-2 does not mutate page-1's selected frame
    const selectFrameMeta = ToolManifest.default().get('select_frame')!;
    const listFramesMeta = ToolManifest.default().get('list_frames')!;
    await executor.execute(selectFrameMeta, {frameIdx: 1, pageId: pageBId});

    const framesA = (await executor.execute(listFramesMeta, {
      pageId: pageAId,
    })) as {
      structuredContent: {data: {selectedIndex: number}; _tabContext?: unknown};
    };
    const framesB = (await executor.execute(listFramesMeta, {
      pageId: pageBId,
    })) as {
      structuredContent: {data: {selectedIndex: number}; _tabContext?: unknown};
    };

    // pageA still has main frame (index 0) selected, pageB has child frame (index 1)
    assert.equal(framesA.structuredContent.data.selectedIndex, 0);
    assert.equal(framesB.structuredContent.data.selectedIndex, 1);
    assert.equal(session.getSelectedPage(), pageA as unknown as Page);

    const target = {
      pageId: pageBId,
      tabIndex: 1,
      url: 'https://b-next.example/',
      title: null,
    };
    assert.deepEqual(navRes.structuredContent._tabContext, target);
    assert.deepEqual(framesA.structuredContent._tabContext, {
      pageId: pageAId,
      tabIndex: 0,
      url: 'https://a.example/',
      title: null,
    });
    assert.deepEqual(framesB.structuredContent._tabContext, target);
  });

  it('routes list_network_requests and clear_network_requests via pageId using targetPage-bound NetworkServices', async () => {
    const session = new SessionContext();
    const pageA = createFakePage('https://a.example/');
    const pageB = createFakePage('https://b.example/');
    session.setPages([pageA as unknown as Page, pageB as unknown as Page]);
    session.selectPage(pageA as unknown as Page);

    const pageBId = session.getPageId(pageB as unknown as Page);
    const executor = new ToolExecutor({session});

    const listNetMeta = ToolManifest.default().get('list_network_requests')!;
    const listRes = (await executor.execute(listNetMeta, {
      pageId: pageBId,
    })) as {
      structuredContent: {
        success: boolean;
        data: {targetPageId: string; targetPageIdx: number};
      };
    };

    assert.equal(listRes.structuredContent.success, true);
    assert.equal(listRes.structuredContent.data.targetPageId, pageBId);
    assert.equal(listRes.structuredContent.data.targetPageIdx, 1);
    assert.equal(session.getSelectedPage(), pageA as unknown as Page);

    const clearNetMeta = ToolManifest.default().get('clear_network_requests')!;
    const clearRes = (await executor.execute(clearNetMeta, {
      pageId: pageBId,
    })) as {
      structuredContent: {
        success: boolean;
        data: {targetPageId: string; targetPageIdx: number};
      };
    };
    assert.equal(clearRes.structuredContent.success, true);
    assert.equal(clearRes.structuredContent.data.targetPageId, pageBId);
    assert.equal(clearRes.structuredContent.data.targetPageIdx, 1);
  });

  it('isolates dialog blocking, page health, _tabContext, and page-level concurrency per pageId', async () => {
    const session = new SessionContext({
      healthTracker: new PageHealthTracker(),
    });
    const pageA = createFakePage('https://a.example/');
    const pageB = createFakePage('https://b.example/');
    session.setPages([pageA as unknown as Page, pageB as unknown as Page]);
    session.selectPage(pageA as unknown as Page);

    const pageAId = session.getPageId(pageA as unknown as Page);
    const pageBId = session.getPageId(pageB as unknown as Page);

    // Put pageA in dialog-blocked + unhealthy state while pageB stays healthy
    pageA.emitDialog({type: () => 'alert', message: () => 'blocking'});
    session.healthTracker.recordTimeout(pageAId);
    session.healthTracker.recordTimeout(pageAId);
    session.healthTracker.recordTimeout(pageAId);
    assert.equal(session.healthTracker.isPageHealthy(pageAId), false);
    assert.equal(session.healthTracker.isPageHealthy(pageBId), true);

    const probeTool = definePageTool({
      name: 'page_probe_isolation',
      description: 'Probe isolation',
      annotations: {category: 'pages' as never, readOnlyHint: true},
      blockedByDialog: true,
      concurrency: 'page',
      schema: {},
      handler: async (request, response) => {
        response.setStructuredContent({
          success: true,
          routedPageId: request.page.id,
        });
      },
    });

    const executor = new ToolExecutor({
      session,
      staticHandlers: {'./probe.js:probeTool': probeTool as never},
    });
    const probeMeta: ToolMeta = {
      name: 'page_probe_isolation',
      description: 'Probe',

      argSpecs: {
        pageId: {type: 'string', required: false, description: 'pageId'},
      },
      modulePath: './probe.js',
      handlerName: 'probeTool',
      domain: 'probe',
      profile: 'workflow',
      requirements: {page: 'selected'},
    };

    // Calling without pageId targets unhealthy pageA -> fails PAGE_UNRESPONSIVE
    await assert.rejects(
      executor.execute(probeMeta, {}),
      (err: unknown) =>
        err instanceof ToolError && err.code === ErrorCodes.PAGE_UNRESPONSIVE,
    );

    // Calling with --pageId pageB bypasses pageA's unhealthy + dialog state and reports pageB in _tabContext
    const resB = (await executor.execute(probeMeta, {
      pageId: pageBId,
    })) as {
      structuredContent: {
        routedPageId: string;
        _tabContext?: {pageId: string; tabIndex: number; url: string};
      };
    };
    assert.equal(resB.structuredContent.routedPageId, pageBId);
    assert.equal(resB.structuredContent._tabContext?.pageId, pageBId);
    assert.equal(resB.structuredContent._tabContext?.tabIndex, 1);
    assert.equal(resB.structuredContent._tabContext?.url, 'https://b.example/');
    // pageA remains unhealthy and selected
    assert.equal(session.healthTracker.isPageHealthy(pageAId), false);
    assert.equal(session.getSelectedPage(), pageA as unknown as Page);
  });

  it('runs page-scoped tools on different pageIds concurrently while serializing the same pageId', async () => {
    const session = new SessionContext({
      healthTracker: new PageHealthTracker(),
    });
    const pageA = createFakePage('https://a.example/');
    const pageB = createFakePage('https://b.example/');
    session.setPages([pageA as unknown as Page, pageB as unknown as Page]);
    session.selectPage(pageA as unknown as Page);

    const pageAId = session.getPageId(pageA as unknown as Page);
    const pageBId = session.getPageId(pageB as unknown as Page);

    const events: string[] = [];
    let releaseA!: () => void;
    const gateA = new Promise<void>(resolve => {
      releaseA = resolve;
    });

    let markStarted!: () => void;
    const started = new Promise<void>(resolve => {
      markStarted = resolve;
    });
    const slowProbe = definePageTool({
      name: 'slow_page_probe',
      description: 'Slow probe',
      annotations: {category: 'pages' as never, readOnlyHint: true},
      concurrency: 'page',
      schema: {},
      handler: async (request, response) => {
        events.push(`start:${request.page.id}`);
        if (request.page.id === pageAId) {
          markStarted();
          await gateA;
        }
        events.push(`end:${request.page.id}`);
        response.setStructuredContent({ok: true, pageId: request.page.id});
      },
    });

    const executor = new ToolExecutor({
      session,
      staticHandlers: {'./slow.js:slowProbe': slowProbe as never},
    });
    const slowMeta: ToolMeta = {
      name: 'slow_page_probe',
      description: 'Slow',

      argSpecs: {
        pageId: {type: 'string', required: false, description: 'pageId'},
      },
      modulePath: './slow.js',
      handlerName: 'slowProbe',
      domain: 'probe',
      profile: 'workflow',
    };

    const callA = executor.execute(slowMeta, {pageId: pageAId});
    await started;
    // Call targeting pageB must complete while pageA is still blocked
    await executor.execute(slowMeta, {pageId: pageBId});
    assert.deepEqual(events, [
      `start:${pageAId}`,
      `start:${pageBId}`,
      `end:${pageBId}`,
    ]);

    releaseA();
    await callA;
    assert.deepEqual(events, [
      `start:${pageAId}`,
      `start:${pageBId}`,
      `end:${pageBId}`,
      `end:${pageAId}`,
    ]);
  });

  it('rejects page tools with PAGE_REQUIRED when a connected browser has no pages', async () => {
    const {session} = await createConnectedSession();
    const executor = new ToolExecutor({session});
    const calls = {
      emulate: {colorScheme: 'light'},
      navigate_page: {type: 'reload'},
      wait_for: {text: ['Ready']},
      take_snapshot: {},
      record_start: {},
      get_css_styles: {selector: '.btn'},
      reveal_in_devtools: {selector: '.btn'},
      detect_captcha: {},
      create_hook: {type: 'fetch', inject: true},
    };
    for (const [name, params] of Object.entries(calls)) {
      await assert.rejects(
        executor.execute(ToolManifest.default().get(name)!, params),
        {
          code: ErrorCodes.PAGE_REQUIRED,
        },
        name,
      );
    }
  });

  it('rejects unknown/closed pageId with PAGE_NOT_FOUND and preserves offline fallback for requirePage=false tools', async () => {
    const session = new SessionContext();
    const executor = new ToolExecutor({session});

    // Hybrid tool create_hook works offline when pageId is omitted
    const createHookMeta = ToolManifest.default().get('create_hook')!;
    const hookRes = (await executor.execute(createHookMeta, {
      type: 'fetch',
    })) as {structuredContent: {success: boolean; data: {hookId: string}}};
    assert.equal(hookRes.structuredContent.success, true);
    assert.equal('_tabContext' in hookRes.structuredContent, false);

    const hookId = hookRes.structuredContent.data.hookId;
    assert.ok(hookId);
    for (const name of ['get_hook_data', 'list_created_hooks', 'remove_hook']) {
      const result = (await executor.execute(
        ToolManifest.default().get(name)!,
        {
          hookId,
        },
      )) as {
        structuredContent: {success: boolean};
      };
      assert.equal(result.structuredContent.success, true, name);
    }

    // Passing an unknown pageId to create_hook strictly fails with PAGE_NOT_FOUND
    await assert.rejects(
      executor.execute(createHookMeta, {
        type: 'fetch',
        pageId: 'page-999',
      }),
      (err: unknown) =>
        err instanceof ToolError && err.code === ErrorCodes.PAGE_NOT_FOUND,
    );

    // Passing an unknown pageId to select_page (browser tool) goes through select_page's own NOT_FOUND error
    const selectPageMeta = ToolManifest.default().get('select_page')!;
    await assert.rejects(
      executor.execute(selectPageMeta, {pageId: 'page-999'}),
      (err: unknown) =>
        err instanceof ToolError && err.code === ErrorCodes.NOT_FOUND,
    );
  });
});
