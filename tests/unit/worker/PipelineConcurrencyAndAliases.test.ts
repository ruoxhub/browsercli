/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import type {Page} from 'patchright';

import {ToolCategory} from '../../../src/tools/categories.js';
import {defineTool, type AnyToolDefinition} from '../../../src/tools/ToolDefinition.js';
import {
  ensureToolsMeta,
  getToolMeta,
  getToolMetaAsync,
  type ToolMeta,
} from '../../../src/tools/tools-meta.js';
import {ErrorCodes, ToolError} from '../../../src/utils/errors.js';
import {SessionContext} from '../../../src/worker/SessionContext.js';
import {ToolExecutor} from '../../../src/worker/ToolExecutor.js';

const MODULE_PATH = './pipeline-test-fixtures.js';

function makeMeta(
  name: string,
  handlerName = name,
  overrides: Partial<ToolMeta> = {},
): ToolMeta {
  return {
    name,
    description: '',
    schema: {},
    argSpecs: {},
    modulePath: MODULE_PATH,
    handlerName,
    callMode: 'defineTool',
    ...overrides,
  } as ToolMeta;
}

function createMockSession(withDialog = false): SessionContext {
  const session = new SessionContext();
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  const page = {
    isClosed: () => false,
    mainFrame: () => ({}),
    on: (event: string, fn: (...args: unknown[]) => void) => {
      const list = listeners.get(event) ?? [];
      list.push(fn);
      listeners.set(event, list);
    },
    off: () => undefined,
    once: () => undefined,
  } as unknown as Page;

  session.setPages([page]);
  session.setSelectedPage(page);

  if (withDialog) {
    for (const fn of listeners.get('dialog') ?? []) {
      fn({type: () => 'alert', message: () => 'hi'});
    }
  }

  return session;
}

describe('ToolExecutor concurrency, dialog blocking & tool aliases', () => {
  it('blocks tools marked blockedByDialog=true when an open dialog exists, unless blockedByDialog=false', async () => {
    const events: string[] = [];
    const session = createMockSession(true);

    const staticHandlers: Record<string, AnyToolDefinition> = {
      [`${MODULE_PATH}:click`]: defineTool({
        name: 'click',
        description: '',
        annotations: {category: ToolCategory.INPUT, readOnlyHint: false},
        blockedByDialog: true,
        concurrency: 'page',
        schema: {},
        handler: async (_req, resp) => {
          events.push('click');
          resp.setStructuredContent({ok: true});
        },
      }),
      [`${MODULE_PATH}:handle_dialog`]: defineTool({
        name: 'handle_dialog',
        description: '',
        annotations: {category: ToolCategory.INPUT, readOnlyHint: false},
        blockedByDialog: false,
        concurrency: 'page',
        schema: {},
        handler: async (_req, resp) => {
          events.push('handle_dialog');
          resp.setStructuredContent({ok: true});
        },
      }),
    };

    const executor = new ToolExecutor({session, staticHandlers});

    await assert.rejects(
      executor.execute(makeMeta('click'), {}),
      (err: unknown) =>
        err instanceof ToolError && err.code === ErrorCodes.PREREQUISITE,
    );

    await executor.execute(makeMeta('handle_dialog'), {});
    assert.deepEqual(events, ['handle_dialog']);
  });

  it('serializes page/exclusive concurrency while letting concurrency=none run immediately', async () => {
    const timeline: string[] = [];
    let releasePageTask!: () => void;
    const pageTaskGate = new Promise<void>(resolve => {
      releasePageTask = resolve;
    });

    const session = createMockSession(false);
    const staticHandlers: Record<string, AnyToolDefinition> = {
      [`${MODULE_PATH}:slow_page_tool`]: defineTool({
        name: 'slow_page_tool',
        description: '',
        annotations: {category: ToolCategory.DATA, readOnlyHint: true},
        blockedByDialog: false,
        concurrency: 'page',
        schema: {},
        handler: async (_req, resp) => {
          timeline.push('slow:start');
          await pageTaskGate;
          timeline.push('slow:end');
          resp.setStructuredContent({ok: true});
        },
      }),
      [`${MODULE_PATH}:exclusive_tool`]: defineTool({
        name: 'exclusive_tool',
        description: '',
        annotations: {category: ToolCategory.DATA, readOnlyHint: true},
        blockedByDialog: false,
        concurrency: 'exclusive',
        schema: {},
        handler: async (_req, resp) => {
          timeline.push('exclusive:run');
          resp.setStructuredContent({ok: true});
        },
      }),
      [`${MODULE_PATH}:none_tool`]: defineTool({
        name: 'none_tool',
        description: '',
        annotations: {category: ToolCategory.DATA, readOnlyHint: true},
        blockedByDialog: false,
        concurrency: 'none',
        schema: {},
        handler: async (_req, resp) => {
          timeline.push('none:run');
          resp.setStructuredContent({ok: true});
        },
      }),
    };

    const executor = new ToolExecutor({session, staticHandlers});

    const slowPromise = executor.execute(makeMeta('slow_page_tool'), {});
    await new Promise(r => setTimeout(r, 15));

    // concurrency='none' must run even while slow_page_tool holds the page lock
    await executor.execute(makeMeta('none_tool'), {});
    assert.deepEqual(timeline, ['slow:start', 'none:run']);

    // concurrency='exclusive' waits for slow_page_tool
    const exclPromise = executor.execute(makeMeta('exclusive_tool'), {});
    await new Promise(r => setTimeout(r, 15));
    assert.deepEqual(timeline, ['slow:start', 'none:run']);

    releasePageTask();
    await Promise.all([slowPromise, exclPromise]);
    assert.deepEqual(timeline, [
      'slow:start',
      'none:run',
      'slow:end',
      'exclusive:run',
    ]);
  });

  it('indexes chrome-devtools-mcp compatible debugger aliases in tools-meta', async () => {
    await ensureToolsMeta();
    assert.equal(getToolMeta('debugger_pause')?.name, 'pause');
    assert.equal(getToolMeta('debugger_resume')?.name, 'resume');
    assert.equal(
      getToolMeta('debugger_evaluate')?.name,
      'evaluate_on_callframe',
    );
    assert.equal(
      getToolMeta('debugger_get_paused_state')?.name,
      'get_paused_info',
    );
    assert.equal(
      getToolMeta('debugger_get_object_properties')?.name,
      'inspect_object',
    );
    assert.equal(
      (await getToolMetaAsync('debugger_set_breakpoint'))?.name,
      'set_breakpoint',
    );
  });
});
