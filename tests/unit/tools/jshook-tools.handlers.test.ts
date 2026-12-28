/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import assert from 'node:assert';
import {materializeResponseIntent} from '../../../src/worker/ToolResponse.js';
import {describe, it} from 'node:test';

import {collectCode, collectionDiff} from '../../../src/tools/collector.js';
import {
  findClickableElements,
  getDomStructure,
  queryDom,
} from '../../../src/tools/dom.js';
import {
  createHook,
  getHookData,
  injectHook,
  removeHook,
} from '../../../src/tools/hook.js';
import {click} from '../../../src/tools/input.js';
import {checkBrowserHealth, waitForElement} from '../../../src/tools/page.js';
import {ToolError} from '../../../src/utils/errors.js';

type RuntimeMethod = (...args: unknown[]) => unknown;

interface ToolResponseHarness {
  lines: string[];
  appendResponseLine(value: string): void;
  setIncludePages(): void;
  setIncludeNetworkRequests(): void;
  setIncludeConsoleData(): void;
  attachImage(): void;
  attachNetworkRequest(): void;
  attachConsoleMessage(): void;
  setIncludeWebSocketConnections(): void;
  attachWebSocket(): void;
  emit(intent: Parameters<typeof materializeResponseIntent>[0]): void;
  setStructuredContent(): void;
}

interface ToolDefinitionHarness {
  scope: string;
  handler(
    request: {params: unknown; page?: object},
    response: ToolResponseHarness,
    context: object,
    runtime: RuntimeHarness,
  ): Promise<void>;
}

interface RuntimeHarness {
  collector: {
    collect: RuntimeMethod;
    getFilesByPattern: RuntimeMethod;
    getCollectedFilesSummary: RuntimeMethod;
    getTopPriorityFiles: RuntimeMethod;
    getActivePage: RuntimeMethod;
    getStatus: RuntimeMethod;
    setPageResolver: RuntimeMethod;
  };
  hookManager: {
    create: RuntimeMethod;
    getHook: RuntimeMethod;
    getAllHooks: RuntimeMethod;
    getAllKnownHookIds: RuntimeMethod;
    getRecords: RuntimeMethod;
    exportData: RuntimeMethod;
    getStats: RuntimeMethod;
    remove: RuntimeMethod;
    injectPageHook: RuntimeMethod;
    syncHookData: RuntimeMethod;
    listHooks: RuntimeMethod;
    removeHook: RuntimeMethod;
  };
  browserManager: {
    getBrowser: RuntimeMethod;
  };
}

const createMockLocator = () => ({
  first: () => ({
    evaluate: async (_fn: unknown) => ({
      found: true,
      nodeName: 'DIV',
      attributes: {},
      textContent: 'DIV content',
      boundingBox: {x: 0, y: 0, width: 10, height: 10},
      visible: true,
      tagName: 'div',
    }),
    click: async () => undefined,
    fill: async () => undefined,
  }),
  count: async () => 1,
  evaluate: async (_fn: unknown) => ({
    found: true,
    nodeName: 'DIV',
    tagName: 'div',
  }),
  evaluateAll: async (_fn: unknown) => [{found: true, nodeName: 'SPAN'}],
  click: async () => undefined,
  hover: async () => undefined,
  fill: async () => undefined,
  selectOption: async () => undefined,
  pressSequentially: async () => undefined,
  waitFor: async () => undefined,
  boundingBox: async () => ({x: 10, y: 10, width: 100, height: 100}),
  setInputFiles: async () => undefined,
});

const defaultMockPage = {
  locator: () => createMockLocator(),
  mainFrame: () => mockFrame,
  setUserAgent: async () => undefined,
  url: () => 'https://example.com/dashboard',
  title: async () => 'Dashboard',
  goto: async () => undefined,
  click: async () => undefined,
  type: async () => undefined,
  waitForSelector: async () => ({}),
  isClosed: () => false,
  context: () => ({
    cookies: async () => [],
    clearCookies: async () => undefined,
    addCookies: async () => undefined,
    newCDPSession: async () => ({
      on: () => undefined,
      off: () => undefined,
      send: async (method: string) => {
        if (method === 'Runtime.evaluate') {
          return {result: {value: undefined}};
        }
        return {};
      },
      detach: async () => undefined,
    }),
  }),
  evaluate: async () => undefined,
  once: () => undefined,
  on: () => undefined,
  off: () => undefined,
  removeListener: () => undefined,
};

