/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {describe, it} from 'node:test';

import {WaitForHelper} from '../../../../src/modules/browser/WaitForHelper.js';
import type {
  ActionWindowProbe,
  ObservedRequestLike,
} from '../../../../src/modules/observation/actionObservation.js';

function fakePage() {
  const emitter = new EventEmitter();
  return {
    url: () => 'https://example.test/',
    on: (event: string, listener: (...args: unknown[]) => void) =>
      emitter.on(event, listener),
    off: (event: string, listener: (...args: unknown[]) => void) =>
      emitter.off(event, listener),
    context: () => ({
      newCDPSession: async () => ({
        on: () => undefined,
        off: () => undefined,
        send: async () => undefined,
        detach: async () => undefined,
      }),
    }),
  };
}

function request(
  url: string,
  options?: {status?: number; failure?: string},
): ObservedRequestLike {
  return {
    method: () => 'GET',
    url: () => url,
    resourceType: () => 'xhr',
    failure: () => (options?.failure ? {errorText: options.failure} : null),
    response: async () => ({status: () => options?.status ?? 200}),
  };
}

describe('WaitForHelper action-window observation', () => {
  it('propagates cancellation to the action and releases page listeners before late completion', async () => {
    const emitter = new EventEmitter();
    const controller = new AbortController();
    const reason = new Error('client disconnected');
    const helper = new WaitForHelper(emitter as never);
    let actionSignal: AbortSignal;
    let finish!: () => void;
    const pending = new Promise<void>(resolve => {
      finish = resolve;
    });
    const wait = helper.waitForEventsAfterAction(
      signal => {
        actionSignal = signal;
        controller.abort(reason);
        return pending;
      },
      {signal: controller.signal, timeout: 1000},
    );
    await assert.rejects(wait, error => error === reason);
    assert.ok(actionSignal.aborted);
    assert.equal(actionSignal.reason, reason);
    assert.deepEqual(emitter.eventNames(), []);
    finish();
  });

  it('does not call the probe when observe is not requested', async () => {
    let marked = 0;
    let collected = 0;
    const probe: ActionWindowProbe = {
      mark: () => {
        marked += 1;
      },
      collect: () => {
        collected += 1;
        return {requests: [], pageErrors: []};
      },
    };
    const helper = new WaitForHelper(fakePage() as never, 1, 1, probe);
    const result = await helper.waitForEventsAfterAction(
      async () => undefined,
      {timeout: 2000},
    );
    assert.equal(marked, 0);
    assert.equal(collected, 0);
    assert.equal(result.observation, undefined);
  });

  it('marks before the action and reports window requests when observe is on', async () => {
    const events: string[] = [];
    const probe: ActionWindowProbe = {
      mark: () => {
        events.push('mark');
      },
      collect: () => ({
        requests: [
          {stableId: 1, request: request('https://example.test/api/submit')},
        ],
        pageErrors: ['TypeError: boom'],
      }),
    };
    const helper = new WaitForHelper(fakePage() as never, 1, 1, probe);
    const result = await helper.waitForEventsAfterAction(
      async () => {
        events.push('action');
      },
      {timeout: 2000, observe: true, waitForStableDom: false},
    );
    assert.deepEqual(events, ['mark', 'action']);
    assert.equal(result.observation?.settled, true);
    assert.equal(result.observation?.requests.length, 1);
    assert.equal(
      result.observation?.requests[0]?.url,
      'https://example.test/api/submit',
    );
    assert.deepEqual(result.observation?.pageErrors, ['TypeError: boom']);
    assert.deepEqual(result.pageErrors, ['TypeError: boom']);
  });

  it('reports failed requests in the observation payload', async () => {
    const probe: ActionWindowProbe = {
      mark: () => undefined,
      collect: () => ({
        requests: [
          {
            stableId: 2,
            request: request('https://example.test/api/fail', {
              failure: 'net::ERR_FAILED',
            }),
          },
        ],
        pageErrors: [],
      }),
    };
    const helper = new WaitForHelper(fakePage() as never, 1, 1, probe);
    const result = await helper.waitForEventsAfterAction(
      async () => undefined,
      {timeout: 2000, observe: true, waitForStableDom: false},
    );
    assert.equal(result.observation?.failed.length, 1);
    assert.equal(result.observation?.failed[0]?.error, 'net::ERR_FAILED');
  });

  it('still reports window requests when a dialog interrupts the action', async () => {
    const page = fakePage();
    const emitter = new EventEmitter();
    const dialogPage = {
      ...page,
      on: (event: string, listener: (...args: unknown[]) => void) =>
        emitter.on(event, listener),
      off: (event: string, listener: (...args: unknown[]) => void) =>
        emitter.off(event, listener),
    };
    const probe: ActionWindowProbe = {
      mark: () => undefined,
      collect: () => ({
        requests: [
          {stableId: 3, request: request('https://example.test/api/x')},
        ],
        pageErrors: [],
      }),
    };
    const helper = new WaitForHelper(dialogPage as never, 1, 1, probe);
    const result = await helper.waitForEventsAfterAction(
      async () => {
        setTimeout(() => {
          emitter.emit('dialog', {
            type: () => 'alert',
            message: () => 'hi',
          });
        }, 10);
        await new Promise<never>(() => undefined);
      },
      {timeout: 2000, observe: true},
    );
    assert.deepEqual(result.dialogOpened, {type: 'alert', message: 'hi'});
    assert.equal(result.observation?.requests.length, 1);
  });

  it('does not read the loaderId when trackDocumentNavigation is off', async () => {
    let frameTreeCalls = 0;
    const page = {
      url: () => 'https://example.test/',
      on: () => undefined,
      off: () => undefined,
      context: () => ({
        newCDPSession: async () => ({
          on: () => undefined,
          off: () => undefined,
          send: async (method: string) => {
            if (method === 'Page.getFrameTree') frameTreeCalls += 1;
            return undefined;
          },
          detach: async () => undefined,
        }),
      }),
    };
    const helper = new WaitForHelper(page as never, 1, 1);
    const result = await helper.waitForEventsAfterAction(
      async () => undefined,
      {
        timeout: 2000,
        waitForStableDom: false,
      },
    );
    assert.equal(frameTreeCalls, 0);
    assert.equal(result.documentNavigated, undefined);
  });

  it('reports documentNavigated only when the main frame loaderId changed', async () => {
    const emitter = new EventEmitter();
    let loaderId = 'loader-1';
    const page = {
      url: () => 'https://example.test/',
      on: (event: string, listener: (...args: unknown[]) => void) =>
        emitter.on(event, listener),
      off: (event: string, listener: (...args: unknown[]) => void) =>
        emitter.off(event, listener),
      context: () => ({
        newCDPSession: async () => ({
          on: () => undefined,
          off: () => undefined,
          send: async (method: string) =>
            method === 'Page.getFrameTree'
              ? {frameTree: {frame: {id: 'main', loaderId}}}
              : undefined,
          detach: async () => undefined,
        }),
      }),
    };

    // 同文档导航（pushState / hash）：URL 变了但 loaderId 不变
    const sameDoc = new WaitForHelper(page as never, 1, 1);
    const sameDocResult = await sameDoc.waitForEventsAfterAction(
      async () => {
        emitter.emit('framenavigated', {});
      },
      {timeout: 2000, waitForStableDom: false, trackDocumentNavigation: true},
    );
    assert.equal(sameDocResult.documentNavigated, undefined);

    // 文档替换：loaderId 变化
    const replaced = new WaitForHelper(page as never, 1, 1);
    const replacedResult = await replaced.waitForEventsAfterAction(
      async () => {
        loaderId = 'loader-2';
        emitter.emit('framenavigated', {});
      },
      {timeout: 2000, waitForStableDom: false, trackDocumentNavigation: true},
    );
    assert.equal(replacedResult.documentNavigated, true);
    assert.equal(replacedResult.navigatedToUrl, 'https://example.test/');
  });
});
