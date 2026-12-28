/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert';
import {describe, it} from 'node:test';

import {
  getCoverageStart,
  parseCoverageScripts,
  projectCoverage,
  startPreciseCoverage,
  stopPreciseCoverage,
  takePreciseCoverage,
  type CdpClient,
  type ScriptCoverage,
} from '../../../../src/modules/coverage/CoverageManager.js';
import {
  projectEventListener,
  projectEventListeners,
  summarizeEventListeners,
} from '../../../../src/modules/coverage/eventListeners.js';

function fakeClient(
  responder?: (method: string, params?: Record<string, unknown>) => unknown,
) {
  const calls: Array<{method: string; params?: Record<string, unknown>}> = [];
  const client: CdpClient = {
    async send(method, params) {
      calls.push({method, params});
      return responder ? responder(method, params) : {};
    },
  };
  return {client, calls};
}

const sampleScripts: ScriptCoverage[] = [
  {
    scriptId: '1',
    url: 'https://example.test/app.js',
    functions: [
      {
        functionName: '',
        ranges: [{startOffset: 0, endOffset: 100, count: 1}],
        isBlockCoverage: true,
      },
      {
        functionName: 'unused',
        ranges: [{startOffset: 100, endOffset: 200, count: 0}],
        isBlockCoverage: true,
      },
      {
        functionName: 'partially',
        ranges: [
          {startOffset: 200, endOffset: 300, count: 2},
          {startOffset: 240, endOffset: 260, count: 0},
        ],
        isBlockCoverage: true,
      },
    ],
  },
  {
    scriptId: '2',
    url: 'https://example.test/vendor.js',
    functions: [
      {
        functionName: 'init',
        ranges: [
          {startOffset: 0, endOffset: 50, count: 3},
          {startOffset: 10, endOffset: 20, count: 0},
          {startOffset: 30, endOffset: 40, count: 0},
        ],
        isBlockCoverage: true,
      },
    ],
  },
];