const mockFrame = {
  page: () => defaultMockPage,
  locator: () => createMockLocator(),
  evaluate: async (fnOrScript: unknown) => {
    if (typeof fnOrScript === 'function') {
      const fnStr = fnOrScript.toString();
      if (fnStr.includes('__hookStore')) {
        throw new Error('No in-page hook store');
      }
      return {
        found: true,
        nodeName: 'DIV',
        elements: [{found: true, nodeName: 'SPAN'}],
      };
    }
    if (typeof fnOrScript === 'string' && fnOrScript.includes('__hookStore')) {
      throw new Error('No in-page hook store');
    }
    return {
      found: true,
      nodeName: 'DIV',
      elements: [{found: true, nodeName: 'SPAN'}],
    };
  },
};

// check_browser_health 等工具会优先用 context.getSelectedPage()；
// 需要模拟"无选中页面"的用例可把它临时置空。
let selectedPageOverride: unknown = defaultMockPage;

const createMockRuntime = (): RuntimeHarness => {
  const hookManager: RuntimeHarness['hookManager'] = {
    create: () => undefined,
    getHook: () => undefined,
    getAllHooks: () => [],
    getAllKnownHookIds: () => ['h1', 'xhr-hook-2', 'websocket-hook-3'],
    getRecords: () => [],
    exportData: () => ({}),
    getStats: () => ({}),
    remove: () => false,
    injectPageHook: async () => undefined,
    syncHookData: async (options?: {hookId?: string}) => {
      const ids = options?.hookId
        ? [options.hookId]
        : (hookManager.getAllKnownHookIds() as string[]);
      const out: Record<string, unknown[]> = {};
      for (const id of ids) {
        out[id] = (hookManager.getRecords(id) as unknown[]) ?? [];
      }
      return out;
    },
    listHooks: async () => ({
      message: '共 0 个 Hook',
      data: {
        syncedHookIds: [],
        totalHooks: 0,
        totalEnabled: 0,
        totalDisabled: 0,
        totalRecords: 0,
        hooks: [],
      },
    }),
    removeHook: async () => ({
      removed: false,
      restored: false,
      browserCleaned: false,
    }),
  };
  return {
    collector: {
      collect: async () => undefined,
      getFilesByPattern: () => undefined,
      getCollectedFilesSummary: () => [],
      getTopPriorityFiles: () => ({files: [], totalSize: 0, totalFiles: 0}),
      getActivePage: async () => defaultMockPage,
      getStatus: async () => ({running: false, pagesCount: 0}),
      setPageResolver: () => undefined,
    },
    hookManager,
    browserManager: {
      getBrowser: () => ({isConnected: () => true}),
    },
  };
};

const createTestContext = (runtime: RuntimeHarness) => ({
  getSelectedPage: () => selectedPageOverride,
  syncPageContext: () => undefined,
  getBrowserManager: () => runtime.browserManager,
  // collect_code 通过 context.getCodeCollector() 取收集器（与 SessionContext 一致）
  getCodeCollector: () => runtime.collector,
  // hook 工具通过 context.getHookManager() 取管理器（与 SessionContext 一致）
  getHookManager: () => runtime.hookManager,
});

const invokeTool = async (
  tool: ToolDefinitionHarness,
  params: Record<string, unknown>,
  response: ToolResponseHarness,
  runtime: RuntimeHarness,
  context: object = createTestContext(runtime),
): Promise<void> => {
  const page = {
    rawPage: selectedPageOverride,
    getSelectedFrameOrNull: () => mockFrame,
    getHookStore: () => undefined,
  };
  const request = tool.scope === 'page' ? {params, page} : {params};
  await tool.handler(request, response, context, runtime);
};

