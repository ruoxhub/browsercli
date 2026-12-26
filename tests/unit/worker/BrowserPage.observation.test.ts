/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {describe, it} from 'node:test';

import type {Page} from 'patchright';

import {PageSnapshotManager} from '../../../src/modules/snapshot/PageSnapshotManager.js';
import {ErrorCodes, ToolError} from '../../../src/utils/errors.js';
import {BrowserPage} from '../../../src/worker/BrowserPage.js';
import type {CollectorContextProvider} from '../../../src/worker/context/CollectorContextProvider.js';
import {PageHealthTracker} from '../../../src/worker/context/PageHealthTracker.js';
import {createFakeCdpSession} from '../helpers/fakeCdpSession.js';

interface TrackedEntry {
  stableId: number;
  request?: unknown;
  message?: unknown;
}

function makeCollectors(state: {
  requests: TrackedEntry[];
  console: TrackedEntry[];
}): CollectorContextProvider {
  return {
    getTrackedRequests: () => state.requests,
    getTrackedConsoleMessages: () => state.console,
  } as unknown as CollectorContextProvider;
}

function makeRawPage(emitter: EventEmitter, session?: unknown): Page {
  const mainFrame = {id: 'main'};
  return {
    isClosed: () => false,
    on: (event: string, listener: (...args: unknown[]) => void) =>
      emitter.on(event, listener),
    off: (event: string, listener: (...args: unknown[]) => void) =>
      emitter.off(event, listener),
    once: () => undefined,
    mainFrame: () => mainFrame,
    frames: () => [mainFrame],
    url: () => 'https://example.test/',
    context: () => ({
      newCDPSession: async () =>
        session ?? {
          on: () => undefined,
          off: () => undefined,
          send: async () => undefined,
          detach: async () => undefined,
        },
    }),
  } as unknown as Page;
}

describe('BrowserPage action-window observation', () => {
  it('reports only real page errors, not console.error log entries', async () => {
    const state = {
      requests: [] as TrackedEntry[],
      console: [] as TrackedEntry[],
    };
    const bp = new BrowserPage('page-1', makeRawPage(new EventEmitter()), {
      collectors: makeCollectors(state),
      snapshotManager: new PageSnapshotManager(),
      healthTracker: new PageHealthTracker(),
    });

    const result = await bp.waitForEventsAfterAction(
      async () => {
        state.console.push({
          stableId: 1,
          message: {
            type: () => 'error',
            text: () => 'console.error log line',
          },
        });
        state.console.push({
          stableId: 2,
          message: new Error('TypeError: boom'),
        });
      },
      {timeout: 2000, observe: true, waitForStableDom: false},
    );

    assert.deepEqual(result.observation?.pageErrors, ['TypeError: boom']);
  });

  it('captures page errors via the Debugger fallback when resident collectors see none', async () => {
    const emitter = new EventEmitter();
    let pausedListener: ((event: unknown) => void) | undefined;
    const debuggerSession = {
      on: (event: string, listener: (event: unknown) => void) => {
        if (event === 'Debugger.paused') pausedListener = listener;
      },
      off: () => {
        pausedListener = undefined;
      },
      send: async () => undefined,
      detach: async () => undefined,
    };
    const state = {
      requests: [] as TrackedEntry[],
      console: [] as TrackedEntry[],
    };
    const bp = new BrowserPage(
      'page-1',
      makeRawPage(emitter, debuggerSession),
      {
        collectors: makeCollectors(state),
        snapshotManager: new PageSnapshotManager(),
        healthTracker: new PageHealthTracker(),
      },
    );

    const result = await bp.waitForEventsAfterAction(
      async () => {
        pausedListener?.({
          reason: 'exception',
          data: {
            description: 'Error: boom\n    at http://example.test/app.js:1:1',
          },
        });
      },
      {timeout: 600, observe: true, waitForStableDom: false},
    );

    assert.deepEqual(result.observation?.pageErrors, ['Error: boom']);
  });

  it('awaits the pending navigation invalidation before resolving an old uid', async () => {
    const emitter = new EventEmitter();
    const session = createFakeCdpSession({
      axNodes: [
        {
          nodeId: '1',
          role: 'RootWebArea',
          name: 'Page',
          backendDOMNodeId: 10,
          childIds: ['2'],
        },
        {
          nodeId: '2',
          parentId: '1',
          role: 'button',
          name: 'Submit',
          backendDOMNodeId: 40,
        },
      ],
      selectors: {10: '#root', 40: '#submit'},
    });
    const snapshotManager = new PageSnapshotManager();
    const rawPage = makeRawPage(emitter, session);
    const bp = new BrowserPage('page-1', rawPage, {
      collectors: makeCollectors({requests: [], console: []}),
      snapshotManager,
      healthTracker: new PageHealthTracker(),
    });

    // 捕获一份快照，得到旧代次 uid
    const snapshot = await snapshotManager.capture(rawPage);
    const buttonUid = Array.from(snapshot.idToNode.entries()).find(
      ([_, n]) => n.role === 'button',
    )![0];

    // 主 frame 导航（文档替换）：失效判定是异步的（读 loaderId）
    session.setLoaderId('loader-2');
    emitter.emit('framenavigated', rawPage.mainFrame());

    // 立即用旧 uid：必须等失效判定落地并报告「因导航失效」
    await assert.rejects(
      () => bp.getLocatorByUid(buttonUid),
      (err: unknown) =>
        err instanceof ToolError &&
        err.code === ErrorCodes.UID_STALE &&
        err.context?.reason === 'navigation',
    );
  });
});
