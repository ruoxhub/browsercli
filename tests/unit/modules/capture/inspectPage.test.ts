/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert';
import {describe, it} from 'node:test';

import {
  buildInspectPageCapture,
  computeWebSocketFrameByteSize,
  summarizeInspectPageCapture,
  type InspectPageCaptureInput,
} from '../../../../src/modules/capture/inspectPage.js';
import {inspectPageTool} from '../../../../src/tools/page_capture.js';

function baseInput(): InspectPageCaptureInput {
  return {
    url: 'https://example.test/',
    title: 'Example',
    snapshot: {snapshotId: 's1', formattedText: '- button', nodeCount: 3},
    console: [{type: 'log', text: 'hello'}],
    network: [{url: 'https://example.test/api', method: 'GET', status: 200}],
    websockets: [
      {
        url: 'wss://example.test/socket',
        frames: [
          {direction: 'received', size: 10},
          {direction: 'sent', size: 5},
        ],
      },
    ],
    scripts: [
      {src: 'https://example.test/app.js', inline: false, textLength: 0},
      {
        src: null,
        inline: true,
        textLength: 12,
        source: 'console.log(1)',
      },
    ],
    resources: [
      {
        name: 'https://example.test/app.js',
        initiatorType: 'script',
        durationMs: 5,
      },
    ],
    workers: [
      {
        kind: 'service-worker',
        scope: 'https://example.test/',
        scriptUrl: 'https://example.test/sw.js',
      },
    ],
    storage: {
      cookies: {sessionid: 'abc'},
      local: {theme: 'dark'},
      session: {'debug:token': 'xyz'},
    },
  };
}

describe('inspect_page capture builder', () => {
  it('produces a complete capture when nothing is truncated', () => {
    const capture = buildInspectPageCapture(baseInput(), {
      observationMs: 500,
    });
    assert.equal(capture.completeness, 'complete');
    assert.deepEqual(capture.truncation, []);
    assert.deepEqual(capture.unavailable, []);
    assert.equal(capture.console.total, 1);
    assert.equal(capture.network.requests[0].status, 200);
    assert.equal(capture.websockets.totalFrames, 2);
    assert.equal(capture.websockets.totalBytes, 15);
    assert.equal(capture.summary.scripts, 2);
    assert.equal(capture.summary.storageKeys, 3);
    assert.equal(capture.summary.snapshotNodes, 3);
  });

  it('omits script source, storage values and stores redacted fingerprints by default', () => {
    const capture = buildInspectPageCapture(baseInput());
    assert.equal(capture.scripts.items[1].source, undefined);
    const local = capture.storage.localStorage;
    assert.ok(local);
    assert.equal(local.entries[0].key, 'theme');
    assert.equal(local.entries[0].value, undefined);
    assert.equal(local.entries[0].fingerprint.length, 16);
    assert.notEqual(local.entries[0].fingerprint, 'dark');
    // deterministic fingerprint
    const again = buildInspectPageCapture(baseInput());
    assert.equal(
      again.storage.localStorage?.entries[0].fingerprint,
      local.entries[0].fingerprint,
    );
    // sorted keys
    assert.deepEqual(capture.storage.sessionStorage?.keys, ['debug:token']);
  });

  it('includes script source and storage values only when requested', () => {
    const capture = buildInspectPageCapture(baseInput(), {
      includeScriptSources: true,
      includeStorageValues: true,
    });
    assert.equal(capture.scripts.items[1].source, 'console.log(1)');
    assert.equal(capture.storage.localStorage?.entries[0].value, 'dark');
  });

  it('marks capture truncated and reports excluded counts when limits are exceeded', () => {
    const input = baseInput();
    input.console = [
      {type: 'log', text: 'a'},
      {type: 'log', text: 'b'},
      {type: 'log', text: 'c'},
    ];
    input.websockets![0].frames = [
      {direction: 'received', size: 1},
      {direction: 'received', size: 2},
      {direction: 'sent', size: 3},
    ];
    const capture = buildInspectPageCapture(input, {
      maxConsole: 2,
      maxWebSocketFrames: 2,
    });
    assert.equal(capture.completeness, 'truncated');
    assert.ok(capture.truncation.includes('console'));
    assert.equal(capture.excluded.console, 1);
    assert.equal(capture.console.included, 2);
    assert.equal(capture.websockets.connections[0].frames.length, 2);
    assert.ok(capture.truncation.some(t => t.startsWith('websockets.frames:')));
  });

  it('marks capture partial when a section is unavailable', () => {
    const input = baseInput();
    input.unavailable = ['network: boom'];
    delete input.network;
    const capture = buildInspectPageCapture(input);
    assert.equal(capture.completeness, 'partial');
    assert.deepEqual(capture.unavailable, ['network: boom']);
    assert.equal(capture.network.total, 0);
  });

  it('summary projection omits verbose content', () => {
    const capture = buildInspectPageCapture(baseInput(), {
      includeScriptSources: true,
      includeStorageValues: true,
    });
    const summary = summarizeInspectPageCapture(capture);
    assert.equal(summary.url, 'https://example.test/');
    assert.equal(summary.completeness, 'complete');
    assert.equal(summary.scripts.included, 2);
    assert.equal(summary.scripts.sources[1].textLength, 12);
    assert.equal(
      (summary.scripts.sources[1] as Record<string, unknown>).source,
      undefined,
    );
    assert.deepEqual(summary.storage.localStorage?.keys, ['theme']);
    assert.equal(
      (summary.storage.localStorage as unknown as Record<string, unknown>)
        .entries,
      undefined,
    );
    assert.equal(
      (summary as unknown as Record<string, unknown>).snapshot,
      undefined,
    );
  });

  it('computes WebSocket frame byte size for UTF-8 text and base64 binary frames', () => {
    // Text frames (opcode 1): multi-byte UTF-8 characters vs UTF-16 code units
    assert.equal(computeWebSocketFrameByteSize('hello', 1), 5);
    assert.equal(computeWebSocketFrameByteSize('你好', 1), 6);
    assert.equal(computeWebSocketFrameByteSize('🚀', 1), 4);
    assert.equal(computeWebSocketFrameByteSize('', 1), 0);
    assert.equal(computeWebSocketFrameByteSize(undefined, 1), 0);

    // Binary frames (opcode 2): base64-encoded bytes
    assert.equal(
      computeWebSocketFrameByteSize(Buffer.from([1]).toString('base64'), 2),
      1,
    );
    assert.equal(
      computeWebSocketFrameByteSize(Buffer.from([1, 2]).toString('base64'), 2),
      2,
    );
    assert.equal(
      computeWebSocketFrameByteSize(
        Buffer.from([1, 2, 3, 4, 5]).toString('base64'),
        2,
      ),
      5,
    );
  });

  it('uses included storage entry count in summary.storageKeys when truncated', () => {
    const input = baseInput();
    input.storage = {
      cookies: {a: '1', b: '2', c: '3'},
      local: {x: '10', y: '20', z: '30'},
    };
    const capture = buildInspectPageCapture(input, {maxStorageEntries: 2});
    assert.equal(capture.completeness, 'truncated');
    assert.equal(capture.storage.cookies?.count, 3);
    assert.equal(capture.storage.cookies?.entries.length, 2);
    assert.equal(capture.summary.storageKeys, 4);
  });
});

