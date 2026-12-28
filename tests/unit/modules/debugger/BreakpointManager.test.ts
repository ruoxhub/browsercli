/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import assert from 'node:assert';
import {describe, it} from 'node:test';

import {BreakpointManager} from '../../../../src/modules/debugger/BreakpointManager.js';
import {DebuggerManager} from '../../../../src/modules/debugger/DebuggerManager.js';
import {SourceIndex} from '../../../../src/modules/debugger/SourceIndex.js';
import type {CDPSession} from '../../../../src/third_party/index.js';
import {ErrorCodes, ToolError} from '../../../../src/utils/errors.js';

interface MockSession {
  send: (method: string, params?: unknown) => Promise<unknown>;
  on: (event: string, handler: () => void) => void;
  off: (event: string, handler: () => void) => void;
}

function makeSession(
  sendImpl: (method: string, params?: unknown) => unknown = () => ({}),
): MockSession & {
  calls: Array<{method: string; params?: unknown}>;
  listeners: Record<string, (...args: unknown[]) => void>;
} {
  const calls: Array<{method: string; params?: unknown}> = [];
  const listeners: Record<string, () => void> = {};
  return {
    calls,
    listeners,
    async send(method: string, params?: unknown) {
      calls.push({method, params});
      return sendImpl(method, params);
    },
    on(event: string, handler: () => void) {
      listeners[event] = handler;
    },
    off(event: string) {
      delete listeners[event];
    },
  };
}

