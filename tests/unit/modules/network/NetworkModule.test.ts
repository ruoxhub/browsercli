/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */
import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {
  buildEvidenceCorrelations,
  isTextualContentType,
  NetworkModule,
  sanitizeNetworkHeaders,
  SENSITIVE_NETWORK_HEADERS,
  TEXTUAL_CONTENT_TYPES,
  type NetworkPageServices,
  type WebSocketData,
} from '../../../../src/modules/network/index.js';
import {PageSnapshotManager} from '../../../../src/modules/snapshot/PageSnapshotManager.js';
import {BrowserPage} from '../../../../src/worker/BrowserPage.js';
import {
  ConsoleMessageCollector,
  NetworkRequestCollector,
  WsCollector,
} from '../../../../src/worker/collectors.js';
import {PageHealthTracker} from '../../../../src/worker/context/PageHealthTracker.js';
import {materializeResponseIntent} from '../../../../src/worker/ToolResponse.js';
import {
  createFakeBrowserPage,
  createFakeNetworkPageServices,
} from '../../helpers/fakeBrowserFixtures.js';

function makeWs(
  requestId: string,
  url: string,
  frames: WebSocketData['frames'],
): WebSocketData {
  return {
    connection: {requestId, url, status: 'open', createdAt: 1},
    frames,
  };
}

function makeFrame(
  direction: 'sent' | 'received',
  payloadData: string,
  timestamp = 1,
) {
  return {
    requestId: 'ws-1',
    direction,
    timestamp,
    opcode: 1,
    payloadData,
  };
}

describe('NetworkModule domain helpers', () => {
  it('redacts sensitive headers by default and respects includeSecrets without mutating input', () => {
    const raw = {
      accept: 'application/json',
      cookie: 'session=abc123; other=xyz',
      Authorization: 'Bearer secret-token',
      'Set-Cookie': 'sid=1; HttpOnly',
      'Proxy-Authorization': 'Basic dXNlcjpwYXNz',
      'x-sign': 'deadbeef',
    };

    const sanitized = sanitizeNetworkHeaders(raw);
    assert.equal(sanitized.accept, 'application/json');
    assert.equal(sanitized['x-sign'], 'deadbeef');
    assert.equal(
      sanitized.cookie,
      `[redacted (${raw.cookie.length} chars); pass --includeSecrets to inspect]`,
    );
    assert.equal(
      sanitized.Authorization,
      `[redacted (${raw.Authorization.length} chars); pass --includeSecrets to inspect]`,
    );
    assert.deepEqual(sanitizeNetworkHeaders({cookie: ''}), {cookie: ''});
    assert.deepEqual([...SENSITIVE_NETWORK_HEADERS].sort(), [
      'authorization',
      'cookie',
      'proxy-authorization',
      'set-cookie',
    ]);

    const rawCopy = {cookie: 'sid=1'};
    const unredacted = sanitizeNetworkHeaders(rawCopy, true);
    assert.deepEqual(unredacted, rawCopy);
    assert.notEqual(unredacted, rawCopy);
  });

  it('matches textual MIME types using the explicit whitelist', () => {
    assert.equal(isTextualContentType('application/json'), true);
    assert.equal(isTextualContentType('text/html; charset=utf-8'), true);
    assert.equal(isTextualContentType('application/javascript'), true);
    assert.equal(isTextualContentType('application/wasm'), false);
    assert.equal(isTextualContentType('application/x-protobuf'), false);
    assert.equal(isTextualContentType('image/png'), false);
    assert.equal(isTextualContentType(''), false);
    assert.deepEqual(TEXTUAL_CONTENT_TYPES, ['json', 'text', 'javascript']);
  });

  it('builds signature evidence correlations only for requests with signature headers', () => {
    const signedReq = {
      url: () => 'https://api.test/pay',
      headers: () => ({
        accept: 'application/json',
        'x-sign': 'abc',
        nonce: '1',
      }),
    };
    const plainReq = {
      url: () => 'https://api.test/static.js',
      headers: () => ({accept: '*/*'}),
    };
    const page: NetworkPageServices = createFakeNetworkPageServices({
      getNetworkRequestStableId: (req: unknown) => (req === signedReq ? 7 : 8),
      getRequestInitiator: (req: unknown) =>
        req === signedReq ? {type: 'script', url: 'app.js'} : undefined,
    });

    const correlations = buildEvidenceCorrelations(
      [signedReq as never, plainReq as never],
      page,
    );
    assert.equal(correlations.length, 1);
    assert.equal(correlations[0]!.reqid, 7);
    assert.deepEqual(correlations[0]!.signatureIndicators, ['x-sign', 'nonce']);
    assert.deepEqual(correlations[0]!.initiator, {
      type: 'script',
      url: 'app.js',
    });
  });
});

