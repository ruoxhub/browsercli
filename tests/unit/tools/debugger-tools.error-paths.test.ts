// @ts-nocheck
/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import assert from 'node:assert';
import {describe, it} from 'node:test';

import {
  breakOnXhr,
  debuggerStep,
  evaluateOnCallframe,
  getPausedInfo,
  getRequestInitiator,
  getScriptSource,
  inspectObject,
  listBreakpoints,
  listScripts,
  monitorEvents,
  pause,
  removeBreakpoint,
  removeXhrBreakpoint,
  resume,
  searchInSources,
  setBreakpoint,
  setBreakpointOnText,
  stopMonitor,
  traceFunction,
  getStorage,
} from '../../../src/tools/debugger.js';
import {materializeResponseIntent} from '../../../src/worker/ToolResponse.js';

interface DebuggerResponseHarness {
  lines: string[];
  appendResponseLine(value: string): void;
  setIncludePages(value: boolean): void;
  setIncludeNetworkRequests(value: boolean): void;
  setIncludeConsoleData(value: boolean): void;
  attachImage(value: unknown): void;
  attachNetworkRequest(id: number): void;
  attachConsoleMessage(id: number): void;
  setIncludeWebSocketConnections(value: boolean): void;
  attachWebSocket(id: number): void;
}

interface PausedStateHarness {
  isPaused: boolean;
  callFrames: Array<{
    callFrameId: string;
    location: {
      scriptId: string;
      lineNumber: number;
      columnNumber: number;
    };
  }>;
}

interface DebuggerContextHarness {
  isEnabled(): boolean;
  getPausedState?(): PausedStateHarness;
  evaluateOnCallFrame?(
    callFrameId: string,
    expression: string,
  ): Promise<{
    exceptionDetails?: {
      text: string;
      exception?: {description?: string};
    };
    result?: unknown;
  }>;
  getClient?(): object | null;
}

interface PageHarness {
  ensureDebugger(): Promise<DebuggerContextHarness>;
  rawPage: {
    evaluate(script: string): Promise<unknown>;
  };
  getSelectedFrameOrNull(): {
    evaluate(script: string): Promise<unknown>;
  };
  getNetworkRequestById(): {url(): string};
  getRequestInitiator(): unknown;
}

interface EmptyRequestHarness {
  page: PageHarness;
  params: Record<string, never>;
}

function makeResponse(): DebuggerResponseHarness {
  const lines: string[] = [];
  let structuredContent: unknown = null;
  return {
    lines,
    structuredContent,
    appendResponseLine: (v: string) => lines.push(v),
    emit: (intent: Parameters<typeof materializeResponseIntent>[0]) => {
      structuredContent = materializeResponseIntent(intent);
    },
    setStructuredContent: (v: unknown) => {
      structuredContent = v;
    },
    setIncludePages: () => undefined,
    setIncludeNetworkRequests: () => undefined,
    setIncludeConsoleData: () => undefined,
    attachImage: () => undefined,
    attachNetworkRequest: () => undefined,
    attachConsoleMessage: () => undefined,
    setIncludeWebSocketConnections: () => undefined,
    attachWebSocket: () => undefined,
  };
}

function makeDisabledPage(): PageHarness {
  return {
    ensureDebugger: async () => ({
      isEnabled: () => false,
    }),
    rawPage: {evaluate: async () => ({})},
    getSelectedFrameOrNull: () => ({evaluate: async () => ({})}),
    getNetworkRequestById: () => ({url: () => 'https://example.com'}),
    getRequestInitiator: () => undefined,
  };
}

