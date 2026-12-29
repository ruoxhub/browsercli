/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {it} from 'node:test';

import {ServiceWorkerHistory} from '../../../../src/modules/browser/ServiceWorkerHistory.js';
import {ServiceWorkerMonitor} from '../../../../src/modules/browser/ServiceWorkerMonitor.js';

it('retains HTTP status and later load failure across a redirect with a reused request ID', async t => {
  const history = new ServiceWorkerHistory();
  const receive = (message: object) =>
    root.emit('Target.receivedMessageFromTarget', {
      sessionId: 'session',
      message: JSON.stringify(message),
    });
  const root = Object.assign(new EventEmitter(), {
    detach: async () => undefined,
    async send(method: string, params: {message: string}) {
      if (method === 'Target.getBrowserContexts')
        return {browserContextIds: [], defaultBrowserContextId: 'context'};
      if (method === 'Target.attachToTarget') return {sessionId: 'session'};
      if (method === 'Target.sendMessageToTarget')
        receive({id: JSON.parse(params.message).id, result: {}});
      return {};
    },
  });
  const context = Object.assign(new EventEmitter(), {
    pages: () => [],
    browser: () => ({newBrowserCDPSession: async () => root}),
  });
  const monitor = new ServiceWorkerMonitor(context as never, history);
  t.after(monitor.dispose);
  await monitor.list();
  root.emit('Target.targetCreated', {
    targetInfo: {
      type: 'service_worker',
      targetId: 'worker',
      browserContextId: 'context',
      url: 'https://example.test/sw.js',
    },
  });
  const [{serviceWorkerId}] = await monitor.list();
  const emit = (method: string, params: object = {}) =>
    receive({
      method: 'Network.' + method,
      params: {requestId: 'same', ...params},
    });
  const request = {
    url: 'https://example.test/start',
    method: 'GET',
    headers: {},
  };
  emit('requestWillBeSent', {request});
  emit('requestWillBeSent', {
    request: {...request, url: 'https://example.test/end'},
    redirectResponse: {status: 302},
  });
  emit('responseReceived', {response: {status: 200}});
  emit('loadingFailed', {errorText: 'net::ERR_CONNECTION_RESET'});
  emit('loadingFailed', {errorText: 'late'});
  emit('requestWillBeSent', {request});
  emit('responseReceived', {response: {status: 204}});
  emit('loadingFinished');
  emit('loadingFailed', {errorText: 'late'});
  const {requests} = history.requests(serviceWorkerId, {});
  assert.deepEqual(
    requests.map(r => [r.statusCode, r.failure]),
    [
      [302, undefined],
      [200, 'net::ERR_CONNECTION_RESET'],
      [204, undefined],
    ],
  );
});

it('filters extension requests before counting and paginating worker history', () => {
  const history = new ServiceWorkerHistory();
  const run = {serviceWorkerId: 'sw', targetId: 't', runId: 1};
  const extension = 'chrome-extension://sample/file.json';
  const web = 'https://example.test/file.json';
  for (const url of [extension, web]) {
    history.requestStarted(run, url, {
      url,
      method: 'GET',
      resourceType: 'fetch',
      requestHeaders: {},
    });
  }
  for (const includeExtensionRequests of [undefined, false, true]) {
    const result = history.requests('sw', {
      includeExtensionRequests,
      pageSize: 1,
    });
    assert.equal(result.total, includeExtensionRequests ? 2 : 1);
    assert.equal(
      result.requests[0].url,
      includeExtensionRequests ? extension : web,
    );
  }
});

it('keeps the newest records when a late version is linked to a registration', () => {
  const history = new ServiceWorkerHistory(2);
  const first = {serviceWorkerId: 'first', targetId: 't1', runId: 1};
  const second = {serviceWorkerId: 'other', targetId: 't2', runId: 2};
  history.console(second, {type: 'log', message: 'oldest'});
  history.console(first, {type: 'log', message: 'newer'});
  history.console(second, {type: 'log', message: 'newest'});
  history.reassign('other', 'first');
  assert.deepEqual(
    history.messages('first', {}).messages.map(row => row.message),
    ['newer', 'newest'],
  );
});

it('bounds each registration across restarts and never recycles expired message IDs', () => {
  const history = new ServiceWorkerHistory(2, 4096);
  const run = {serviceWorkerId: 'a', targetId: 't', runId: 1};
  history.console(run, {type: 'log', message: 'first'});
  const {
    messages: [first],
  } = history.messages('a', {});
  history.console({...run, runId: 2}, {type: 'log', message: 'second'});
  history.console({...run, runId: 2}, {type: 'log', message: 'third'});
  assert.deepEqual(
    history.messages('a', {}).messages.map(m => m.message),
    ['second', 'third'],
  );
  assert.throws(() => history.message('a', first.msgid), /过期/);
  history.console(
    {...run, serviceWorkerId: 'b'},
    {type: 'log', message: 'x'.repeat(3900)},
  );
  assert.equal(history.messages('a', {}).total, 0);
  assert.equal(history.messages('b', {}).total, 1);
  history.remove('b');
  assert.equal(history.messages('b', {}).total, 0);
});