describe('NetworkModule per-page ownership & WebSocket cache safety', () => {
  it('isolates wsid=1 caches across tabs and invalidates when frames grow', async () => {
    const wsA = makeWs('a', 'wss://tab-a.test', [makeFrame('sent', 'hello')]);
    const wsB = makeWs('b', 'wss://tab-b.test', [
      makeFrame('received', 'world-1'),
      makeFrame('received', 'world-2'),
    ]);

    const modA = new NetworkModule(
      createFakeNetworkPageServices({
        id: 'page-a',
        getWebSocketConnectionById: () => wsA,
      }),
    );
    const modB = new NetworkModule(
      createFakeNetworkPageServices({
        id: 'page-b',
        getWebSocketConnectionById: () => wsB,
      }),
    );

    const sumA = await modA.analyzeWebSocketMessages({wsid: 1});
    assert.equal(sumA.success, true);
    const groupA = sumA.data!.groups[0]!.id;

    // Tab B has 2 received frames — must NOT see Tab A's 1 sent frame from wsid=1
    const msgsB = await modB.getWebSocketMessages({wsid: 1, groupId: groupA});
    assert.equal(msgsB.result.success, true);
    assert.equal(msgsB.result.data?.pagination?.total, 2);
    assert.equal(msgsB.rawFrames?.length, 2);

    // Appending a frame on Tab A must invalidate the WeakMap cache automatically
    wsA.frames.push(makeFrame('sent', 'hello-2', 2));
    const msgsA = await modA.getWebSocketMessages({wsid: 1, groupId: groupA});
    assert.equal(msgsA.result.success, true);
    assert.equal(msgsA.result.data?.pagination?.total, 2);
    assert.equal(msgsA.rawFrames?.length, 2);
  });

  it('passes rawFrame/rawFrames as companion fields without leaking into structuredContent', async () => {
    const ws = makeWs('a', 'wss://echo.test', [
      makeFrame('sent', 'secret-sent'),
      makeFrame('received', 'secret-recv'),
    ]);
    const mod = new NetworkModule(
      createFakeNetworkPageServices({
        getWebSocketConnectionById: () => ws,
      }),
    );

    const single = mod.getWebSocketMessage({wsid: 1, frameIndex: 0});
    assert.ok(single.rawFrame);
    assert.equal('rawFrame' in single.result, false);
    const singleEnvelope = materializeResponseIntent({
      kind: 'websocket',
      tooltype: 'get_websocket_message',
      ...single,
    });
    assert.equal('rawFrame' in singleEnvelope, false);
    assert.match(String(singleEnvelope.message), /secret-sent/);

    const list = await mod.getWebSocketMessages({wsid: 1, direction: 'sent'});
    assert.equal(list.rawFrames?.length, 1);
    assert.equal('rawFrames' in list.result, false);
    const listEnvelope = materializeResponseIntent({
      kind: 'websocket',
      tooltype: 'get_websocket_messages',
      ...list,
      filteredIndices: list.result.data?.filteredIndices,
    });
    assert.equal('rawFrames' in listEnvelope, false);
    assert.match(String(listEnvelope.message), /Showing 1-1 of 1 frames/);
    assert.match(String(listEnvelope.message), /↑/);
  });

  it('BrowserPage lazily owns a dedicated NetworkModule and drops it on dispose', async () => {
    const makeBp = (id: string) =>
      new BrowserPage(id, createFakeBrowserPage(), {
        collectors: {
          network: new NetworkRequestCollector(),
          console: new ConsoleMessageCollector(),
          ws: new WsCollector(),
        },
        snapshotManager: new PageSnapshotManager(),
        healthTracker: new PageHealthTracker(),
      });

    const bp1 = makeBp('p1');
    const bp2 = makeBp('p2');
    const mod1 = bp1.getNetworkModule();
    assert.equal(bp1.getNetworkModule(), mod1);
    assert.notEqual(bp1.getNetworkModule(), bp2.getNetworkModule());

    await bp1.dispose();
    await bp2.dispose();
  });
});
