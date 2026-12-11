/**
 * @license
 * Copyright 2026 JSReverser-MCP
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert';
import {describe, it, mock} from 'node:test';

import {BrowserManager} from '../../../src/modules/browser/index.js';
import {STATIC_TOOL_HANDLERS} from '../../../src/tools/generated-tools-index.js';
import {ensureToolsMeta, getToolMeta} from '../../../src/tools/tools-meta.js';
import type {ToolMeta} from '../../../src/tools/tools-meta.js';
import {ErrorCodes, ToolError} from '../../../src/utils/errors.js';
import {connectBrowser} from '../../../src/worker/BrowserConnectionManager.js';
import {SessionContext} from '../../../src/worker/SessionContext.js';
import {ToolAdapter} from '../../../src/worker/ToolAdapter.js';
import {workerActivityCoordinator} from '../../../src/worker/WorkerActivityCoordinator.js';

import {
  defineToolFixture,
  frameFunctionFixture,
  throwingFixture,
} from './fixtures/toolAdapterFixtures.js';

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

const fixtureModulePath = './fixtures/toolAdapterFixtures.js';

const testStaticHandlers = {
  ...STATIC_TOOL_HANDLERS,
  [`${fixtureModulePath}:defineToolFixture`]: defineToolFixture,
  [`${fixtureModulePath}:frameFunctionFixture`]: frameFunctionFixture,
  [`${fixtureModulePath}:throwingFixture`]: throwingFixture,
};

function fixtureMeta(
  overrides: Partial<ToolMeta> & Pick<ToolMeta, 'name' | 'handlerName'>,
): ToolMeta {
  return {
    description: '',
    schema: {},
    argSpecs: {},
    modulePath: fixtureModulePath,
    callMode: 'defineTool',
    ...overrides,
  } as ToolMeta;
}

async function invokeTool(
  adapter: ToolAdapter,
  meta: ToolMeta,
  params: Record<string, unknown> = {},
): Promise<unknown> {
  return await adapter.executeTool(meta, params);
}

describe('ToolAdapter', () => {
  it('keeps browser lifecycle changes out while a tool is running', async () => {
    let releaseTool!: () => void;
    const toolGate = new Promise<void>(resolve => {
      releaseTool = resolve;
    });
    let toolStarted!: () => void;
    const started = new Promise<void>(resolve => {
      toolStarted = resolve;
    });
    const provider = new SessionContext();
    provider.setSelectedFrame({
      async evaluate() {
        toolStarted();
        await toolGate;
        return 'done';
      },
    } as never);
    const adapter = new ToolAdapter(provider, {
      staticHandlers: testStaticHandlers,
    });
    const meta = fixtureMeta({
      name: 'frame_function_fixture',
      handlerName: 'frameFunctionFixture',
    });
    const reset = mock.method(
      BrowserManager,
      'resetInstance',
      async () => undefined,
    );
    const getInstance = mock.method(BrowserManager, 'getInstance', () => ({
      ensureBrowser: async () => {
        throw new Error('browser lifecycle reached');
      },
      getContext: () => null,
    }));
    const running = invokeTool(adapter, meta);
    await started;

    try {
      await assert.rejects(
        connectBrowser(provider, {channel: 'stable'}),
        (error: unknown) => (error as {code?: string}).code === 'WORKER_BUSY',
      );
      assert.equal(reset.mock.callCount(), 0);
    } finally {
      releaseTool();
      await running;
      reset.mock.restore();
      getInstance.mock.restore();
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
    const provider = new SessionContext();
    provider.setSelectedFrame({
      async evaluate() {
        toolStarted();
        await toolGate;
        return 'late result';
      },
    } as never);
    const adapter = new ToolAdapter(provider, {
      staticHandlers: testStaticHandlers,
    });
    const meta = fixtureMeta({
      name: 'frame_function_fixture',
      handlerName: 'frameFunctionFixture',
    });
    const controller = new AbortController();
    const reason = new Error('job cancelled');
    const executeTool = adapter.executeTool.bind(adapter) as (
      meta: ToolMeta,
      params: Record<string, unknown>,
      sessionId?: string,
      signal?: AbortSignal,
    ) => Promise<unknown>;
    const running = executeTool(meta, {}, undefined, controller.signal);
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
      assert.equal(workerActivityCoordinator.getState().activeTools, 0);
    } finally {
      if (timer) clearTimeout(timer);
      releaseTool();
      await running.catch(() => undefined);
    }
  });

  it('executes defineTool handlers with accumulated response', async () => {
    const provider = new SessionContext();
    provider.setPages([
      {mainFrame: () => ({}), isClosed: () => false} as never,
    ]);
    const adapter = new ToolAdapter(provider, {
      staticHandlers: testStaticHandlers,
    });
    const meta = fixtureMeta({
      name: 'define_tool_fixture',
      handlerName: 'defineToolFixture',
    });

    const result = await invokeTool(adapter, meta, {value: 'ok'});

    assert.deepStrictEqual(result, {
      structuredContent: {
        selectedPageAvailable: true,
        received: {value: 'ok'},
        tooltype: 'define_tool_fixture',
      },
    });
  });

  it('rejects validation errors as ToolError VALIDATION', async () => {
    await ensureToolsMeta();
    const provider = new SessionContext();
    const adapter = new ToolAdapter(provider);
    const meta = getToolMeta('get_hook_data');
    assert.ok(meta, 'missing meta for get_hook_data');

    await assert.rejects(
      invokeTool(adapter, meta, {view: 'INVALID'}),
      (error: unknown) =>
        error instanceof ToolError && error.code === ErrorCodes.VALIDATION,
    );
  });

  it('rejects missing handlers as ToolError NOT_FOUND', async () => {
    const provider = new SessionContext();
    const adapter = new ToolAdapter(provider);
    const meta = fixtureMeta({
      name: 'missing_handler_fixture',
      handlerName: 'missingHandlerFixture',
    });

    await assert.rejects(
      invokeTool(adapter, meta),
      (error: unknown) =>
        error instanceof ToolError && error.code === ErrorCodes.NOT_FOUND,
    );
  });

  it('emits tool:error for thrown errors', async () => {
    const provider = new SessionContext();
    const events: Array<{
      name: string;
      code: string;
      message: string;
      traceId: string;
    }> = [];
    provider.eventBus.on('tool:error', payload => {
      events.push(payload);
    });
    const adapter = new ToolAdapter(provider, {
      staticHandlers: testStaticHandlers,
    });
    const meta = fixtureMeta({
      name: 'throwing_fixture',
      handlerName: 'throwingFixture',
    });

    await assert.rejects(
      invokeTool(adapter, meta),
      (error: unknown) =>
        error instanceof ToolError && error.code === ErrorCodes.RUNTIME,
    );

    assert.strictEqual(events.length, 1);
    assert.deepStrictEqual(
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
    const runtime = new SessionContext();
    runtime.setPages([{mainFrame: () => ({}), isClosed: () => false} as never]);
    const adapter = new ToolAdapter(runtime, {
      staticHandlers: testStaticHandlers,
    });
    const meta = fixtureMeta({
      name: 'define_tool_fixture',
      handlerName: 'defineToolFixture',
    });

    const result = (await adapter.executeTool(meta, {
      value: 'hello',
    })) as ResolvePayload;

    assert.strictEqual(
      (result.structuredContent as unknown as {selectedPageAvailable?: boolean})
        ?.selectedPageAvailable,
      true,
    );
    assert.strictEqual(
      result.structuredContent?.tooltype,
      'define_tool_fixture',
    );
    assert.strictEqual(
      (result.structuredContent as unknown as {received?: {value?: string}})
        ?.received?.value,
      'hello',
    );
  });

  it('passes params objects through hook management tools', async () => {
    const runtime = new SessionContext();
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
        // 模拟页面主 world 里确实删到了该 hook 的条目
        return true;
      },
    };
    const page = {
      mainFrame: () => frame,
      isClosed: () => false,
    };

    runtime.setPages([page as never]);
    runtime.setSelectedPage(page as never);

    const adapter = new ToolAdapter(runtime);
    const runTool = async (
      toolName: 'get_hook_data' | 'list_created_hooks' | 'remove_hook',
    ): Promise<ResolvePayload> => {
      const meta = getToolMeta(toolName);
      assert.ok(meta, `missing meta for ${toolName}`);

      return (await adapter.executeTool(meta!, {
        hookId: 'hook_from_params',
      })) as ResolvePayload;
    };

    const getResult = await runTool('get_hook_data');
    const listResult = await runTool('list_created_hooks');
    const removeResult = await runTool('remove_hook');

    assert.deepStrictEqual(getResult.structuredContent, {
      success: true,
      message: '已获取 Hook hook_from_params 的数据',
      tooltype: 'get_hook_data',
      data: {
        hook_from_params: [{event: 'call', target: 'window.fetch'}],
      },
    });

    assert.deepStrictEqual(listResult.structuredContent, {
      success: true,
      message: '同步完成，1 个 Hook，共 1 条记录',
      tooltype: 'list_created_hooks',
      syncedHookIds: ['hook_from_params'],
      totalRecords: 1,
      hooks: [
        {
          hookId: 'hook_from_params',
          total: 1,
          type: 'fetch',
        },
      ],
    });

    assert.deepStrictEqual(removeResult.structuredContent, {
      success: true,
      message: '浏览器端 Hook 数据已清理：hook_from_params',
      tooltype: 'remove_hook',
      hookId: 'hook_from_params',
    });

    const readerHookIds = evaluateCalls
      .filter(call => call.kind === 'reader')
      .map(call => call.hookId);
    // get_hook_data 与 list_created_hooks 各自会读一次浏览器 Hook 数据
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

  it('onInvoke bridges tool:called and tool:error into ToolInvokeEvent', async () => {
    const provider = new SessionContext();
    provider.setPages([
      {mainFrame: () => ({}), isClosed: () => false} as never,
    ]);
    const adapter = new ToolAdapter(provider, {
      staticHandlers: testStaticHandlers,
    });
    const events: Array<{
      traceId: string;
      toolName: string;
      phase: 'end';
      ts: number;
      durationMs?: number;
      success: boolean;
      error?: {code: string; message: string};
    }> = [];
    const unsubscribe = adapter.onInvoke(event => {
      events.push(event);
    });

    // success path
    const successMeta = fixtureMeta({
      name: 'define_tool_fixture',
      handlerName: 'defineToolFixture',
    });
    await invokeTool(adapter, successMeta, {value: 'ok'});

    // failure path
    const failureMeta = fixtureMeta({
      name: 'throwing_fixture',
      handlerName: 'throwingFixture',
    });
    await assert.rejects(
      invokeTool(adapter, failureMeta),
      (error: unknown) =>
        error instanceof ToolError && error.code === ErrorCodes.RUNTIME,
    );

    assert.strictEqual(events.length, 2);

    const success = events[0]!;
    assert.strictEqual(success.toolName, 'define_tool_fixture');
    assert.strictEqual(success.phase, 'end');
    assert.strictEqual(success.success, true);
    assert.match(success.traceId, /^tr_/);
    assert.strictEqual(typeof success.durationMs, 'number');
    assert.strictEqual(success.error, undefined);

    const failure = events[1]!;
    assert.strictEqual(failure.toolName, 'throwing_fixture');
    assert.strictEqual(failure.phase, 'end');
    assert.strictEqual(failure.success, false);
    assert.match(failure.traceId, /^tr_/);
    assert.deepStrictEqual(failure.error, {
      code: ErrorCodes.RUNTIME,
      message: 'fixture failure',
    });

    // unsubscribe stops further events
    unsubscribe();
    await invokeTool(adapter, successMeta, {value: 'after-unsub'});
    assert.strictEqual(events.length, 2);
  });
});
