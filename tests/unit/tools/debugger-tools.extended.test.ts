/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import assert from 'node:assert';
import {describe, it} from 'node:test';

import {ToolError} from '../../../src/utils/errors.js';
import {
  listScripts,
  getScriptSource,
  searchInSources,
  setBreakpoint,
  removeBreakpoint,
  listBreakpoints,
  getRequestInitiator,
  getPausedInfo,
  resume,
  pause,
  debuggerStep,
  evaluateOnCallframe,
  setBreakpointOnText,
  inspectObject,
  getStorage,
  breakOnXhr,
  removeXhrBreakpoint,
  monitorEvents,
  stopMonitor,
  traceFunction,
} from '../../../src/tools/debugger.js';
import {listFrames, selectFrame} from '../../../src/tools/frames.js';
import type {ContextPage} from '../../../src/tools/ToolDefinition.js';
import {materializeResponseIntent} from '../../../src/worker/ToolResponse.js';

interface DebuggerResponseHarness {
  lines: string[];
  structuredContents: unknown[];
  emit(intent: Parameters<typeof materializeResponseIntent>[0]): void;
  appendResponseLine(value: string): void;
  setStructuredContent(content: unknown): void;
  setIncludePages(value: boolean): void;
  setIncludeNetworkRequests(value: boolean): void;
  setIncludeConsoleData(value: boolean): void;
  attachImage(value: unknown): void;
  attachNetworkRequest(id: number): void;
  attachConsoleMessage(id: number): void;
  setIncludeWebSocketConnections(value: boolean): void;
  attachWebSocket(id: number): void;
}

interface ScriptHarness {
  scriptId: string;
  url?: string;
  sourceMapURL?: string;
}

interface BreakpointHarness {
  breakpointId: string;
  url?: string;
  lineNumber?: number;
  columnNumber?: number;
  condition?: string;
  locations: unknown[];
}

interface DebuggerContextHarness {
  isEnabled(): boolean;
  getScripts(): ScriptHarness[];
  getScriptsByUrlPattern(pattern: string): ScriptHarness[];
  getScriptSource(scriptId: string): Promise<string>;
  getScriptSourcePath(scriptId: string): Promise<string | null>;
  getScriptById(scriptId: string): ScriptHarness | undefined;
  searchInScripts(
    query: string,
    options?: unknown,
  ): Promise<{
    matches: Array<{
      scriptId: string;
      url?: string;
      lineNumber: number;
      lineContent: string;
    }>;
  }>;
  setBreakpoint(
    params: unknown,
    lineNumber?: number,
    columnNumber?: number,
    condition?: string,
  ): Promise<BreakpointHarness | {breakpointId: string; locations?: unknown[]}>;
  setBreakpointByUrl?(
    params: unknown,
    lineNumber?: number,
    columnNumber?: number,
    condition?: string,
  ): Promise<
    | BreakpointHarness
    | {breakpointId: string; location?: unknown; locations?: unknown[]}
  >;
  setBreakpointByUrlRegex(
    params: unknown,
    lineNumber?: number,
    columnNumber?: number,
    condition?: string,
  ): Promise<BreakpointHarness | {breakpointId: string; locations?: unknown[]}>;
  removeBreakpoint(breakpointId: string): Promise<void>;
  setXhrBreakpoint?(url: string): Promise<void>;
  removeXhrBreakpoint?(url: string): Promise<void>;
  setBreakpointByText?(params: unknown): Promise<unknown>;
  installFunctionTrace?(params: unknown): Promise<unknown>;
  getBreakpoints(): Array<{
    breakpointId: string;
    url?: string;
    lineNumber?: number;
    columnNumber?: number;
    condition?: string;
    locations?: unknown[];
  }>;
  getPausedState(): {
    isPaused?: boolean;
    reason?: string;
    hitBreakpoints?: string[];
    timestamp?: number;
    callFrames: Array<{
      functionName?: string;
      url?: string;
      callFrameId: string;
      location: {scriptId: string; lineNumber: number; columnNumber: number};
      scopeChain?: Array<{
        type: string;
        name?: string;
        object?: {objectId?: string};
      }>;
    }>;
  } | null;
  isPaused(): boolean;
  resume(): Promise<void>;
  pause(): Promise<void>;
  waitForPaused(timeout?: number): Promise<{
    callFrames: unknown[];
    reason: string;
    timestamp: number;
  }>;
  stepOver(): Promise<void>;
  stepInto(): Promise<void>;
  stepOut(): Promise<void>;
  evaluateOnCallFrame(
    callFrameId: string,
    expression: string,
  ): Promise<{result?: {value?: unknown}; exceptionDetails?: unknown}>;
  getScopeVariables(
    objectId: string,
    maxDepth?: number,
  ): Promise<Array<{name: string; value: unknown}>>;
  getClient(): {
    send(method: string, params?: unknown): Promise<unknown>;
  } | null;
  getLastAutoRecoveryEvent?(): {
    breakpointId: string;
    hitCount: number;
    timestamp: number;
  } | null;
}