describe('debugger tools error paths', () => {
  it('covers debugger-disabled early-return branches', async () => {
    const response = makeResponse();
    const targetPage = makeDisabledPage();

    await assert.rejects(async () => {
      await listScripts.handler(
        {page: targetPage, params: {}} as EmptyRequestHarness,
        response as unknown as Parameters<typeof listScripts.handler>[1],
        {} as never,
      );
    });
    await assert.rejects(async () => {
      await getScriptSource.handler(
        {page: targetPage, params: {scriptId: '1', length: 1000}},
        response as unknown as Parameters<typeof getScriptSource.handler>[1],
        {getPageId: () => 'page-1'} as never,
      );
    });
    await assert.rejects(async () => {
      await searchInSources.handler(
        {
          page: targetPage,
          params: {
            scriptId: '1',
            query: 'x',
            contextChars: 100,
            occurrence: 1,
            caseSensitive: true,
          },
        },
        response as unknown as Parameters<typeof searchInSources.handler>[1],
        {} as never,
      );
    });
    // 全局搜索（不带 scriptId）在 debugger 不可用时按 source='auto' 回退到本地缓存，
    // 属于优雅降级：不抛错，返回匹配列表（可能为空）。
    await assert.doesNotReject(async () => {
      await searchInSources.handler(
        {
          page: targetPage,
          params: {
            query: 'x',
            caseSensitive: false,
            isRegex: false,
            maxResults: 30,
            maxLineLength: 150,
            excludeMinified: true,
          },
        },
        response as unknown as Parameters<typeof searchInSources.handler>[1],
        {} as never,
      );
    });
    await assert.rejects(async () => {
      await setBreakpoint.handler(
        {
          page: targetPage,
          params: {url: 'a.js', lineNumber: 1, columnNumber: 0, isRegex: false},
        },
        response as unknown as Parameters<typeof setBreakpoint.handler>[1],
        {} as never,
      );
    });
    await assert.rejects(async () => {
      await removeBreakpoint.handler(
        {page: targetPage, params: {breakpointId: 'bp'}},
        response as unknown as Parameters<typeof removeBreakpoint.handler>[1],
        {} as never,
      );
    });
    await assert.rejects(async () => {
      await listBreakpoints.handler(
        {page: targetPage, params: {}} as EmptyRequestHarness,
        response as unknown as Parameters<typeof listBreakpoints.handler>[1],
        {} as never,
      );
    });
    await assert.rejects(async () => {
      await getPausedInfo.handler(
        {page: targetPage, params: {includeScopes: false}},
        response as unknown as Parameters<typeof getPausedInfo.handler>[1],
        {} as never,
      );
    });
    await assert.rejects(async () => {
      await resume.handler(
        {page: targetPage, params: {}} as EmptyRequestHarness,
        response as unknown as Parameters<typeof resume.handler>[1],
        {} as never,
      );
    });
    await assert.rejects(async () => {
      await pause.handler(
        {page: targetPage, params: {}} as EmptyRequestHarness,
        response as unknown as Parameters<typeof pause.handler>[1],
        {} as never,
      );
    });
    await assert.rejects(async () => {
      await debuggerStep.handler(
        {page: targetPage, params: {direction: 'over'}},
        response as unknown as Parameters<typeof debuggerStep.handler>[1],
        {} as never,
      );
    });
    await assert.rejects(async () => {
      await debuggerStep.handler(
        {page: targetPage, params: {direction: 'into'}},
        response as unknown as Parameters<typeof debuggerStep.handler>[1],
        {} as never,
      );
    });
    await assert.rejects(async () => {
      await debuggerStep.handler(
        {page: targetPage, params: {direction: 'out'}},
        response as unknown as Parameters<typeof debuggerStep.handler>[1],
        {} as never,
      );
    });
    await assert.rejects(async () => {
      await evaluateOnCallframe.handler(
        {page: targetPage, params: {expression: 'x', frameIndex: 0}},
        response as unknown as Parameters<
          typeof evaluateOnCallframe.handler
        >[1],
        {} as never,
      );
    });
    await assert.rejects(async () => {
      await setBreakpointOnText.handler(
        {page: targetPage, params: {text: 'token', occurrence: 1}},
        response as unknown as Parameters<
          typeof setBreakpointOnText.handler
        >[1],
        {} as never,
      );
    });
    await assert.rejects(async () => {
      await breakOnXhr.handler(
        {page: targetPage, params: {url: '/api'}},
        response as unknown as Parameters<typeof breakOnXhr.handler>[1],
        {} as never,
      );
    });
    await assert.rejects(async () => {
      await removeXhrBreakpoint.handler(
        {page: targetPage, params: {url: '/api'}},
        response as unknown as Parameters<
          typeof removeXhrBreakpoint.handler
        >[1],
        {} as never,
      );
    });
    await assert.rejects(async () => {
      await traceFunction.handler(
        {
          page: targetPage,
          params: {
            functionName: 'sign',
            pause: false,
            logArgs: true,
            logThis: false,
          },
        },
        response as unknown as Parameters<typeof traceFunction.handler>[1],
        {} as never,
      );
    });
  });

  it('covers runtime error and failure response branches', async () => {
    const response = makeResponse();
    const evaluateReverseScript = async (script: string) => {
      if (script.includes('__mcp_hooks__') && script.includes('return [];')) {
        throw new Error('list hook fail');
      }
      if (script.includes('hookId') && script.includes('Hook already exists')) {
        return {error: 'Hook already exists with id: h1'};
      }
      if (script.includes('Hook not found')) {
        return {error: 'Hook not found: missing'};
      }
      if (script.includes('Cannot evaluate')) {
        return {error: 'Cannot evaluate: x'};
      }
      if (script.includes('Monitor already exists')) {
        return {error: 'Monitor already exists: m1'};
      }
      if (script.includes('Monitor not found')) {
        return {error: 'Monitor not found: m1'};
      }
      if (script.includes('const type =')) {
        throw new Error('storage fail');
      }
      return {};
    };
    const targetPage: PageHarness = {
      ensureDebugger: async () => ({
        isEnabled: () => true,
        getPausedState: () => ({
          isPaused: true,
          callFrames: [
            {
              callFrameId: 'cf-1',
              location: {scriptId: '1', lineNumber: 0, columnNumber: 0},
            },
          ],
        }),
        evaluateOnCallFrame: async () => ({
          exceptionDetails: {
            text: 'boom',
            exception: {description: 'stack boom'},
          },
        }),
        getClient: () => null,
      }),
      rawPage: {
        evaluate: evaluateReverseScript,
      },
      getSelectedFrameOrNull: () => ({
        evaluate: evaluateReverseScript,
      }),
      getNetworkRequestById: () => {
        throw new Error('request missing');
      },
      getRequestInitiator: () => undefined,
    };

    await assert.rejects(async () => {
      await getRequestInitiator.handler(
        {page: targetPage, params: {requestId: 1}},
        response as unknown as Parameters<
          typeof getRequestInitiator.handler
        >[1],
        {} as never,
      );
    });
    await assert.rejects(async () => {
      await inspectObject.handler(
        {
          page: targetPage,
          params: {
            expression: 'window.__not_found__',
            depth: 2,
            showMethods: false,
            showPrototype: false,
          },
        },
        response as unknown as Parameters<typeof inspectObject.handler>[1],
        {} as never,
      );
    });
    await assert.rejects(async () => {
      await getStorage.handler(
        {page: targetPage, params: {type: 'all'}},
        response as unknown as Parameters<typeof getStorage.handler>[1],
        {} as never,
      );
    });
    await assert.rejects(async () => {
      await monitorEvents.handler(
        {page: targetPage, params: {selector: '#missing', monitorId: 'm1'}},
        response as unknown as Parameters<typeof monitorEvents.handler>[1],
        {} as never,
      );
    });
    await assert.rejects(async () => {
      await stopMonitor.handler(
        {page: targetPage, params: {monitorId: 'm1'}},
        response as unknown as Parameters<typeof stopMonitor.handler>[1],
        {} as never,
      );
    });
    await assert.rejects(async () => {
      await breakOnXhr.handler(
        {page: targetPage, params: {url: '/api'}},
        response as unknown as Parameters<typeof breakOnXhr.handler>[1],
        {} as never,
      );
    });
    await assert.rejects(async () => {
      await removeXhrBreakpoint.handler(
        {page: targetPage, params: {url: '/api'}},
        response as unknown as Parameters<
          typeof removeXhrBreakpoint.handler
        >[1],
        {} as never,
      );
    });
  });
});
