/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {formatObservationLines} from '../../../../src/formatters/observationFormatter.js';
import {
  buildObservation,
  isObservedResourceType,
  OBSERVATION_SETTLE_TIMEOUT_MS,
  type ActionWindowProbe,
  type ObservedRequestLike,
  observeActionWindow,
} from '../../../../src/modules/observation/actionObservation.js';

function fakeRequest(options: {
  method?: string;
  url?: string;
  resourceType?: string;
  responseDelayMs?: number;
  status?: number;
  failure?: string;
  neverResolves?: boolean;
}): ObservedRequestLike {
  const {
    method = 'GET',
    url = 'https://example.com/api',
    resourceType = 'xhr',
    responseDelayMs = 0,
    status = 200,
    failure,
    neverResolves,
  } = options;
  return {
    method: () => method,
    url: () => url,
    resourceType: () => resourceType,
    failure: () => (failure ? {errorText: failure} : null),
    response: async () => {
      if (neverResolves) return await new Promise<never>(() => undefined);
      if (responseDelayMs > 0) {
        await new Promise(resolve => setTimeout(resolve, responseDelayMs));
      }
      return {status: () => status};
    },
  };
}

/** 可脚本化的窗口探针：每次 collect 返回当前已收集的条目。 */
function scriptedProbe(
  script: Array<{
    requests: Array<{stableId: number; request: ObservedRequestLike}>;
    pageErrors?: string[];
  }>,
): ActionWindowProbe {
  let call = 0;
  return {
    mark: () => undefined,
    collect: () => {
      const step = script[Math.min(call, script.length - 1)]!;
      call += 1;
      return {
        requests: step.requests,
        pageErrors: step.pageErrors ?? [],
      };
    },
  };
}