interface PageHarness {
  rawPage: {
    url?(): string;
    context?(): unknown;
    evaluate(...args: unknown[]): Promise<unknown>;
    frames?(): unknown[];
    mainFrame?(): unknown;
  };
  getSelectedFrameOrNull?(): {evaluate(...args: unknown[]): Promise<unknown>};
  selectFrame?(frame: unknown): void;
  resetSelectedFrame?(): void;
  getNetworkRequestById(): {url(): string};
  getRequestInitiator(): unknown;
  debuggerContext: DebuggerContextHarness;
  ensureDebugger(): DebuggerContextHarness;
}

function makeResponse(): DebuggerResponseHarness {
  const lines: string[] = [];
  const structuredContents: unknown[] = [];
  return {
    lines,
    structuredContents,
    appendResponseLine: (v: string) => lines.push(v),
    emit: (intent: Parameters<typeof materializeResponseIntent>[0]) => {
      const c = materializeResponseIntent(intent);
      structuredContents.push(c);
      if (typeof c.message === 'string') lines.push(c.message);
    },
    setStructuredContent: (c: unknown) => {
      structuredContents.push(c);
      if (
        c &&
        typeof c === 'object' &&
        'message' in c &&
        typeof (c as {message?: unknown}).message === 'string'
      ) {
        lines.push((c as {message: string}).message);
      }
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

function makeTargetPage(
  overrides: Partial<PageHarness> = {},
): PageHarness & ContextPage {
  const page = {
    evaluate: async () => ({}),
    context: () => ({cookies: async () => []}),
    url: () => 'https://example.com',
  };

  const debuggerContext = {
    isEnabled: () => true,
    getScripts: () => [],
    getScriptsByUrlPattern: () => [],
    getScriptSource: async () => '',
    getScriptSourcePath: async () => '/tmp/browsercli-scripts/test.js',
    getScriptById: () => ({
      scriptId: '1',
      url: 'https://a.js',
      sourceMapURL: 'https://a.js.map',
    }),
    searchInScripts: async () => ({matches: []}),
    setBreakpoint: async () => ({
      breakpointId: 'bp1',
      locations: [{lineNumber: 1}],
    }),
    setBreakpointByUrl: async () => ({
      breakpointId: 'bp1',
      location: {url: 'https://a.js', lineNumber: 1, columnNumber: 0},
      locations: [{lineNumber: 1}],
    }),
    setBreakpointByUrlRegex: async () => ({breakpointId: 'bp2', locations: []}),
    removeBreakpoint: async () => undefined,
    setXhrBreakpoint: async () => undefined,
    removeXhrBreakpoint: async () => undefined,
    setBreakpointByText: async (params: {
      text: string;
      condition?: string;
    }) => ({
      breakpointId: 'bp-text',
      url: 'https://a.js',
      lineNumber: 1,
      columnNumber: 9,
      condition: params.condition ?? null,
      contextPreview: params.text,
      hint: '',
    }),
    installFunctionTrace: async (params: {
      target: string;
      hookId?: string;
    }) => ({
      traceId: params.hookId ?? params.target,
      target: params.target,
      breakpointId: 'trace-bp',
      url: 'https://a.js',
      lineNumber: 1,
      columnNumber: 18,
      mode: 'Log only (no pause)',
      hint: '',
      stopCommand: 'remove_breakpoint(breakpointId: "trace-bp")',
    }),
    getBreakpoints: () => [],
    getPausedState: () => ({isPaused: false, callFrames: []}),
    isPaused: () => false,
    resume: async () => undefined,
    pause: async () => undefined,
    waitForPaused: async () => ({
      callFrames: [],
      reason: 'debugCommand',
      timestamp: Date.now(),
    }),
    stepOver: async () => undefined,
    stepInto: async () => undefined,
    stepOut: async () => undefined,
    evaluateOnCallFrame: async () => ({result: {value: 1}}),
    getScopeVariables: async () => [],
    getClient: () => ({send: async () => undefined}),
  };

  const effectiveDebuggerContext = overrides.debuggerContext ?? debuggerContext;

  return {
    rawPage: page,
    getSelectedFrameOrNull: () => page,
    selectFrame: () => undefined,
    resetSelectedFrame: () => undefined,
    getNetworkRequestById: () => ({url: () => 'https://api.example.com'}),
    getRequestInitiator: () => undefined,
    debuggerContext: effectiveDebuggerContext,
    ensureDebugger: () => effectiveDebuggerContext,
    ...overrides,
  } as PageHarness & ContextPage;
}

describe('debugger tools extended', () => {
  it('pause waits until the debugger reports a paused state', async () => {
    const response = makeResponse();
    const calls: string[] = [];
    const targetPage = makeTargetPage();
    targetPage.debuggerContext.pause = async () => {
      calls.push('pause');
    };
    targetPage.debuggerContext.waitForPaused = async () => {
      calls.push('waitForPaused');
      return {
        callFrames: [],
        reason: 'debugCommand',
        timestamp: Date.now(),
      };
    };

    await pause.handler(
      {page: targetPage, params: {}},
      response as unknown as Parameters<typeof pause.handler>[1],
      {} as never,
    );

    assert.deepStrictEqual(calls, ['pause', 'waitForPaused']);
    assert.deepStrictEqual(response.structuredContents.at(-1), {
      success: true,
      message: '执行已暂停',
      tooltype: 'pause',
      data: {action: 'pause', reason: 'debugCommand'},
    });
  });

  it('pause reports a pending request when the page stays idle', async () => {
    const response = makeResponse();
    const targetPage = makeTargetPage();
    targetPage.debuggerContext.waitForPaused = async () => {
      throw new Error('Timeout waiting for paused event');
    };
    targetPage.debuggerContext.getPausedState = () => null;

    await pause.handler(
      {page: targetPage, params: {}},
      response as unknown as Parameters<typeof pause.handler>[1],
      {} as never,
    );

    const last = response.structuredContents.at(-1) as {
      success: boolean;
      message: string;
      tooltype: string;
      data: {action: string; pending?: boolean};
    };
    assert.equal(last.success, true);
    assert.match(last.message, /空闲/);
    assert.match(last.message, /resume/);
    assert.deepStrictEqual(last.data, {action: 'pause', pending: true});
  });

  it('pause succeeds via paused state that lands right after timeout', async () => {
    const response = makeResponse();
    const targetPage = makeTargetPage();
    targetPage.debuggerContext.waitForPaused = async () => {
      throw new Error('Timeout waiting for paused event');
    };
    targetPage.debuggerContext.getPausedState = () => ({
      callFrames: [],
      reason: 'other',
      timestamp: Date.now(),
    });

    await pause.handler(
      {page: targetPage, params: {}},
      response as unknown as Parameters<typeof pause.handler>[1],
      {} as never,
    );

    assert.deepStrictEqual(response.structuredContents.at(-1), {
      success: true,
      message: '执行已暂停',
      tooltype: 'pause',
      data: {action: 'pause', reason: 'other'},
    });
  });

  it('covers script listing and source operations', async () => {
    const response = makeResponse();
    const targetPage = makeTargetPage();
    targetPage.debuggerContext.getScripts = () => [
      {scriptId: '1', url: 'https://a.js'},
      {scriptId: '2', url: 'https://b.js'},
    ];
    targetPage.debuggerContext.getScriptsByUrlPattern = () => [
      {scriptId: '2', url: 'https://b.js'},
    ];
    targetPage.debuggerContext.getScriptSourcePath = async () =>
      '/tmp/browsercli-scripts/test.js';

    await listScripts.handler(
      {page: targetPage, params: {}},
      response as unknown as Parameters<typeof listScripts.handler>[1],
      {} as never,
    );
    await listScripts.handler(
      {page: targetPage, params: {filter: 'b'}},
      response as unknown as Parameters<typeof listScripts.handler>[1],
      {} as never,
    );
    await getScriptSource.handler(
      {page: targetPage, params: {scriptId: '2'}},
      response as unknown as Parameters<typeof getScriptSource.handler>[1],
      {getPageId: () => 'page-1'} as never,
    );

    assert.ok(
      response.lines.some(
        x => x.includes('Found') || x.includes('找到') || x.includes('个脚本'),
      ),
    );
    assert.ok(
      response.structuredContents.some(
        sc => (sc as {data?: {sourcePath?: string}}).data?.sourcePath,
      ),
    );
  });

  it('covers find/search/source negative and formatting paths', async () => {
    const response = makeResponse();
    const targetPage = makeTargetPage();
    targetPage.debuggerContext.getScriptSource = async () => 'abc\ndef\nabc';
    targetPage.debuggerContext.searchInScripts = async () => ({
      matches: [
        {
          scriptId: '1',
          url: 'https://a.js',
          lineNumber: 1,
          lineContent: 'const token = "abc";',
        },
        {
          scriptId: '2',
          url: 'https://m.js',
          lineNumber: 10,
          lineContent: 'x'.repeat(12000),
        },
      ],
    });

    await searchInSources.handler(
      {
        page: targetPage,
        params: {
          scriptId: '1',
          query: 'abc',
          contextChars: 3,
          occurrence: 2,
          caseSensitive: true,
        },
      },
      response as unknown as Parameters<typeof searchInSources.handler>[1],
      {} as never,
    );
    await assert.rejects(
      () =>
        searchInSources.handler(
          {
            page: targetPage,
            params: {
              scriptId: '1',
              query: 'zzz',
              contextChars: 3,
              occurrence: 1,
              caseSensitive: true,
            },
          },
          response as unknown as Parameters<typeof searchInSources.handler>[1],
          {} as never,
        ),
      (err: unknown) => err instanceof ToolError && err.code === 'NOT_FOUND',
    );
    await searchInSources.handler(
      {
        page: targetPage,
        params: {
          query: 'token',
          caseSensitive: false,
          isRegex: false,
          maxResults: 1,
          excludeMinified: true,
          urlFilter: 'a.js',
        },
      },
      response as unknown as Parameters<typeof searchInSources.handler>[1],
      {} as never,
    );

    assert.ok(
      response.structuredContents.some(
        x =>
          (x as {message?: string}).message?.includes('Found "abc"') ||
          (x as {message?: string}).message?.includes('找到 1 个匹配 "abc"') ||
          (x as {message?: string}).message?.includes('找到'),
      ),
    );
    assert.ok(
      response.structuredContents.some(x => {
        const hint = (x as {data?: {hint?: string}}).data?.hint;
        return hint?.includes('get_script_source');
      }),
    );
  });

  it('covers breakpoint management and initiator rendering', async () => {
    const response = makeResponse();
    const targetPage = makeTargetPage();
    targetPage.debuggerContext.getBreakpoints = () => [
      {
        breakpointId: 'bp-1',
        url: 'https://a.js',
        lineNumber: 2,
        columnNumber: 0,
        condition: 'x>1',
        locations: [{x: 1}],
      },
    ];
    targetPage.getRequestInitiator = () => ({
      type: 'script' as const,
      url: 'https://a.js',
      lineNumber: 4,
      columnNumber: 2,
      stack: {
        callFrames: [
          {
            functionName: 'fn',
            scriptId: '1',
            url: 'https://a.js',
            lineNumber: 1,
            columnNumber: 1,
          },
        ],
        parent: {
          callFrames: [
            {
              functionName: 'parent',
              scriptId: '1',
              url: 'https://p.js',
              lineNumber: 1,
              columnNumber: 1,
            },
          ],
        },
      },
    });

    await setBreakpoint.handler(
      {
        page: targetPage,
        params: {url: 'a.js', lineNumber: 3, columnNumber: 0, isRegex: false},
      },
      response as unknown as Parameters<typeof setBreakpoint.handler>[1],
      {} as never,
    );
    await setBreakpoint.handler(
      {
        page: targetPage,
        params: {url: '.*a.js', lineNumber: 3, columnNumber: 0, isRegex: true},
      },
      response as unknown as Parameters<typeof setBreakpoint.handler>[1],
      {} as never,
    );
    await listBreakpoints.handler(
      {page: targetPage, params: {}},
      response as unknown as Parameters<typeof listBreakpoints.handler>[1],
      {} as never,
    );
    await removeBreakpoint.handler(
      {page: targetPage, params: {breakpointId: 'bp-1'}},
      response as unknown as Parameters<typeof removeBreakpoint.handler>[1],
      {} as never,
    );
    await getRequestInitiator.handler(
      {page: targetPage, params: {requestId: 1}},
      response as unknown as Parameters<typeof getRequestInitiator.handler>[1],
      {} as never,
    );

    assert.ok(
      response.lines.some(
        x =>
          x.includes('Breakpoint set successfully') || x.includes('断点已设置'),
      ),
    );
    assert.ok(
      response.lines.some(
        x => x.includes('Active breakpoints') || x.includes('活跃断点'),
      ),
    );
    assert.ok(
      response.lines.some(x => x.includes('Initiator') || x.includes('发起者')),
    );
  });

  it('covers paused state commands and evaluation branches', async () => {
    const response = makeResponse();
    const targetPage = makeTargetPage();
    targetPage.debuggerContext.getPausedState = () => ({
      isPaused: true,
      reason: 'breakpoint',
      hitBreakpoints: ['bp1'],
      callFrames: [
        {
          functionName: 'fn',
          url: 'https://a.js',
          callFrameId: 'cf-1',
          location: {scriptId: '1', lineNumber: 1, columnNumber: 1},
          scopeChain: [
            {type: 'local', name: 'local', object: {objectId: 'obj-1'}},
          ],
        },
      ],
    });
    targetPage.debuggerContext.isPaused = () => true;
    targetPage.debuggerContext.getScopeVariables = async () => [
      {name: 'x', value: 1},
    ];
    targetPage.debuggerContext.evaluateOnCallFrame = async () => ({
      result: {value: {ok: true}},
    });
    targetPage.debuggerContext.getLastAutoRecoveryEvent = () => ({
      breakpointId: 'bp1',
      hitCount: 3,
      timestamp: Date.now(),
    });

    await getPausedInfo.handler(
      {page: targetPage, params: {includeScopes: true}},
      response as unknown as Parameters<typeof getPausedInfo.handler>[1],
      {} as never,
    );
    await evaluateOnCallframe.handler(
      {page: targetPage, params: {expression: 'x', frameIndex: 0}},
      response as unknown as Parameters<typeof evaluateOnCallframe.handler>[1],
      {} as never,
    );
    await resume.handler(
      {page: targetPage, params: {}},
      response as unknown as Parameters<typeof resume.handler>[1],
      {} as never,
    );
    await debuggerStep.handler(
      {page: targetPage, params: {direction: 'over'}},
      response as unknown as Parameters<typeof debuggerStep.handler>[1],
      {} as never,
    );
    await debuggerStep.handler(
      {page: targetPage, params: {direction: 'into'}},
      response as unknown as Parameters<typeof debuggerStep.handler>[1],
      {} as never,
    );
    await debuggerStep.handler(
      {page: targetPage, params: {direction: 'out'}},
      response as unknown as Parameters<typeof debuggerStep.handler>[1],
      {} as never,
    );

    targetPage.debuggerContext.isPaused = () => false;
    await pause.handler(
      {page: targetPage, params: {}},
      response as unknown as Parameters<typeof pause.handler>[1],
      {} as never,
    );

    assert.ok(
      response.lines.some(
        x => x.includes('Execution Paused') || x.includes('已暂停'),
      ),
    );
    assert.ok(
      response.lines.some(x => x.includes('执行成功') || x.includes('Result')),
    );
    assert.ok(
      response.lines.some(
        x => x.includes('单步 over') || x.includes('stepOver'),
      ),
    );
    assert.ok(
      response.lines.some(x => x.includes('已恢复') || x.includes('resumed')),
    );
  });

  it('covers set breakpoint on text and tracing workflows', async () => {
    const response = makeResponse();
    const targetPage = makeTargetPage();
    targetPage.debuggerContext.searchInScripts = async (q: string) => {
      if (q.includes('function targetFn')) {
        return {
          matches: [
            {
              scriptId: '1',
              url: 'https://a.js',
              lineNumber: 0,
              lineContent: 'function targetFn(a){return a;}',
            },
          ],
        };
      }
      if (q === 'targetFn') {
        return {
          matches: [
            {
              scriptId: '1',
              url: 'https://a.js',
              lineNumber: 0,
              lineContent: 'function targetFn(a){return a;}',
            },
          ],
        };
      }
      return {matches: []};
    };
    targetPage.debuggerContext.getScriptSource = async () =>
      'function targetFn(a){return a;}';
    targetPage.debuggerContext.setBreakpoint = async () => ({
      breakpointId: 'trace-bp',
      locations: [{}],
    });

    await setBreakpointOnText.handler(
      {
        page: targetPage,
        params: {text: 'targetFn', occurrence: 1, condition: 'a>0'},
      },
      response as unknown as Parameters<typeof setBreakpointOnText.handler>[1],
      {} as never,
    );
    await traceFunction.handler(
      {
        page: targetPage,
        params: {
          target: 'targetFn',
          logArgs: true,
        },
      },
      response as unknown as Parameters<typeof traceFunction.handler>[1],
      {} as never,
    );

    assert.ok(
      response.lines.some(
        x =>
          x.includes('Breakpoint set successfully') ||
          x.includes('断点设置成功'),
      ),
    );
    assert.ok(
      response.lines.some(
        x =>
          x.includes('Function trace installed') ||
          x.includes('函数追踪已安装'),
      ),
    );
  });

  it('covers page-eval tools: inspect/storage/monitor', async () => {
    const response = makeResponse();
    let evalCount = 0;
    let pageEvalCount = 0;
    let frameEvalCount = 0;
    const frame = {
      evaluate: async () => {
        frameEvalCount += 1;
        switch (frameEvalCount) {
          case 1:
            return {type: 'object', constructor: 'Object', value: {a: 1}};
          case 2:
            return {localStorage: {token: 'x'}};
          case 3:
            return {monitorId: 'm1', eventCount: 2};
          case 4:
            return {};
          default:
            return {};
        }
      },
    };
    const targetPage = makeTargetPage({
      rawPage: {
        url: () => 'https://example.com',
        context: () => ({cookies: async () => []}),
        frames: () => [frame],
        mainFrame: () => frame,
        evaluate: async () => {
          pageEvalCount += 1;
          evalCount += 1;
          switch (evalCount) {
            case 1:
              return {type: 'object', constructor: 'Object', value: {a: 1}};
            case 2:
              return {localStorage: {token: 'x'}};
            case 3:
              return {monitorId: 'm1', eventCount: 2};
            case 4:
              return {};
            default:
              return {};
          }
        },
      },
      getSelectedFrameOrNull: () => frame,
    });

    await inspectObject.handler(
      {
        page: targetPage,
        params: {
          expression: 'window',
          depth: 1,
          showMethods: true,
          showPrototype: true,
        },
      },
      response as unknown as Parameters<typeof inspectObject.handler>[1],
      {} as never,
    );
    await getStorage.handler(
      {page: targetPage, params: {type: 'all', filter: 'tok'}},
      response as unknown as Parameters<typeof getStorage.handler>[1],
      {} as never,
    );
    await monitorEvents.handler(
      {
        page: targetPage,
        params: {
          selector: 'window',
          events: ['click', 'keydown'],
          monitorId: 'm1',
        },
      },
      response as unknown as Parameters<typeof monitorEvents.handler>[1],
      {} as never,
    );
    await stopMonitor.handler(
      {page: targetPage, params: {monitorId: 'm1'}},
      response as unknown as Parameters<typeof stopMonitor.handler>[1],
      {} as never,
    );

    assert.ok(
      response.lines.some(
        x => x.includes('Storage data') || x.includes('存储数据'),
      ),
    );
    assert.ok(
      response.lines.some(
        x =>
          x.includes('Event monitor started') || x.includes('事件监控已启动'),
      ),
    );
    assert.ok(
      response.lines.some(
        x => x.includes('Monitor "m1" stopped') || x.includes('已停止'),
      ),
    );
    // page.evaluate 只用于 document.cookie 降级补充（CDP cookies 为空时触发 1 次）
    assert.strictEqual(pageEvalCount, 1);
    // inspectObject / getStorage / monitorEvents / stopMonitor 各走一次 frame.evaluate
    assert.strictEqual(frameEvalCount, 4);
  });

  it('lists frames and switches execution context', async () => {
    const response = makeResponse();
    const selectedCalls: unknown[] = [];
    let resetCount = 0;
    const mainFrame = {
      url: () => 'https://root.example.com',
      name: () => '',
      parentFrame: () => null,
      evaluate: async () => undefined,
    };
    const childFrame = {
      url: () => 'https://child.example.com',
      name: () => 'auth-frame',
      parentFrame: () => mainFrame,
      evaluate: async () => undefined,
    };
    const page = {
      evaluate: async () => undefined,
      frames: () => [mainFrame, childFrame],
      mainFrame: () => mainFrame,
    };
    const targetPage = makeTargetPage({
      rawPage: page,
      getSelectedFrameOrNull: () => childFrame,
      selectFrame: frame => {
        selectedCalls.push(frame);
      },
      resetSelectedFrame: () => {
        resetCount += 1;
      },
    });

    await listFrames.handler(
      {page: targetPage, params: {}},
      response as unknown as Parameters<typeof listFrames.handler>[1],
      {} as never,
    );
    await selectFrame.handler(
      {page: targetPage, params: {frameIdx: 1}},
      response as unknown as Parameters<typeof selectFrame.handler>[1],
      {} as never,
    );
    await selectFrame.handler(
      {page: targetPage, params: {frameIdx: 0}},
      response as unknown as Parameters<typeof selectFrame.handler>[1],
      {} as never,
    );

    assert.ok(response.lines.some(line => line.includes('Frames (2 total)')));
    const listData = (
      response.structuredContents[0] as {
        data: {
          frameInfos: Array<{url: string; name?: string; selected: boolean}>;
        };
      }
    ).data;
    assert.equal(listData.frameInfos[0].url, 'https://root.example.com');
    assert.equal(listData.frameInfos[1].name, 'auth-frame');
    assert.equal(listData.frameInfos[1].selected, true);
    assert.ok(
      response.lines.some(line =>
        line.includes(
          'Switched to frame 1: https://child.example.com (name: "auth-frame")',
        ),
      ),
    );
    assert.ok(
      response.lines.some(line => line.includes('Switched to main frame.')),
    );
    assert.deepStrictEqual(selectedCalls, [childFrame, null]);
  });

  it('covers XHR breakpoint helpers', async () => {
    const response = makeResponse();
    const targetPage = makeTargetPage();
    await breakOnXhr.handler(
      {page: targetPage, params: {url: '/api'}},
      response as unknown as Parameters<typeof breakOnXhr.handler>[1],
      {} as never,
    );
    await removeXhrBreakpoint.handler(
      {page: targetPage, params: {url: '/api'}},
      response as unknown as Parameters<typeof removeXhrBreakpoint.handler>[1],
      {} as never,
    );
    assert.ok(
      response.lines.some(
        x => x.includes('XHR') && (x.includes('已设置') || x.includes('set')),
      ),
    );
    assert.ok(
      response.lines.some(
        x =>
          x.includes('XHR') && (x.includes('已移除') || x.includes('removed')),
      ),
    );
  });

  it('search_in_sources 超长 URL 仅返回 scriptId/lineNumber/sourcePath', async () => {
    const response = makeResponse();
    const targetPage = makeTargetPage();
    const longUrl = `https://combo.example.com/c?files=${'x'.repeat(300_000)}`;
    targetPage.debuggerContext.searchInScripts = async () => ({
      matches: [
        {
          scriptId: '97',
          url: longUrl,
          lineNumber: 42,
          lineContent: 'const RsaPubAes = function(){};',
        },
      ],
    });

    await searchInSources.handler(
      {page: targetPage, params: {query: 'RsaPubAes'}},
      response as unknown as Parameters<typeof searchInSources.handler>[1],
      {} as never,
    );

    const last = response.structuredContents.at(-1) as {
      success: boolean;
      data: {
        matches: Array<{
          scriptId: string;
          lineNumber: number;
          sourcePath: string | null;
        }>;
      };
    };
    assert.ok(last.success, 'search 应成功');
    const match = last.data.matches[0];
    assert.ok(match, '应至少有一条匹配');
    assert.strictEqual(match.scriptId, '97');
    assert.strictEqual(match.lineNumber, 43); // lineNumber + 1
    // 新契约：返回 sourcePath 而非源码片段/URL，避免上下文臃肿
    assert.strictEqual(
      match.sourcePath,
      '/tmp/browsercli-scripts/test.js',
      '应返回 sourcePath',
    );
    // URL 相关字段已移除，不再出现在响应中
    assert.ok(!('url' in match), '不应再返回 url 字段');
    assert.ok(!('urlLength' in match), '不应再返回 urlLength 字段');
    assert.ok(!('urlTruncated' in match), '不应再返回 urlTruncated 字段');
    assert.ok(!('preview' in match), '不应再返回 preview 字段');
    assert.ok(
      !('lineContentLength' in match),
      '不应再返回 lineContentLength 字段',
    );
  });

  it('search_in_sources 体积超阈值时自动收窄 displayMatches', async () => {
    const response = makeResponse();
    const targetPage = makeTargetPage();
    // URL 已不在输出中，体积主要来自 sourcePath。让每条 sourcePath 约 10KB，
    // 60 条总计远超 200KB 安全阈值，触发按体积收窄。
    const bigPath = 'x'.repeat(10_000);
    targetPage.debuggerContext.getScriptSourcePath = async () => bigPath;
    const matches = Array.from({length: 60}, (_, i) => ({
      scriptId: String(i),
      url: `https://combo.example.com/c?files=${'z'.repeat(10_000)}`,
      lineNumber: i + 1,
      lineContent: `RsaPubAes_${i}()`,
    }));
    targetPage.debuggerContext.searchInScripts = async () => ({matches});

    await searchInSources.handler(
      // maxResults 设大以保证不被 maxResults 截断，只被体积收窄
      {page: targetPage, params: {query: 'RsaPubAes', maxResults: 60}},
      response as unknown as Parameters<typeof searchInSources.handler>[1],
      {} as never,
    );

    const last = response.structuredContents.at(-1) as {
      data: {
        matches: unknown[];
        totalMatches: number;
        displayedMatches: number;
        truncatedBySize: boolean;
        hint: string;
      };
    };
    assert.strictEqual(last.data.totalMatches, 60);
    assert.ok(
      last.data.displayedMatches < 60,
      `应被收窄，实际 ${last.data.displayedMatches}`,
    );
    assert.strictEqual(last.data.truncatedBySize, true);
    assert.ok(last.data.hint.includes('响应体积过大'), 'hint 应含体积收窄提示');
  });
});