describe('coverage manager', () => {
  it('starts precise coverage with profiler enable', async () => {
    const {client, calls} = fakeClient();
    const result = await startPreciseCoverage(client, {
      callCount: true,
      detailed: false,
    });
    assert.equal(result.callCount, true);
    assert.equal(result.detailed, false);
    assert.equal(typeof result.startedAt, 'number');
    assert.deepEqual(
      calls.map(c => c.method),
      ['Profiler.enable', 'Profiler.startPreciseCoverage'],
    );
    assert.deepEqual(calls[1].params, {callCount: true, detailed: false});
  });

  it('parses takePreciseCoverage output into scripts', async () => {
    const {client} = fakeClient(method => {
      if (method === 'Profiler.takePreciseCoverage') {
        return {result: sampleScripts, timestamp: 123};
      }
      return {};
    });
    const result = await takePreciseCoverage(client);
    assert.equal(result.timestamp, 123);
    assert.equal(result.scripts.length, 2);
    assert.equal(result.scripts[0].functions.length, 3);
    assert.equal(result.scripts[1].functions[0].functionName, 'init');
  });

  it('accumulates V8 deltas by script and function without modifying earlier results', async () => {
    const delta = structuredClone(sampleScripts[0]);
    const fn = delta.functions[2];
    fn.ranges = [
      {startOffset: 200, endOffset: 300, count: 1},
      {startOffset: 220, endOffset: 240, count: 0},
    ];
    delta.functions = [fn];
    const empty = structuredClone(delta);
    empty.functions[0].ranges = [{startOffset: 200, endOffset: 300, count: 0}];
    const snapshots = [sampleScripts, [empty], [delta]];
    const {client} = fakeClient(method => {
      if (method === 'Profiler.takePreciseCoverage')
        return {result: snapshots.shift()};
    });
    await startPreciseCoverage(client);
    const first = await takePreciseCoverage(client);
    assert.deepStrictEqual(
      (await takePreciseCoverage(client)).scripts,
      sampleScripts,
    );
    const final = await stopPreciseCoverage(client);
    assert.deepStrictEqual(first.scripts, sampleScripts);
    assert.deepStrictEqual(final.scripts[1], sampleScripts[1]);
    assert.deepStrictEqual(final.scripts[0].functions[2].ranges, [
      {startOffset: 200, endOffset: 300, count: 3},
      {startOffset: 220, endOffset: 240, count: 2},
      {startOffset: 240, endOffset: 260, count: 1},
    ]);
  });

  it('isolates sessions, resets on restart and preserves binary counts', async () => {
    const sample = () => ({result: [sampleScripts[0]]});
    const {client} = fakeClient(sample);
    const other = fakeClient(sample).client;
    await startPreciseCoverage(client);
    await startPreciseCoverage(other, {callCount: false});
    await takePreciseCoverage(client);
    await takePreciseCoverage(other);
    const count = async (target: CdpClient) =>
      (await stopPreciseCoverage(target)).scripts[0].functions[0].ranges[0]
        .count;
    assert.equal(await count(client), 2);
    assert.equal(await count(other), 1);
    await startPreciseCoverage(client);
    assert.equal(await count(client), 1);
  });

  it('inherits counts from nested blocks when a later sample omits them', async () => {
    const script = structuredClone(sampleScripts[1]);
    const fn = script.functions[0];
    fn.ranges = [
      {startOffset: 0, endOffset: 50, count: 3},
      {startOffset: 10, endOffset: 40, count: 2},
      {startOffset: 20, endOffset: 30, count: 0},
    ];
    const {client} = fakeClient(() => ({result: [script]}));
    await startPreciseCoverage(client);
    await takePreciseCoverage(client);
    fn.ranges = [{startOffset: 0, endOffset: 50, count: 1}];
    const final = await stopPreciseCoverage(client);
    assert.deepStrictEqual(final.scripts[0].functions[0].ranges, [
      {startOffset: 0, endOffset: 50, count: 4},
      {startOffset: 10, endOffset: 20, count: 3},
      {startOffset: 20, endOffset: 30, count: 1},
      {startOffset: 30, endOffset: 40, count: 3},
    ]);
  });

  it('disables the profiler after a start failure without masking the original error', async () => {
    const {client, calls} = fakeClient(method => {
      if (method !== 'Profiler.enable') throw new Error(method);
    });
    await assert.rejects(startPreciseCoverage(client), /startPreciseCoverage/);
    assert.equal(calls.at(-1)?.method, 'Profiler.disable');
  });

  it('tries all cleanup steps and lets the caller retry a failed stop', async () => {
    let failing = false;
    const {client, calls} = fakeClient(method => {
      if (failing) throw new Error(method);
    });
    await startPreciseCoverage(client);
    failing = true;
    await assert.rejects(stopPreciseCoverage(client), /takePreciseCoverage/);
    assert.deepStrictEqual(
      calls.slice(2).map(c => c.method),
      [
        'Profiler.takePreciseCoverage',
        'Profiler.stopPreciseCoverage',
        'Profiler.disable',
      ],
    );
    assert.ok(getCoverageStart(client));
    failing = false;
    await stopPreciseCoverage(client);
    assert.equal(getCoverageStart(client), undefined);
  });

  it('retries only disable after the profiler stopped and returns the original snapshot', async () => {
    let failed = false;
    const {client, calls} = fakeClient(method => {
      if (method === 'Profiler.disable' && !failed) {
        failed = true;
        throw new Error(method);
      }
      return {result: sampleScripts};
    });
    await startPreciseCoverage(client);
    await assert.rejects(stopPreciseCoverage(client), /Profiler.disable/);
    const count = calls.length;
    const final = await stopPreciseCoverage(client);
    assert.deepStrictEqual(final.scripts, sampleScripts);
    assert.deepStrictEqual(
      calls.slice(count).map(c => c.method),
      ['Profiler.disable'],
    );
    assert.equal(getCoverageStart(client), undefined);
  });

  it('drops malformed script and function entries safely', () => {
    const scripts = parseCoverageScripts({
      result: [
        null,
        {
          scriptId: 'x',
          url: 'u',
          functions: [
            null,
            {
              functionName: 'f',
              ranges: [{startOffset: 0, endOffset: 5, count: 1}],
            },
          ],
        },
        {scriptId: 'y'},
      ],
    });
    assert.equal(scripts.length, 2);
    assert.equal(scripts[0].functions.length, 1);
    assert.equal(scripts[0].functions[0].isBlockCoverage, false);
    assert.equal(scripts[1].functions.length, 0);
    assert.equal(parseCoverageScripts(undefined).length, 0);
  });

  it('summarizes and projects coverage with filters', () => {
    const summary = projectCoverage(sampleScripts, {includeFunctions: false});
    assert.equal(summary.summary.scriptCount, 2);
    assert.equal(summary.summary.functionCount, 4);
    assert.equal(summary.summary.coveredFunctions, 3);
    assert.equal(summary.summary.uncoveredFunctions, 1);
    assert.equal(summary.summary.rangeCount, 7);
    assert.equal(summary.summary.coveredRanges, 3);
    assert.equal(summary.summary.uncoveredRanges, 4);
    assert.equal(summary.summary.coveredRangeRatio, 3 / 7);
    assert.equal(summary.functions, undefined);

    const vendor = summary.scripts.find(s => s.scriptId === '2');
    assert.ok(vendor);
    assert.equal(vendor.rangeCount, 3);
    assert.equal(vendor.coveredRanges, 1);
    assert.equal(vendor.uncoveredRanges, 2);

    const filtered = projectCoverage(sampleScripts, {
      urlFilter: 'vendor',
      onlyUncovered: true,
      includeFunctions: true,
    });
    assert.equal(filtered.scripts.length, 1);
    assert.equal(filtered.scripts[0].scriptId, '2');
    assert.ok(filtered.functions);
    assert.equal(filtered.functions['2'].length, 1);
    assert.equal(filtered.truncated, false);
    assert.equal(filtered.filtered, true);

    const onlyCovered = projectCoverage(sampleScripts, {onlyUncovered: true});
    assert.equal(onlyCovered.scripts.length, 2);
    const capped = projectCoverage(sampleScripts, {maxScripts: 1});
    assert.equal(capped.scripts.length, 1);
    assert.equal(capped.truncated, true);

    assert.throws(() => projectCoverage(sampleScripts, {urlFilter: '('}));
  });

  it('stops coverage after taking final result', async () => {
    const {client, calls} = fakeClient(method => {
      if (method === 'Profiler.takePreciseCoverage') {
        return {result: sampleScripts};
      }
      return {};
    });
    const result = await stopPreciseCoverage(client);
    assert.equal(result.scripts.length, 2);
    assert.deepEqual(
      calls.map(c => c.method),
      [
        'Profiler.takePreciseCoverage',
        'Profiler.stopPreciseCoverage',
        'Profiler.disable',
      ],
    );
  });
});