describe('inspect_page tool', () => {
  it('marks localStorage/sessionStorage unavailable without frame, preserves evaluate failure reasons, and computes WS byte sizes', async () => {
    const fakePage = {
      rawPage: {
        url: () => 'https://example.test/',
        title: async () => 'Test',
        evaluate: async () => {
          throw new Error('Execution context was destroyed');
        },
        context: () => ({
          cookies: async () => [{name: 'sid', value: 'v1'}],
        }),
      },
      getSelectedFrameOrNull: () => null,
      getWebSocketConnections: () => [
        {
          connection: {url: 'wss://example.test/ws'},
          frames: [
            {direction: 'sent', opcode: 1, payloadData: '你好', timestamp: 1},
            {
              direction: 'received',
              opcode: 2,
              payloadData: Buffer.from([1, 2, 3, 4, 5]).toString('base64'),
              timestamp: 2,
            },
          ],
        },
      ],
    };

    let structured: Record<string, unknown> | undefined;
    await inspectPageTool.handler(
      {
        page: fakePage,
        params: {
          durationMs: 0,
          sections: ['storage', 'scripts', 'websockets'],
        },
      } as never,
      {
        setStructuredContent(payload: Record<string, unknown>) {
          structured = payload;
        },
      } as never,
      {} as never,
    );
    assert.ok(structured);
    const data = structured.data as {
      completeness: string;
      unavailable: string[];
      websockets: {
        totalBytes: number;
        connections: Array<{frames: Array<{size: number}>}>;
      };
    };
    assert.equal(data.completeness, 'partial');
    assert.ok(
      data.unavailable.some(item => item.includes('storage.localStorage')),
    );
    assert.ok(
      data.unavailable.some(item => item.includes('storage.sessionStorage')),
    );
    assert.ok(
      data.unavailable.some(
        item =>
          item.startsWith('scripts:') &&
          item.includes('Execution context was destroyed'),
      ),
    );
    assert.equal(data.websockets.connections[0].frames[0].size, 6);
    assert.equal(data.websockets.connections[0].frames[1].size, 5);
    assert.equal(data.websockets.totalBytes, 11);
  });
});