describe('action observation (pure)', () => {
  it('uses a 1.5s settle timeout and only observes xhr/fetch/document', () => {
    assert.equal(OBSERVATION_SETTLE_TIMEOUT_MS, 1500);
    assert.equal(isObservedResourceType('xhr'), true);
    assert.equal(isObservedResourceType('Fetch'), true);
    assert.equal(isObservedResourceType('document'), true);
    assert.equal(isObservedResourceType('image'), false);
    assert.equal(isObservedResourceType('script'), false);
  });

  it('settles when window requests finish inside the timeout', async () => {
    const request = fakeRequest({
      url: 'https://example.com/api/x',
      status: 201,
    });
    const probe = scriptedProbe([{requests: [{stableId: 1, request}]}]);
    const result = await observeActionWindow(probe, {timeoutMs: 500});
    assert.equal(result.settled, true);
    assert.equal(result.pending.length, 0);
    assert.equal(result.failed.length, 0);
    assert.deepEqual(result.requests, [
      {
        id: 1,
        method: 'GET',
        url: 'https://example.com/api/x',
        resourceType: 'xhr',
        status: 201,
      },
    ]);
    assert.ok(result.waitedMs >= 0 && result.waitedMs < 500);
  });

  it('marks requests still in flight at the timeout as pending', async () => {
    const request = fakeRequest({
      url: 'https://example.com/api/slow',
      neverResolves: true,
    });
    const probe = scriptedProbe([{requests: [{stableId: 2, request}]}]);
    const result = await observeActionWindow(probe, {
      timeoutMs: 60,
      pollIntervalMs: 10,
    });
    assert.equal(result.settled, false);
    assert.equal(result.pending.length, 1);
    assert.equal(result.pending[0]!.url, 'https://example.com/api/slow');
    assert.ok(result.waitedMs >= 50);
  });

  it('summarizes failed requests and page errors', async () => {
    const failed = fakeRequest({
      url: 'https://example.com/api/boom',
      failure: 'net::ERR_FAILED',
    });
    const httpError = fakeRequest({
      url: 'https://example.com/api/500',
      status: 500,
    });
    const probe = scriptedProbe([
      {
        requests: [
          {stableId: 3, request: failed},
          {stableId: 4, request: httpError},
        ],
        pageErrors: ['TypeError: sign is not a function'],
      },
    ]);
    const result = await observeActionWindow(probe, {timeoutMs: 300});
    assert.equal(result.settled, true);
    assert.equal(result.failed.length, 2);
    assert.equal(result.failed[0]!.error, 'net::ERR_FAILED');
    assert.equal(result.failed[1]!.error, 'HTTP 500');
    assert.deepEqual(result.pageErrors, ['TypeError: sign is not a function']);
  });

  it('ignores resource types outside xhr/fetch/document', async () => {
    const image = fakeRequest({
      url: 'https://example.com/a.png',
      resourceType: 'image',
    });
    const xhr = fakeRequest({url: 'https://example.com/api'});
    const probe = scriptedProbe([
      {
        requests: [
          {stableId: 5, request: image},
          {stableId: 6, request: xhr},
        ],
      },
    ]);
    const result = await observeActionWindow(probe, {timeoutMs: 300});
    assert.equal(result.requests.length, 1);
    assert.equal(result.requests[0]!.id, 6);
  });

  it('waits for a request that only appears on a later poll', async () => {
    const late = fakeRequest({
      url: 'https://example.com/api/late',
      responseDelayMs: 20,
    });
    const probe = scriptedProbe([
      {requests: []},
      {requests: [{stableId: 7, request: late}]},
    ]);
    const result = await observeActionWindow(probe, {
      timeoutMs: 500,
      pollIntervalMs: 10,
    });
    assert.equal(result.settled, true);
    assert.equal(result.requests.length, 1);
    assert.equal(result.requests[0]!.url, 'https://example.com/api/late');
  });

  it('keeps observing after a finished request so a later-registered slow request is not missed', async () => {
    const fast = fakeRequest({
      url: 'https://example.com/api/fast',
      status: 200,
    });
    const slow = fakeRequest({
      url: 'https://example.com/api/slow',
      neverResolves: true,
    });
    // 第一次轮询只看到已结束的 fast；第二次轮询才登记 slow（CDP 事件异步到达）
    const probe = scriptedProbe([
      {requests: [{stableId: 8, request: fast}]},
      {
        requests: [
          {stableId: 8, request: fast},
          {stableId: 9, request: slow},
        ],
      },
    ]);
    const result = await observeActionWindow(probe, {
      timeoutMs: 400,
      pollIntervalMs: 10,
    });
    assert.equal(result.settled, false);
    assert.equal(result.pending.length, 1);
    assert.equal(result.pending[0]!.url, 'https://example.com/api/slow');
    assert.ok(result.requests.some(r => r.url.endsWith('/api/fast')));
  });

  it('builds a stable observation payload and concise text lines', () => {
    const observation = buildObservation({
      waitedMs: 42,
      settled: false,
      requests: [
        {
          id: 1,
          method: 'POST',
          url: 'https://example.com/login',
          resourceType: 'xhr',
          status: 200,
        },
        {
          id: 2,
          method: 'GET',
          url: 'https://example.com/api/slow',
          resourceType: 'fetch',
        },
      ],
      pending: [
        {
          id: 2,
          method: 'GET',
          url: 'https://example.com/api/slow',
          resourceType: 'fetch',
        },
      ],
      failed: [
        {
          id: 3,
          method: 'GET',
          url: 'https://example.com/api/500',
          resourceType: 'xhr',
          status: 500,
          error: 'HTTP 500',
        },
      ],
      pageErrors: ['boom'],
      snapshot: {
        status: 'delta',
        baseRevision: 1,
        added: 1,
        removed: 0,
        changed: 0,
        entries: [],
        lines: ['status=delta revision=2 base=1 +1 -0 ~0'],
      },
    });
    assert.deepEqual(Object.keys(observation), [
      'waitedMs',
      'settled',
      'requests',
      'pending',
      'failed',
      'pageErrors',
      'snapshot',
    ]);
    const lines = formatObservationLines(observation);
    assert.equal(
      lines[0],
      'observation: waitedMs=42 settled=false requests=2 pending=1 failed=1 pageErrors=1',
    );
    assert.ok(lines.some(line => line.includes('(pending)')));
    assert.ok(lines.some(line => line.includes('!HTTP 500')));
    assert.ok(lines.some(line => line.includes('pageerror: boom')));
    assert.ok(lines.some(line => line.includes('status=delta revision=2')));
  });

  it('keeps requests and page errors seen before a navigation inside the window', async () => {
    // 模拟动作窗口内发生导航：第一次 collect 只看到导航前的条目，
    // 之后 PageCollector 开了新桶，旧条目从“当前桶”里消失。
    const beforeNav = fakeRequest({url: 'https://example.com/api/before'});
    const afterNav = fakeRequest({url: 'https://example.com/api/after'});
    const probe = scriptedProbe([
      {
        requests: [{stableId: 1, request: beforeNav}],
        pageErrors: ['TypeError: pre-nav'],
      },
      {
        requests: [{stableId: 2, request: afterNav}],
        pageErrors: [],
      },
    ]);
    const result = await observeActionWindow(probe, {
      timeoutMs: 300,
      pollIntervalMs: 10,
    });
    assert.deepEqual(result.requests.map(r => r.url).sort(), [
      'https://example.com/api/after',
      'https://example.com/api/before',
    ]);
    assert.deepEqual(result.pageErrors, ['TypeError: pre-nav']);
  });

  it('omits snapshot from the payload when no snapshot was captured', () => {
    const observation = buildObservation({
      waitedMs: 0,
      settled: true,
      requests: [],
      pending: [],
      failed: [],
      pageErrors: [],
    });
    assert.equal('snapshot' in observation, false);
  });
});
