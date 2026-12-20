/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import {createFakeBrowserPage} from '../../helpers/fakeBrowserFixtures.js';
import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import type {Browser, BrowserContext, Page} from 'patchright';

import {checkBrowserHealth} from '../../../../src/tools/page.js';
import {SessionContext} from '../../../../src/worker/SessionContext.js';
import {ToolResponseAccumulator} from '../../../../src/worker/ToolResponse.js';

interface HealthCheckPayload {
  success: boolean;
  message: string;
  tooltype: string;
  data: {
    healthy: boolean;
    connected: boolean;
    pageReady: boolean;
    currentPage: {
      url: string | null;
      title: string | null;
    };
    issues: Array<{code: string; message: string}>;
  };
}

function createFakePage(
  initialUrl: string,
  initialTitle: string,
  contextRef?: {current?: BrowserContext},
): {
  page: Page;
  setClosed: (closed: boolean) => void;
} {
  const page = createFakeBrowserPage({
    url: initialUrl,
    title: initialTitle,
    evaluate: async () => 2,
    mainFrame: {},
    context: () => contextRef?.current,
  });
  return {
    page: page as Page,
    setClosed: (next: boolean) => page.setClosed(next),
  };
}

function createConnectedContext(
  pagesProvider: () => Page[],
  contextRef?: {current?: BrowserContext},
): {
  browser: Browser;
  context: BrowserContext;
} {
  const cdpClient = {
    on: () => undefined,
    off: () => undefined,
    send: async () => ({}),
    detach: async () => undefined,
  };
  const context = {
    pages: pagesProvider,
    newCDPSession: async () => cdpClient,
    on: () => undefined,
    off: () => undefined,
  } as unknown as BrowserContext;
  if (contextRef) {
    contextRef.current = context;
  }
  const browser = {
    isConnected: () => true,
    contexts: () => [context],
    once: () => undefined,
  } as unknown as Browser;
  return {browser, context};
}

describe('check_browser_health page reconciliation', () => {
  it('reconciles to a live page when _selectedPage is null', async () => {
    const session = new SessionContext();
    const contextRef: {current?: BrowserContext} = {};
    const p1 = createFakePage(
      'https://live.example/one',
      'Live One',
      contextRef,
    );
    const {browser, context} = createConnectedContext(
      () => [p1.page],
      contextRef,
    );
    session.setBrowser(browser);
    session.setContext(context);
    session.setPages([p1.page]);
    session.setSelectedPage(null);

    assert.equal(session.getSelectedPage(), null);

    const response = new ToolResponseAccumulator();
    await checkBrowserHealth.handler(
      {params: {}},
      response,
      session.toToolContext(),
    );

    const payload = response.toJSON().structuredContent as HealthCheckPayload;
    assert.equal(payload.data.healthy, true);
    assert.equal(payload.data.connected, true);
    assert.equal(payload.data.pageReady, true);
    assert.equal(payload.data.currentPage.url, 'https://live.example/one');
    assert.equal(payload.data.currentPage.title, 'Live One');
    assert.deepEqual(payload.data.issues, []);

    const p1Id = session.getPageId(p1.page);
    assert.equal(session.getSelectedPage(), p1.page);
    assert.equal(session.healthTracker.isPageHealthy(p1Id), true);
  });

  it('reconciles from a closed _selectedPage to the next live page in context.pages()', async () => {
    const session = new SessionContext();
    const contextRef: {current?: BrowserContext} = {};
    const p1 = createFakePage(
      'https://closed.example/1',
      'Closed Tab',
      contextRef,
    );
    const p2 = createFakePage(
      'https://live.example/2',
      'Live Tab 2',
      contextRef,
    );
    const {browser, context} = createConnectedContext(
      () => [p1.page, p2.page],
      contextRef,
    );
    session.setBrowser(browser);
    session.setContext(context);
    session.getPages();
    session.setSelectedPage(p1.page);

    // Externally close p1 before check_browser_health runs.
    p1.setClosed(true);

    const response = new ToolResponseAccumulator();
    await checkBrowserHealth.handler(
      {params: {}},
      response,
      session.toToolContext(),
    );

    const payload = response.toJSON().structuredContent as HealthCheckPayload;
    assert.equal(payload.data.healthy, true);
    assert.equal(payload.data.pageReady, true);
    assert.equal(payload.data.currentPage.url, 'https://live.example/2');
    assert.equal(payload.data.currentPage.title, 'Live Tab 2');
    assert.deepEqual(payload.data.issues, []);
    assert.equal(session.getSelectedPage(), p2.page);
  });

  it('reports healthy: false with NO_ACTIVE_PAGE when pages are empty or all closed', async () => {
    const session = new SessionContext();
    const contextRef: {current?: BrowserContext} = {};
    const closedOnly = createFakePage(
      'https://closed.example/only',
      'Gone',
      contextRef,
    );
    closedOnly.setClosed(true);
    const {browser, context} = createConnectedContext(
      () => [closedOnly.page],
      contextRef,
    );
    session.setBrowser(browser);
    session.setContext(context);

    const response = new ToolResponseAccumulator();
    await checkBrowserHealth.handler(
      {params: {}},
      response,
      session.toToolContext(),
    );

    const payload = response.toJSON().structuredContent as HealthCheckPayload;
    assert.equal(payload.data.healthy, false);
    assert.equal(payload.data.pageReady, false);
    assert.ok(
      payload.data.issues.some(issue => issue.code === 'NO_ACTIVE_PAGE'),
    );
  });
});
