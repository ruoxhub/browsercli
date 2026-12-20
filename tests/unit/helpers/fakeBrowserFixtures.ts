/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * 单元测试共享夹具：fake BrowserPage / frame / SessionContext 风格工具上下文与响应器。
 */

import {SessionContext} from '../../../src/worker/SessionContext.js';

export interface FakeFrameOptions {
  url?: string | (() => string);
  name?: string | (() => string);
  page?: any;
  parentFrame?: any;
  evaluate?: (...args: any[]) => any;
  [key: string]: any;
}

export function createFakeFrame(options: FakeFrameOptions = {}): any {
  const resolve = (
    value: string | (() => string) | undefined,
    fallback: string,
  ) => (typeof value === 'function' ? value() : (value ?? fallback));
  const frame: any = {
    url: () => resolve(options.url, 'https://example.test/frame'),
    name: () => resolve(options.name, 'main'),
    parentFrame: () =>
      typeof options.parentFrame === 'function'
        ? options.parentFrame()
        : (options.parentFrame ?? null),
    page: () =>
      typeof options.page === 'function' ? options.page() : options.page,
    evaluate: options.evaluate ?? (async () => ({})),
  };
  for (const [key, value] of Object.entries(options)) {
    if (!(key in frame) && value !== undefined) frame[key] = value;
  }
  return frame;
}

export interface FakeBrowserPageOptions {
  url?: string | (() => string);
  title?: string | (() => string | Promise<string>);
  closed?: boolean;
  mainFrame?: any;
  frames?: any[];
  evaluate?: (...args: any[]) => any;
  goto?: (url: string) => any;
  viewport?: {width: number; height: number} | null;
  [key: string]: any;
}

export function createFakeBrowserPage(
  options: FakeBrowserPageOptions = {},
): any {
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  let closed = options.closed ?? false;
  let currentUrl =
    typeof options.url === 'function'
      ? options.url()
      : (options.url ?? 'https://example.test/');
  let viewport =
    'viewport' in options ? options.viewport : {width: 1280, height: 720};

  const emit = (event: string, ...args: unknown[]) => {
    for (const fn of listeners.get(event) ?? []) fn(...args);
  };
  const on = (event: string, fn: (...args: unknown[]) => void) => {
    const list = listeners.get(event) ?? [];
    list.push(fn);
    listeners.set(event, list);
  };

  const page: any = {
    url: () => (typeof options.url === 'function' ? options.url() : currentUrl),
    title: async () =>
      typeof options.title === 'function'
        ? await options.title()
        : (options.title ?? 'Fake Page'),
    isClosed: () => closed,
    setClosed: (next: boolean) => {
      closed = next;
    },
    mainFrame: () => page.__mainFrame,
    frames: () => page.__frames,
    evaluate: options.evaluate ?? (async () => ({})),
    goto: async (url: string) => {
      if (options.goto) return options.goto(url);
      currentUrl = url;
      return undefined;
    },
    setViewportSize: async (size: {width: number; height: number}) => {
      viewport = size;
    },
    getViewport: () => viewport,
    on,
    off: (event: string, fn: (...args: unknown[]) => void) => {
      const list = listeners.get(event) ?? [];
      listeners.set(
        event,
        list.filter(item => item !== fn),
      );
    },
    once: (event: string, fn: (...args: unknown[]) => void) => {
      const wrapper = (...args: unknown[]) => {
        page.off(event, wrapper);
        fn(...args);
      };
      on(event, wrapper);
    },
    emit,
    emitDialog: (dialog: unknown) => emit('dialog', dialog),
    setDefaultTimeout: () => undefined,
    setDefaultNavigationTimeout: () => undefined,
    bringToFront: async () => undefined,
    setUserAgent: async () => undefined,
    reload: async () => undefined,
    close: async () => {
      closed = true;
      emit('close');
    },
  };

  for (const [key, value] of Object.entries(options)) {
    if (
      ![
        'url',
        'title',
        'closed',
        'mainFrame',
        'frames',
        'evaluate',
        'goto',
        'viewport',
      ].includes(key)
    ) {
      page[key] = value;
    }
  }

  page.__mainFrame =
    options.mainFrame ??
    createFakeFrame({
      url: () =>
        typeof options.url === 'function' ? options.url() : currentUrl,
      name: 'main',
      page,
    });
  page.__frames = options.frames ?? [page.__mainFrame];
  return page;
}

export interface FakeToolContextOptions {
  page?: any;
  frame?: any;
  [key: string]: any;
}

export function createFakeToolContext(
  options: FakeToolContextOptions = {},
): any {
  const page = options.page ?? createFakeBrowserPage();
  const frame =
    options.frame ??
    page.getSelectedFrameOrNull?.() ??
    page.mainFrame?.() ??
    createFakeFrame({page});
  const {page: _page, frame: _frame, ...overrides} = options;
  return {
    getSelectedPage: () => page,
    getSelectedFrame: () => frame,
    getSelectedFrameOrNull: () => frame,
    ...overrides,
  };
}

/**
 * 真实 SessionContext + fake BrowserPage 组合夹具（隔离 session 单例副作用）。
 */
export function createSessionWithFakePage(
  page: any = createFakeBrowserPage(),
  options: {withDialog?: boolean} = {},
): SessionContext {
  const session = new SessionContext();
  session.setPages([page as never]);
  session.setSelectedPage(page as never);
  if (options.withDialog) {
    page.emitDialog?.({type: () => 'alert', message: () => 'hi'});
  }
  return session;
}

export function createFakeResponse(): {
  response: any;
  content: any;
  structuredContent: any;
  lines: string[];
  intents: any[];
  calls: Record<string, number>;
} {
  let structuredContent: unknown;
  const intents: unknown[] = [];
  const lines: string[] = [];
  const calls: Record<string, number> = {
    setListExtensions: 0,
    attachImage: 0,
    setIncludePages: 0,
  };
  return {
    response: {
      emit(intent: unknown) {
        intents.push(intent);
        structuredContent = intent;
      },
      setStructuredContent(content: unknown) {
        structuredContent = content;
      },
      appendResponseLine(line: string) {
        lines.push(line);
      },
      setIncludePages() {
        calls.setIncludePages++;
      },
      attachImage() {
        calls.attachImage++;
      },
      setListExtensions() {
        calls.setListExtensions++;
      },
    },
    get content() {
      return structuredContent;
    },
    get structuredContent() {
      return structuredContent;
    },
    get lines() {
      return lines;
    },
    intents,
    calls,
  };
}

/**
 * NetworkPageServices 风格测试壳（list_network_requests / clear_network_requests）。
 */
export function createFakeNetworkPageServices(
  overrides: Record<string, any> = {},
): any {
  return {
    id: 'page-1',
    getNetworkRequests: () => [],
    getNetworkRequestById: () => {
      throw new Error('unused');
    },
    getNetworkRequestStableId: () => 0,
    clearNetworkRequests: () => undefined,
    getRequestInitiator: () => undefined,
    getWebSocketConnections: () => [],
    getWebSocketConnectionById: () => {
      throw new Error('unused');
    },
    getWebSocketStableId: () => 0,
    ...overrides,
  };
}
