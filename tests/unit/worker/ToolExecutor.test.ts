/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {describe, it, mock} from 'node:test';

import type {Page} from 'patchright';

import {BrowserManager} from '../../../src/modules/browser/index.js';
import {ToolCategory} from '../../../src/tools/categories.js';
import {STATIC_TOOL_HANDLERS} from '../../../src/tools/generated-tools-index.js';
import {
  definePageTool,
  defineStatelessTool,
  type AnyToolDefinition,
} from '../../../src/tools/ToolDefinition.js';
import {
  ensureToolsMeta,
  getToolMeta,
  type ToolMeta,
} from '../../../src/tools/tools-meta.js';
import {
  createToolError,
  ErrorCodes,
  ToolError,
} from '../../../src/utils/errors.js';
import {connectBrowser} from '../../../src/worker/BrowserConnectionManager.js';
import {SessionContext} from '../../../src/worker/SessionContext.js';
import {ToolExecutor} from '../../../src/worker/ToolExecutor.js';
import {ToolResultRecorder} from '../../../src/worker/ToolResponse.js';

import {
  defineToolFixture,
  frameFunctionFixture,
  throwingFixture,
} from './fixtures/toolAdapterFixtures.js';

const MODULE_PATH = './tool-executor-test-fixtures.js';
const ADAPTER_FIXTURE_MODULE_PATH = './fixtures/toolAdapterFixtures.js';

const testStaticHandlers = {
  ...STATIC_TOOL_HANDLERS,
  [`${ADAPTER_FIXTURE_MODULE_PATH}:defineToolFixture`]: defineToolFixture,
  [`${ADAPTER_FIXTURE_MODULE_PATH}:frameFunctionFixture`]: frameFunctionFixture,
  [`${ADAPTER_FIXTURE_MODULE_PATH}:throwingFixture`]: throwingFixture,
};

function fixtureMeta(
  overrides: Partial<ToolMeta> & Pick<ToolMeta, 'name' | 'handlerName'>,
): ToolMeta {
  return {
    description: '',
    schema: {},
    argSpecs: {},
    modulePath: ADAPTER_FIXTURE_MODULE_PATH,
    ...overrides,
  } as ToolMeta;
}

interface ResolvePayload {
  structuredContent?: {
    success: boolean;
    tooltype: string;
    message?: string;
    hookId?: string;
    syncedHookIds?: string[];
    data?: unknown;
    received?: unknown;
  };
}

function makeMeta(name: string, overrides: Partial<ToolMeta> = {}): ToolMeta {
  return {
    name,
    description: '',
    schema: {},
    argSpecs: {},
    modulePath: MODULE_PATH,
    handlerName: name,
    ...overrides,
  } as ToolMeta;
}

function createMockCdpPage() {
  const cdpListeners = new Map<string, Array<(params: unknown) => void>>();
  const cdpClient = {
    on: (event: string, listener: (params: unknown) => void) => {
      const list = cdpListeners.get(event) ?? [];
      list.push(listener);
      cdpListeners.set(event, list);
    },
    off: (event: string, listener: (params: unknown) => void) => {
      const list = cdpListeners.get(event) ?? [];
      cdpListeners.set(
        event,
        list.filter(fn => fn !== listener),
      );
    },
    send: async () => ({}),
    detach: async () => undefined,
  };

  const page = {
    url: () => 'https://executor.example/',
    isClosed: () => false,
    mainFrame: () => ({}),
    frames: () => [{}],
    context: () => ({
      newCDPSession: async () => cdpClient,
    }),
    on: () => undefined,
    off: () => undefined,
    once: () => undefined,
  } as unknown as Page;

  return {
    page,
    emitCdp: (event: string, params: unknown) => {
      for (const listener of cdpListeners.get(event) ?? []) {
        listener(params);
      }
    },
  };
}