describe('BreakpointManager', () => {
  it('setBreakpointByUrl validates input and calls CDP with correct params', async () => {
    const session = makeSession(() => ({
      breakpointId: 'bp-1',
      locations: [],
    }));
    const mgr = new BreakpointManager(() => session as any);

    const bp = await mgr.setBreakpointByUrl({
      url: 'https://example.com/script.js',
      lineNumber: 42,
      columnNumber: 5,
      condition: 'x > 0',
    });

    assert.strictEqual(bp.breakpointId, 'bp-1');
    assert.strictEqual(bp.location.url, 'https://example.com/script.js');
    assert.strictEqual(bp.location.lineNumber, 42);
    assert.strictEqual(bp.condition, 'x > 0');
    assert.strictEqual(bp.enabled, true);
    assert.strictEqual(bp.hitCount, 0);

    assert.strictEqual(session.calls[0].method, 'Debugger.setBreakpointByUrl');
    assert.deepStrictEqual(session.calls[0].params, {
      url: 'https://example.com/script.js',
      lineNumber: 42,
      columnNumber: 5,
      condition: 'x > 0',
    });
  });

  it('stores locations resolved by CDP for URL breakpoints', async () => {
    const session = makeSession(() => ({
      breakpointId: 'bp-url-resolved',
      locations: [{scriptId: 'script-1', lineNumber: 43, columnNumber: 18}],
    }));
    const mgr = new BreakpointManager(() => session as any);

    const bp = await mgr.setBreakpointByUrl({
      url: 'https://example.com/script.js',
      lineNumber: 42,
    });

    assert.deepStrictEqual(bp.resolvedLocations, [
      {scriptId: 'script-1', lineNumber: 43, columnNumber: 18},
    ]);
    assert.deepStrictEqual(bp.requestedLocation, {
      url: 'https://example.com/script.js',
      lineNumber: 42,
      columnNumber: undefined,
    });
  });

  it('stores the actual location returned for script breakpoints', async () => {
    const session = makeSession(() => ({
      breakpointId: 'bp-script-resolved',
      actualLocation: {scriptId: 'script-1', lineNumber: 8, columnNumber: 12},
    }));
    const mgr = new BreakpointManager(() => session as any);

    const bp = await mgr.setBreakpoint({
      scriptId: 'script-1',
      lineNumber: 7,
      columnNumber: 0,
    });

    assert.deepStrictEqual(bp.resolvedLocations, [
      {scriptId: 'script-1', lineNumber: 8, columnNumber: 12},
    ]);
    assert.deepStrictEqual(bp.requestedLocation, {
      scriptId: 'script-1',
      lineNumber: 7,
      columnNumber: 0,
    });
  });

  it('setBreakpointByUrl rejects invalid parameters', async () => {
    const session = makeSession();
    const mgr = new BreakpointManager(() => session as any);

    await assert.rejects(
      () => mgr.setBreakpointByUrl({url: '', lineNumber: 0}),
      /url parameter is required/,
    );
    await assert.rejects(
      () => mgr.setBreakpointByUrl({url: 'https://x.com', lineNumber: -1}),
      /lineNumber must be a non-negative number/,
    );
    await assert.rejects(
      () =>
        mgr.setBreakpointByUrl({
          url: 'https://x.com',
          lineNumber: 0,
          columnNumber: -3,
        }),
      /columnNumber must be a non-negative number/,
    );
    assert.strictEqual(session.calls.length, 0);
  });

  it('removeBreakpoint throws when breakpoint is not registered', async () => {
    const session = makeSession();
    const mgr = new BreakpointManager(() => session as any);

    await assert.rejects(
      () => mgr.removeBreakpoint('unknown-bp'),
      /Breakpoint not found: unknown-bp/,
    );
  });

  it('incrementHitCounts increases hitCount for registered breakpoints', async () => {
    const session = makeSession(() => ({
      breakpointId: 'bp-1',
      locations: [],
    }));
    const mgr = new BreakpointManager(() => session as any);

    await mgr.setBreakpointByUrl({url: 'https://x.com', lineNumber: 1});
    assert.strictEqual(mgr.getBreakpoint('bp-1')!.hitCount, 0);

    mgr.incrementHitCounts(['bp-1', 'unknown-bp']);
    assert.strictEqual(mgr.getBreakpoint('bp-1')!.hitCount, 1);

    mgr.incrementHitCounts(undefined);
    assert.strictEqual(mgr.getBreakpoint('bp-1')!.hitCount, 1);
  });

  it('handleBreakpointResolved updates breakpoint location', async () => {
    const session = makeSession(() => ({breakpointId: 'bp-r', locations: []}));
    const mgr = new BreakpointManager(() => session as any);

    mgr.attachListeners(session as any);

    await mgr.setBreakpointByUrl({
      url: 'https://example.com/a.js',
      lineNumber: 10,
    });
    const bpBefore = mgr.getBreakpoint('bp-r');
    assert.strictEqual(bpBefore?.location.scriptId, undefined);

    const handler = session.listeners['Debugger.breakpointResolved'];
    if (handler) {
      handler({
        breakpointId: 'bp-r',
        location: {scriptId: 's99', lineNumber: 12, columnNumber: 3},
      });
    }

    const bpAfter = mgr.getBreakpoint('bp-r');
    assert.strictEqual(bpAfter?.location.scriptId, 's99');
    assert.strictEqual(bpAfter?.location.lineNumber, 12);
    assert.strictEqual(bpAfter?.location.columnNumber, 3);
  });

  it('consumes modern resolvedBreakpoints from scriptParsed', async () => {
    const session = makeSession(() => ({
      breakpointId: 'bp-modern',
      locations: [],
    }));
    const mgr = new BreakpointManager(() => session as any);
    mgr.attachListeners(session as any);

    await mgr.setBreakpointByUrl({
      url: 'https://example.com/a.js',
      lineNumber: 10,
    });
    session.listeners['Debugger.scriptParsed']?.({
      scriptId: 's100',
      url: 'https://example.com/a.js',
      startLine: 0,
      startColumn: 0,
      endLine: 20,
      endColumn: 0,
      resolvedBreakpoints: [
        {
          breakpointId: 'bp-modern',
          location: {scriptId: 's100', lineNumber: 10, columnNumber: 4},
        },
      ],
    });

    assert.deepStrictEqual(mgr.getBreakpoint('bp-modern')?.resolvedLocations, [
      {scriptId: 's100', lineNumber: 10, columnNumber: 4},
    ]);
  });

  it('setXhrBreakpoint and removeXhrBreakpoint dispatch DOMDebugger CDP commands', async () => {
    const session = makeSession();
    const mgr = new BreakpointManager(() => session as any);

    await mgr.setXhrBreakpoint('/api/sign');
    await mgr.removeXhrBreakpoint('/api/sign');

    assert.deepStrictEqual(session.calls, [
      {method: 'DOMDebugger.setXHRBreakpoint', params: {url: '/api/sign'}},
      {method: 'DOMDebugger.removeXHRBreakpoint', params: {url: '/api/sign'}},
    ]);
  });

  it('DebuggerManager coordinates 0-based CDP lines and 1-based CLI outputs across single-line and multiline scripts', async () => {
    const singleLine = 'var a=1;function computeToken(x){return x+1;}';
    const multiLine =
      'const header = 1;\nfunction signPayload(p) {\n  return p;\n}\n';
    const sources: Record<string, string> = {
      's-min': singleLine,
      's-multi': multiLine,
    };
    const cdpCalls: Array<{method: string; params?: unknown}> = [];
    const listeners: Record<string, Array<(p: unknown) => void>> = {};
    const session = {
      on: (event: string, fn: (p: unknown) => void) => {
        (listeners[event] ??= []).push(fn);
      },
      off: () => undefined,
      detach: async () => undefined,
      send: async (method: string, params?: Record<string, unknown>) => {
        cdpCalls.push({method, params});
        if (method === 'Debugger.searchInContent') {
          const sid = String(params?.scriptId ?? '');
          const q = String(params?.query ?? '');
          const src = sources[sid] ?? '';
          return {
            result: src.includes(q) ? [{lineNumber: 0, lineContent: src}] : [],
          };
        }
        if (method === 'Debugger.getScriptSource') {
          return {scriptSource: sources[String(params?.scriptId ?? '')] ?? ''};
        }
        if (method === 'Debugger.setBreakpointByUrl') {
          return {breakpointId: `bp-${cdpCalls.length}`, locations: []};
        }
        return {};
      },
    };

    const dm = new DebuggerManager({
      getActivePage: async () => ({}) as never,
    });

    await assert.rejects(
      () =>
        dm.installFunctionTrace({
          target: 'computeToken',
          logArgs: true,
          logStack: false,
        }),
      (err: unknown) =>
        err instanceof ToolError && err.code === ErrorCodes.PREREQUISITE,
    );

    await dm.enable(session as unknown as CDPSession);
    for (const fn of listeners['Debugger.scriptParsed'] ?? []) {
      fn({
        scriptId: 's-min',
        url: 'https://example.com/min.js',
        startLine: 0,
        startColumn: 0,
        endLine: 0,
        endColumn: singleLine.length,
      });
      fn({
        scriptId: 's-multi',
        url: 'https://example.com/app.js',
        startLine: 0,
        startColumn: 0,
        endLine: 4,
        endColumn: 0,
      });
    }

    const index = new SourceIndex({getLive: async () => dm});
    const searched = await index.search({
      query: 'computeToken',
      source: 'live',
    });
    const searchMatches = searched.data.matches as Array<{lineNumber: number}>;
    assert.strictEqual(searchMatches[0]?.lineNumber, 1);

    const bpMin = await dm.setBreakpointByText({
      text: 'computeToken',
      occurrence: 1,
    });
    assert.strictEqual(bpMin.lineNumber, 1);
    assert.strictEqual(bpMin.columnNumber, singleLine.indexOf('computeToken'));
    assert.ok(bpMin.contextPreview?.includes('computeToken'));

    const traceMulti = await dm.installFunctionTrace({
      target: 'signPayload',
      logArgs: true,
      logStack: true,
    });
    assert.strictEqual(traceMulti.lineNumber, 2);
    assert.strictEqual(traceMulti.columnNumber, 'function signPayload('.length);
    assert.strictEqual(traceMulti.mode, 'pause on call');

    const bpCalls = cdpCalls
      .filter(c => c.method === 'Debugger.setBreakpointByUrl')
      .map(c => {
        const p = c.params as {lineNumber: number; columnNumber: number};
        return {lineNumber: p.lineNumber, columnNumber: p.columnNumber};
      });
    assert.deepStrictEqual(bpCalls, [
      {lineNumber: 0, columnNumber: singleLine.indexOf('computeToken')},
      {lineNumber: 1, columnNumber: 'function signPayload('.length},
    ]);
  });
});