function makeResponse(): ToolResponseHarness {
  const lines: string[] = [];
  return {
    lines,
    appendResponseLine: (v: string) => lines.push(v),
    setIncludePages: () => undefined,
    setIncludeNetworkRequests: () => undefined,
    setIncludeConsoleData: () => undefined,
    attachImage: () => undefined,
    attachNetworkRequest: () => undefined,
    attachConsoleMessage: () => undefined,
    setIncludeWebSocketConnections: () => undefined,
    attachWebSocket: () => undefined,
    emit: (intent: Parameters<typeof materializeResponseIntent>[0]) => {
      lines.push(JSON.stringify(materializeResponseIntent(intent)));
    },
    setStructuredContent: (payload?: unknown) => {
      if (payload !== undefined) {
        lines.push(JSON.stringify(payload));
      }
    },
  };
}

describe('jshook tools handlers', () => {
  it('covers collector/dom/hook/page handlers', async () => {
    const runtime = createMockRuntime();

    runtime.collector.collect = async () => ({
      files: [
        {url: 'a.js', content: 'const a = 1;', size: 10, type: 'external'},
      ],
      totalSize: 10,
      collectTime: 1,
    });
    runtime.collector.getFilesByPattern = () => ({
      files: [
        {url: 'b.js', content: 'const b = 1;', size: 10, type: 'external'},
      ],
      totalSize: 10,
      matched: 1,
      returned: 1,
      truncated: false,
    });
    runtime.collector.getCollectedFilesSummary = () => [
      {url: 'b.js', size: 10, type: 'external'},
    ];
    runtime.collector.getTopPriorityFiles = () => ({
      files: [
        {
          url: 'top.js',
          content:
            'function signPayload(token, nonce){ return token + nonce; }\nfetch("/api/order/sign", {method:"POST"});',
          size: 120,
          type: 'external',
        },
      ],
      totalSize: 1,
      totalFiles: 1,
    });
    runtime.collector.getStatus = async () => ({
      running: true,
      pagesCount: 1,
      version: 'Chrome/145',
    });

    let hookCounter = 0;
    const baseTs = Date.now();
    runtime.hookManager.create = (({type}: {type: string}) => {
      hookCounter += 1;
      return {
        hookId: hookCounter === 1 ? 'h1' : `${type}-hook-${hookCounter}`,
        script: `/* ${type} hook */`,
      };
    }) as RuntimeMethod;
    runtime.hookManager.getHook = ((id: string) =>
      id === 'missing'
        ? undefined
        : {hookId: id, script: 'console.log(1)'}) as RuntimeMethod;
    runtime.hookManager.getAllHooks = () => [
      {hookId: 'h1'},
      {hookId: 'xhr-hook-2'},
      {hookId: 'websocket-hook-3'},
    ];
    runtime.hookManager.getRecords = ((hookId: string) => {
      if (hookId.includes('xhr')) {
        return [
          {
            id: 11,
            target: undefined,
            event: 'open',
            timestamp: undefined,
          },
        ];
      }
      if (hookId.includes('websocket')) {
        return [
          {
            id: 12,
            target: 'websocket',
            url: 'wss://api.example.com/ws/sign?nonce=1',
            event: 'send',
            data: '{"token":"ws-token"}',
            timestamp: baseTs + 150,
          },
        ];
      }
      return [
        {
          id: 1,
          target: 'fetch',
          url: 'https://api.example.com/sign/12345?nonce=1&token=abc',
          method: 'POST',
          body: '{"token":"abc","sign":"xyz"}',
          status: 200,
          timestamp: baseTs + 100,
        },
        {
          id: 2,
          target: 'fetch',
          url: 'https://api.example.com/sign/12345?nonce=1&token=abc',
          method: 'POST',
          requestBody: '{"auth":"yes"}',
          status: 201,
          timestamp: baseTs + 130,
        },
        {
          id: 22,
          target: 'fetch',
          url: 'https://api.example.com/sign/12345?nonce=1&token=abc',
          method: 'POST',
          requestBody: '{"auth":"yes"}',
          status: 201,
          timestamp: baseTs + 131,
        },
        {
          id: 3,
          target: 'fetch',
          url: 'https://api.example.com/sign/67890?nonce=2&token=def',
          method: 'POST',
          body: '{"token":"next"}',
          status: 403,
          timestamp: baseTs + 2500,
        },
        {
          id: 4,
          target: 'fetch',
          url: '/relative/sign/99999?token=abc',
          method: 'POST',
          data: '{"x-sign":"v"}',
          status: 200,
          timestamp: baseTs + 2600,
        },
      ];
    }) as RuntimeMethod;
    runtime.hookManager.getStats = () => ({
      totalHooks: 1,
      enabledHooks: 1,
      disabledHooks: 0,
      registeredTypes: ['fetch'],
      hooks: [
        {
          hookId: 'h1',
          type: 'fetch',
          description: 'd',
          enabled: true,
          callCount: 1,
        },
      ],
    });
    runtime.hookManager.remove = ((id: string) => id === 'h1') as RuntimeMethod;
    runtime.hookManager.removeHook = (async (id: string) => ({
      removed: id === 'h1',
      restored: false,
      browserCleaned: false,
    })) as RuntimeMethod;

    const activePage = {
      setUserAgent: async () => undefined,
      url: () => 'https://example.com/dashboard',
      title: async () => 'Dashboard',
      evaluate: async () => 2,
      isClosed: () => false,
      once: () => undefined,
      on: () => undefined,
      off: () => undefined,
      removeListener: () => undefined,
    };
    runtime.collector.getActivePage = async () => activePage;

    const res = makeResponse();

    runtime.collector.getTopPriorityFiles = () => ({
      files: [{url: 'top.js', content: 'x', size: 1, type: 'external'}],
      totalSize: 1,
      totalFiles: 1,
    });

    runtime.collector.collect = async () => ({files: [{url: 'a.js'}]});
    await invokeTool(
      collectCode as unknown as ToolDefinitionHarness,
      {url: 'https://example.com'},
      res,
      runtime,
    );
    await invokeTool(
      collectCode as unknown as ToolDefinitionHarness,
      {url: 'https://example.com', returnMode: 'summary'},
      res,
      runtime,
    );
    await invokeTool(
      collectCode as unknown as ToolDefinitionHarness,
      {url: 'https://example.com', returnMode: 'pattern', pattern: 'b'},
      res,
      runtime,
    );
    await invokeTool(
      collectCode as unknown as ToolDefinitionHarness,
      {url: 'https://example.com', returnMode: 'pattern'},
      res,
      runtime,
    );
    await invokeTool(
      collectCode as unknown as ToolDefinitionHarness,
      {url: 'https://example.com', returnMode: 'top-priority'},
      res,
      runtime,
    );
    await invokeTool(
      collectionDiff as unknown as ToolDefinitionHarness,
      {
        previous: [{url: 'old.js', size: 1, type: 'external'}],
        includeUnchanged: true,
      },
      res,
      runtime,
    );
    await invokeTool(
      collectionDiff as unknown as ToolDefinitionHarness,
      {
        previous: [
          {url: 'a.js', size: 1, type: 'external'},
          {url: 'same.js', size: 2, type: 'external'},
        ],
        current: [
          {url: 'a.js', size: 3, type: 'external'},
          {url: 'same.js', size: 2, type: 'external'},
        ],
        includeUnchanged: true,
      },
      res,
      runtime,
    );
    await invokeTool(
      collectionDiff as unknown as ToolDefinitionHarness,
      {
        previous: [{url: 'same.js', size: 2, type: 'external'}],
        current: [{url: 'same.js', size: 2, type: 'external'}],
        includeUnchanged: false,
      },
      res,
      runtime,
    );

    await invokeTool(
      queryDom as unknown as ToolDefinitionHarness,
      {selector: '#x', all: false},
      res,
      runtime,
    );
    await invokeTool(
      queryDom as unknown as ToolDefinitionHarness,
      {selector: '.x', all: true, limit: 2},
      res,
      runtime,
    );
    await invokeTool(
      getDomStructure as unknown as ToolDefinitionHarness,
      {maxDepth: 2, includeText: true},
      res,
      runtime,
    );
    await invokeTool(
      findClickableElements as unknown as ToolDefinitionHarness,
      {filterText: 'x'},
      res,
      runtime,
    );

    await invokeTool(
      createHook as unknown as ToolDefinitionHarness,
      {type: 'fetch'},
      res,
      runtime,
    );
    await invokeTool(
      injectHook as unknown as ToolDefinitionHarness,
      {hookId: 'h1'},
      res,
      runtime,
    );
    await invokeTool(
      getHookData as unknown as ToolDefinitionHarness,
      {hookId: 'h1', view: 'detail'},
      res,
      runtime,
    );
    await invokeTool(
      getHookData as unknown as ToolDefinitionHarness,
      {},
      res,
      runtime,
    );
    await invokeTool(
      getHookData as unknown as ToolDefinitionHarness,
      {hookId: 'h1', view: 'summary', maxRecords: 2},
      res,
      runtime,
    );
    await invokeTool(
      getHookData as unknown as ToolDefinitionHarness,
      {view: 'summary', maxRecords: 1},
      res,
      runtime,
    );
    await invokeTool(
      removeHook as unknown as ToolDefinitionHarness,
      {hookId: 'h1'},
      res,
      runtime,
    );
    await assert.rejects(
      () =>
        invokeTool(
          removeHook as unknown as ToolDefinitionHarness,
          {hookId: 'missing'},
          res,
          runtime,
        ),
      (err: unknown) => err instanceof ToolError && err.code === 'NOT_FOUND',
    );

    await invokeTool(
      click as unknown as ToolDefinitionHarness,
      {selector: '#x'},
      res,
      runtime,
    );
    await invokeTool(
      waitForElement as unknown as ToolDefinitionHarness,
      {selector: '#x', timeout: 100},
      res,
      runtime,
    );
    await invokeTool(
      checkBrowserHealth as unknown as ToolDefinitionHarness,
      {},
      res,
      runtime,
    );
    runtime.browserManager.getBrowser = () => ({isConnected: () => false});
    runtime.collector.getStatus = async () => ({
      running: true,
      pagesCount: 1,
      version: 'Chrome/145',
    });
    const falseNegativeHealthStart = res.lines.length;
    await invokeTool(
      checkBrowserHealth as unknown as ToolDefinitionHarness,
      {},
      res,
      runtime,
    );
    const falseNegativeHealth = res.lines
      .slice(falseNegativeHealthStart)
      .join('\n');
    assert.ok(
      falseNegativeHealth.includes('"pageReady": true') ||
        falseNegativeHealth.includes('"pageReady":true'),
    );
    assert.ok(!falseNegativeHealth.includes('BROWSER_DISCONNECTED'));
    runtime.browserManager.getBrowser = () => ({isConnected: () => false});
    runtime.collector.getStatus = async () => ({
      running: false,
      pagesCount: 0,
    });
    selectedPageOverride = undefined;
    await invokeTool(
      checkBrowserHealth as unknown as ToolDefinitionHarness,
      {},
      res,
      runtime,
    );
    selectedPageOverride = defaultMockPage;

    await assert.rejects(
      () =>
        invokeTool(
          injectHook as unknown as ToolDefinitionHarness,
          {hookId: 'missing'},
          res,
          runtime,
        ),
      (err: unknown) => err instanceof ToolError,
    );

    assert.ok(res.lines.some(line => line.includes('Hook injected: h1')));
    assert.ok(
      res.lines.some(line => line.includes('Successfully clicked on element')),
    );
    assert.ok(res.lines.some(line => line.includes('"healthy"')));
    assert.ok(res.lines.some(line => line.includes('BROWSER_DISCONNECTED')));
    assert.ok(res.lines.some(line => line.includes('"unique"')));
    assert.ok(res.lines.some(line => line.includes('"bodySnippet"')));
    assert.ok(res.lines.some(line => line.includes('"unique"')));
  });
});