describe('ToolExecutor prerequisites, recovery & result recording', () => {
  it('fails fast with PAGE_UNRESPONSIVE when page is marked UNRESPONSIVE', async () => {
    const session = new SessionContext();
    const {page} = createMockCdpPage();
    session.setPages([page]);
    session.setSelectedPage(page);
    const pageId = session.getPageId(page);
    session.healthTracker.markUnresponsive(pageId, 'deadlock');

    let handlerCalls = 0;
    const staticHandlers: Record<string, AnyToolDefinition> = {
      [`${MODULE_PATH}:normal_page_tool`]: definePageTool({
        name: 'normal_page_tool',
        description: '',
        annotations: {category: ToolCategory.PAGES, readOnlyHint: true},
        schema: {},
        handler: async (_req, resp) => {
          handlerCalls += 1;
          resp.setStructuredContent({ok: true});
        },
      }),
    };

    const executor = new ToolExecutor({session, staticHandlers});
    await assert.rejects(
      executor.execute(makeMeta('normal_page_tool'), {}),
      (err: unknown) =>
        err instanceof ToolError && err.code === ErrorCodes.PAGE_UNRESPONSIVE,
    );
    assert.equal(handlerCalls, 0);
  });

  it('allows requirements.recovery tools on UNRESPONSIVE pages and resets page health', async () => {
    const session = new SessionContext();
    const {page} = createMockCdpPage();
    session.setPages([page]);
    session.setSelectedPage(page);
    const pageId = session.getPageId(page);
    session.healthTracker.markUnresponsive(pageId, 'timed out');
    assert.equal(session.healthTracker.isPageHealthy(pageId), false);

    let handlerCalls = 0;
    const staticHandlers: Record<string, AnyToolDefinition> = {
      [`${MODULE_PATH}:recovery_tool`]: definePageTool({
        name: 'recovery_tool',
        description: '',
        annotations: {
          category: ToolCategory.PAGES,
          readOnlyHint: true,
          requirements: {recovery: true},
        },
        schema: {},
        handler: async (_req, resp) => {
          handlerCalls += 1;
          resp.setStructuredContent({recovered: true});
        },
      }),
    };

    const executor = new ToolExecutor({session, staticHandlers});
    const result = (await executor.execute(
      makeMeta('recovery_tool', {requirements: {recovery: true}}),
      {},
    )) as {
      structuredContent: {recovered: boolean};
    };

    assert.equal(handlerCalls, 1);
    assert.deepEqual(result.structuredContent, {recovered: true});
    assert.equal(session.healthTracker.isPageHealthy(pageId), true);
    assert.equal(
      session.healthTracker.getRecord(pageId)?.consecutiveTimeouts,
      0,
    );
  });

  it('records input, request, response, and error through ToolResultRecorder', async () => {
    const outputDir = mkdtempSync(path.join(os.tmpdir(), 'tool-executor-rec-'));
    try {
      const session = new SessionContext();
      const {page} = createMockCdpPage();
      session.setPages([page]);
      session.setSelectedPage(page);

      const recorder = new ToolResultRecorder(
        () => ({enabled: true, outputDir}),
        () => new Date('2026-05-21T00:00:00.000Z'),
      );

      const staticHandlers: Record<string, AnyToolDefinition> = {
        [`${MODULE_PATH}:echo_tool`]: definePageTool({
          name: 'echo_tool',
          description: '',
          annotations: {category: ToolCategory.DATA, readOnlyHint: true},
          schema: {},
          handler: async (req, resp) => {
            resp.setStructuredContent({echo: {...req.params}});
          },
        }),
        [`${MODULE_PATH}:failing_tool`]: definePageTool({
          name: 'failing_tool',
          description: '',
          annotations: {category: ToolCategory.DATA, readOnlyHint: true},
          schema: {},
          handler: async () => {
            throw createToolError(ErrorCodes.RUNTIME, 'boom failure');
          },
        }),
      };

      const executor = new ToolExecutor({
        session,
        staticHandlers,
        resultRecorder: recorder,
      });

      await executor.execute(makeMeta('echo_tool'), {probe: 'yes'});
      await assert.rejects(
        executor.execute(makeMeta('failing_tool'), {probe: 'bad'}),
        (err: unknown) => err instanceof ToolError,
      );

      const lines = readFileSync(
        path.join(outputDir, '2026-05-21.jsonl'),
        'utf-8',
      )
        .trim()
        .split('\n')
        .map(line => JSON.parse(line) as Record<string, unknown>);

      assert.equal(lines.length, 2);

      assert.equal(lines[0]!.toolName, 'echo_tool');
      assert.equal(lines[0]!.success, true);
      assert.deepEqual(lines[0]!.input, {probe: 'yes'});
      assert.deepEqual(lines[0]!.request, {probe: 'yes'});
      assert.deepEqual(lines[0]!.response, {
        structuredContent: {echo: {probe: 'yes'}},
      });

      assert.equal(lines[1]!.toolName, 'failing_tool');
      assert.equal(lines[1]!.success, false);
      assert.deepEqual(lines[1]!.input, {probe: 'bad'});
      assert.deepEqual(lines[1]!.request, {probe: 'bad'});
      assert.deepEqual(lines[1]!.error, {
        code: ErrorCodes.RUNTIME,
        message: 'boom failure',
      });
    } finally {
      rmSync(outputDir, {force: true, recursive: true});
    }
  });

  it('fails fast with DEBUGGER_PAUSED when requirements.debugger is running and page is paused', async () => {
    const session = new SessionContext();
    const {page, emitCdp} = createMockCdpPage();
    session.setPages([page]);
    session.setSelectedPage(page);

    const bp = session.getSelectedBrowserPage()!;
    await bp.ensureDebugger();
    emitCdp('Debugger.paused', {
      reason: 'other',
      callFrames: [
        {
          callFrameId: 'cf-1',
          functionName: 'pausedFn',
          location: {scriptId: 'sc-1', lineNumber: 1, columnNumber: 0},
          scopeChain: [],
          this: {type: 'object'},
        },
      ],
    });

    let handlerCalls = 0;
    const staticHandlers: Record<string, AnyToolDefinition> = {
      [`${MODULE_PATH}:running_only_tool`]: definePageTool({
        name: 'running_only_tool',
        description: '',
        annotations: {
          category: ToolCategory.DEBUGGING,
          readOnlyHint: true,
          requirements: {debugger: 'running'},
        },
        schema: {},
        handler: async (_req, resp) => {
          handlerCalls += 1;
          resp.setStructuredContent({ok: true});
        },
      }),
    };

    const executor = new ToolExecutor({session, staticHandlers});
    await assert.rejects(
      executor.execute(
        makeMeta('running_only_tool', {requirements: {debugger: 'running'}}),
        {},
      ),
      (err: unknown) =>
        err instanceof ToolError &&
        err.code === ErrorCodes.DEBUGGER_PAUSED &&
        err.recovery?.tool === 'resume',
    );
    assert.equal(handlerCalls, 0);
  });
});