describe('event listener projection', () => {
  const rawListeners = [
    {
      type: 'click',
      useCapture: false,
      passive: false,
      once: false,
      scriptId: '3',
      lineNumber: 10,
      columnNumber: 4,
      backendNodeId: 42,
      handler: {description: 'function onClick() {}'},
    },
    {
      type: 'click',
      useCapture: true,
      passive: false,
      once: true,
      originalHandler: {scriptId: '4', lineNumber: 1, columnNumber: 2},
    },
    {type: 'input', useCapture: false, passive: true, once: false},
    {useCapture: false},
    null,
  ];

  it('projects a single listener and drops malformed ones', () => {
    const record = projectEventListener(rawListeners[0]);
    assert.ok(record);
    assert.equal(record.type, 'click');
    assert.equal(record.handlerName, 'function onClick() {}');
    assert.equal(record.backendNodeId, 42);
    assert.equal(projectEventListener(rawListeners[3]), null);
    assert.equal(projectEventListener(null), null);

    const withOriginal = projectEventListener(rawListeners[1]);
    assert.ok(withOriginal);
    assert.deepEqual(withOriginal.originalHandler, {
      scriptId: '4',
      lineNumber: 1,
      columnNumber: 2,
    });
  });

  it('summarizes and filters listeners with truncation', () => {
    const projection = projectEventListeners(rawListeners, {maxListeners: 10});
    assert.equal(projection.listeners.length, 3);
    assert.equal(projection.truncated, false);
    assert.equal(projection.summary.total, 3);
    assert.equal(projection.summary.captureCount, 1);
    assert.equal(projection.summary.passiveCount, 1);
    assert.equal(projection.summary.onceCount, 1);
    assert.deepEqual(projection.summary.byType, {click: 2, input: 1});

    const clicks = projectEventListeners(rawListeners, {types: ['click']});
    assert.equal(clicks.listeners.length, 2);

    const capped = projectEventListeners(rawListeners, {
      types: ['click'],
      maxListeners: 1,
    });
    assert.equal(capped.listeners.length, 1);
    assert.equal(capped.truncated, true);
    assert.deepEqual(capped.summary, {
      total: 2,
      listenerCount: 2,
      captureCount: 1,
      passiveCount: 0,
      onceCount: 1,
      byType: {click: 2},
    });

    assert.equal(summarizeEventListeners([]).total, 0);
    assert.equal(projectEventListeners(undefined).listeners.length, 0);
  });

  it('counts event types that share names with Object properties', () => {
    const {summary} = projectEventListeners([
      {type: 'constructor'},
      {type: '__proto__'},
      {type: 'constructor'},
    ]);
    assert.deepEqual(summary.byType, {constructor: 2, ['__proto__']: 1});
  });
});