describe('ToolExecutor execution, lifecycle guard & context guard', () => {
  it('keeps browser lifecycle changes out while a tool is running', async () => {
    let releaseTool!: () => void;
    const toolGate = new Promise<void>(resolve => {
      releaseTool = resolve;
    });
    let toolStarted!: () => void;
    const started = new Promise<void>(resolve => {
      toolStarted = resolve;
    });
    const session = new SessionContext();
    const fakePage = {
      isClosed: () => false,
      on: () => undefined,
      once: () => undefined,
      mainFrame: () => ({
      async evaluate() {
        toolStarted();
        await toolGate;
        return 'done';
      },
      }),
    } as never;
    session.setPages([fakePage]);
    session.setSelectedPage(fakePage);
    const executor = new ToolExecutor({
      session,
      staticHandlers: testStaticHandlers,
    });
    const meta = fixtureMeta({
      name: 'frame_function_fixture',
      handlerName: 'frameFunctionFixture',
    });
    const running = executor.execute(meta, {});
    await started;

    try {
      await assert.rejects(
        connectBrowser(session, {channel: 'stable'}),
        (error: unknown) => (error as {code?: string}).code === 'WORKER_BUSY',
      );
    } finally {
      releaseTool();
      await running;
    }
  });

  it('propagates aborts and releases the browser lifecycle guard', async () => {
    let releaseTool!: () => void;
    const toolGate = new Promise<void>(resolve => {
      releaseTool = resolve;
    });
    let toolStarted!: () => void;
    const started = new Promise<void>(resolve => {
      toolStarted = resolve;
    });
    const session = new SessionContext();
    const fakePage = {
      isClosed: () => false,
      on: () => undefined,
      once: () => undefined,
      mainFrame: () => ({
      async evaluate() {
        toolStarted();
        await toolGate;
        return 'late result';
      },
      }),
    } as never;
    session.setPages([fakePage]);
    session.setSelectedPage(fakePage);
    const executor = new ToolExecutor({
      session,
      staticHandlers: testStaticHandlers,
    });
    const meta = fixtureMeta({
      name: 'frame_function_fixture',
      handlerName: 'frameFunctionFixture',
    });
    const controller = new AbortController();
    const reason = new Error('job cancelled');
    const running = executor.execute(meta, {}, controller.signal);
    let timer: ReturnType<typeof setTimeout> | undefined;
    await started;

    try {
      controller.abort(reason);
      await assert.rejects(
        Promise.race([
          running,
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error('abort was not propagated')),
              50,
            );
          }),
        ]),
        error => error === reason,
      );
      assert.equal(session.activityCoordinator.getState().activeTools, 0);
    } finally {
      if (timer) clearTimeout(timer);
      releaseTool();
      await running.catch(() => undefined);
    }
  });

  it('executes defineTool handlers with accumulated response', async () => {
    const session = new SessionContext();
    session.setPages([{mainFrame: () => ({}), isClosed: () => false} as never]);
    const executor = new ToolExecutor({
      session,
      staticHandlers: testStaticHandlers,
    });
    const meta = fixtureMeta({
      name: 'define_tool_fixture',
      handlerName: 'defineToolFixture',
    });

    const result = await executor.execute(meta, {value: 'ok'});

    assert.deepEqual(result, {
      structuredContent: {
        selectedPageAvailable: true,
        received: {value: 'ok'},
        tooltype: 'define_tool_fixture',
      },
    });
  });

  it('rejects validation errors as ToolError VALIDATION', async () => {
    await ensureToolsMeta();
    const session = new SessionContext();
    const executor = new ToolExecutor({session});
    const meta = getToolMeta('get_hook_data');
    assert.ok(meta, 'missing meta for get_hook_data');

    await assert.rejects(
      executor.execute(meta, {view: 'INVALID'}),
      (error: unknown) =>
        error instanceof ToolError && error.code === ErrorCodes.VALIDATION,
    );
  });

  it('rejects missing handlers as ToolError NOT_FOUND', async () => {
    const session = new SessionContext();
    const executor = new ToolExecutor({session});
    const meta = fixtureMeta({
      name: 'missing_handler_fixture',
      handlerName: 'missingHandlerFixture',
    });

    await assert.rejects(
      executor.execute(meta, {}),
      (error: unknown) =>
        error instanceof ToolError && error.code === ErrorCodes.NOT_FOUND,
    );
  });

  it('resolves handlers before validating params (NOT_FOUND wins)', async () => {
    const session = new SessionContext();
    const executor = new ToolExecutor({session});
    const meta = fixtureMeta({
      name: 'missing_handler_before_validation',
      handlerName: 'missingHandlerBeforeValidation',
      argSpecs: {
        requiredArg: {
          type: 'string',
          required: true,
          description: 'required argument',
        },
      },
    });

    await assert.rejects(
      executor.execute(meta, {}),
      (error: unknown) =>
        error instanceof ToolError && error.code === ErrorCodes.NOT_FOUND,
    );
  });

  it('emits tool:error for thrown errors', async () => {
    const session = new SessionContext();
    const events: Array<{
      name: string;
      code: string;
      message: string;
      traceId: string;
    }> = [];
    session.eventBus.on('tool:error', payload => {
      events.push(payload);
    });
    const executor = new ToolExecutor({
      session,
      staticHandlers: testStaticHandlers,
    });
    const meta = fixtureMeta({
      name: 'throwing_fixture',
      handlerName: 'throwingFixture',
    });

    await assert.rejects(
      executor.execute(meta, {}),
      (error: unknown) =>
        error instanceof ToolError && error.code === ErrorCodes.RUNTIME,
    );

    assert.equal(events.length, 1);
    assert.deepEqual(
      {
        name: events[0]!.name,
        code: events[0]!.code,
        message: events[0]!.message,
      },
      {
        name: 'throwing_fixture',
        code: ErrorCodes.RUNTIME,
        message: 'fixture failure',
      },
    );
    assert.match(events[0]!.traceId, /^tr_/);
  });

  it('passes params objects through defineTool workflow tools', async () => {
    const session = new SessionContext();
    session.setPages([{mainFrame: () => ({}), isClosed: () => false} as never]);
    const executor = new ToolExecutor({
      session,
      staticHandlers: testStaticHandlers,
    });
    const meta = fixtureMeta({
      name: 'define_tool_fixture',
      handlerName: 'defineToolFixture',
    });

    const result = (await executor.execute(meta, {
      value: 'hello',
    })) as ResolvePayload;

    assert.equal(
      (result.structuredContent as unknown as {selectedPageAvailable?: boolean})
        ?.selectedPageAvailable,
      true,
    );
    assert.equal(result.structuredContent?.tooltype, 'define_tool_fixture');
    assert.equal(
      (result.structuredContent as unknown as {received?: {value?: string}})
        ?.received?.value,
      'hello',
    );
  });

  it('passes params objects through hook management tools', async () => {
    const session = new SessionContext();
    const evaluateCalls: Array<{
      kind: 'reader' | 'cleanup';
      hookId?: string;
      script?: string;
    }> = [];
    const frame = {
      evaluate: async (arg: unknown, hookId?: string) => {
        if (typeof arg === 'function') {
          evaluateCalls.push({kind: 'reader', hookId});
          return {
            [hookId || 'all']: [{event: 'call', target: 'window.fetch'}],
          };
        }

        evaluateCalls.push({kind: 'cleanup', script: String(arg)});
        return true;
      },
    };
    const page = {
      mainFrame: () => frame,
      isClosed: () => false,
    };

    session.setPages([page as never]);
    session.setSelectedPage(page as never);

    const executor = new ToolExecutor({session});
    const runTool = async (
      toolName: 'get_hook_data' | 'list_created_hooks' | 'remove_hook',
    ): Promise<ResolvePayload> => {
      const meta = getToolMeta(toolName);
      assert.ok(meta, `missing meta for ${toolName}`);

      return (await executor.execute(meta!, {
        hookId: 'hook_from_params',
      })) as ResolvePayload;
    };

    const getResult = await runTool('get_hook_data');
    const listResult = await runTool('list_created_hooks');
    const removeResult = await runTool('remove_hook');

    assert.deepEqual(getResult.structuredContent, {
      success: true,
      message: '已获取 Hook hook_from_params 的数据',
      tooltype: 'get_hook_data',
      data: {
        hook_from_params: [{event: 'call', target: 'window.fetch'}],
      },
    });

    assert.deepEqual(listResult.structuredContent, {
      success: true,
      message: '同步完成，1 个 Hook，共 1 条记录',
      tooltype: 'list_created_hooks',
      data: {
        syncedHookIds: ['hook_from_params'],
        totalHooks: 1,
        totalRecords: 1,
        hooks: [
          {
            hookId: 'hook_from_params',
            total: 1,
            type: 'fetch',
          },
        ],
      },
    });

    assert.deepEqual(removeResult.structuredContent, {
      success: true,
      message: '浏览器端 Hook 数据已清理：hook_from_params',
      tooltype: 'remove_hook',
      data: {
        hookId: 'hook_from_params',
        restored: false,
        browserCleaned: true,
      },
    });

    const readerHookIds = evaluateCalls
      .filter(call => call.kind === 'reader')
      .map(call => call.hookId);
    assert.ok(readerHookIds.length >= 1);
    assert.ok(
      readerHookIds.every(id => id === 'hook_from_params'),
      `reader 应以 params 的 hookId 过滤，实际: ${readerHookIds.join(',')}`,
    );

    const cleanupScripts = evaluateCalls
      .filter(call => call.kind === 'cleanup')
      .map(call => call.script ?? '');
    const removeCleanupScript = cleanupScripts.find(script =>
      script.includes('window.__hookStore'),
    );
    assert.ok(
      removeCleanupScript,
      `remove_hook 应执行清理 __hookStore 的脚本，实际: ${JSON.stringify(cleanupScripts)}`,
    );
    assert.ok(removeCleanupScript.includes('"hook_from_params"'));
  });

  it('injects _tabContext into structured object responses for context-sensitive tools by default', async () => {
    const session = new SessionContext();
    const {page} = createMockCdpPage();
    session.setPages([page]);
    session.setSelectedPage(page);
    const pageId = session.getPageId(page);

    const staticHandlers: Record<string, AnyToolDefinition> = {
      [`${MODULE_PATH}:page_navigate_fixture`]: definePageTool({
        name: 'page_navigate_fixture',
        description: '',
        annotations: {category: ToolCategory.NAVIGATION, readOnlyHint: true},
        schema: {},
        handler: async (_req, resp) => {
          resp.setStructuredContent({ok: true});
        },
      }),
    };

    const executor = new ToolExecutor({session, staticHandlers});
    const result = await executor.execute(
      makeMeta('page_navigate_fixture'),
      {},
    );

    assert.deepEqual(result, {
      structuredContent: {
        ok: true,
        _tabContext: {
          url: 'https://executor.example/',
          title: null,
          tabIndex: 0,
          pageId,
        },
      },
    });
  });

  it('adds repeatWarning after three consecutive identical calls', async () => {
    const session = new SessionContext();
    const staticHandlers: Record<string, AnyToolDefinition> = {
      [`${MODULE_PATH}:hookCookie`]: defineStatelessTool({
        name: 'hookCookie',
        description: '',
        annotations: {
          category: ToolCategory.REVERSE_ENGINEERING,
          readOnlyHint: true,
        },
        schema: {},
        handler: async (_req, resp) => {
          resp.setStructuredContent({ok: true});
        },
      }),
    };

    const executor = new ToolExecutor({session, staticHandlers});
    const meta = makeMeta('hookCookie');
    await executor.execute(meta, {});
    await executor.execute(meta, {});
    const result = (await executor.execute(meta, {})) as {
      structuredContent: Record<string, unknown>;
    };

    assert.equal(typeof result.structuredContent.repeatWarning, 'string');
  });

  it('does not warn for consecutive evaluate_script calls', async () => {
    const session = new SessionContext();
    const staticHandlers: Record<string, AnyToolDefinition> = {
      [`${MODULE_PATH}:evaluate_script`]: defineStatelessTool({
        name: 'evaluate_script',
        description: '',
        annotations: {
          category: ToolCategory.REVERSE_ENGINEERING,
          readOnlyHint: true,
        },
        schema: {},
        handler: async (_req, resp) => {
          resp.setStructuredContent({ok: true});
        },
      }),
    };

    const executor = new ToolExecutor({session, staticHandlers});
    const meta = makeMeta('evaluate_script');
    await executor.execute(meta, {});
    await executor.execute(meta, {});
    await executor.execute(meta, {});
    const result = (await executor.execute(meta, {})) as {
      structuredContent: Record<string, unknown>;
    };

    assert.equal(result.structuredContent.repeatWarning, undefined);
  });

  it('does not call getContextMeta or mutate non-context-sensitive tools without repeat loops', async () => {
    const session = new SessionContext();
    session.getContextMeta = () => {
      throw new Error('getContextMeta should not be called');
    };
    const staticHandlers: Record<string, AnyToolDefinition> = {
      [`${MODULE_PATH}:understandCode`]: defineStatelessTool({
        name: 'understandCode',
        description: '',
        annotations: {
          category: ToolCategory.REVERSE_ENGINEERING,
          readOnlyHint: true,
        },
        schema: {},
        handler: async (_req, resp) => {
          resp.setStructuredContent({ok: true});
        },
      }),
    };

    const executor = new ToolExecutor({session, staticHandlers});
    const result = await executor.execute(makeMeta('understandCode'), {});

    assert.deepEqual(result, {structuredContent: {ok: true}});
  });
});
