/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import assert from 'node:assert/strict';
import {describe, it} from 'node:test';
import vm from 'node:vm';

import {
  DEFAULT_HOOK_STORE_KEY,
  HookManager,
  HookStore,
  type HookDataRecord,
  type PageEvalFn,
} from '../../../src/modules/hook/index.js';

interface PageSandbox {
  sandbox: Record<string, unknown>;
  context: vm.Context;
  evalInPage: PageEvalFn;
  expressions: string[];
}

function createPageSandbox(
  initial: {
    store?: Record<string, unknown[]>;
    registry?: Record<string, unknown>;
    extra?: Record<string, unknown>;
  } = {},
): PageSandbox {
  const sandbox: Record<string, unknown> = {
    [DEFAULT_HOOK_STORE_KEY]: initial.store ?? {},
    __mcp_hooks__: initial.registry ?? {},
    ...initial.extra,
  };
  sandbox.window = sandbox;
  const context = vm.createContext(sandbox);
  const expressions: string[] = [];
  const evalInPage: PageEvalFn = async <T = unknown>(expression: string) => {
    expressions.push(expression);
    return vm.runInContext(expression, context) as T;
  };
  return {sandbox, context, evalInPage, expressions};
}

describe('HookManager.injectPageHook & syncHookData', () => {
  it('injects script into page runtime and dual-writes synced records emitting sample events', async () => {
    const page = createPageSandbox({
      store: {
        h1: [{target: 'window.fetch', event: 'request', timestamp: 123}],
      },
    });
    const manager = new HookManager();
    const pageHookStore = new HookStore<HookDataRecord>(50);
    const samples: Array<{hookId: string; record: unknown}> = [];
    manager.getHookStore().events.on('sample', (hookId, record) => {
      samples.push({hookId, record});
    });

    await manager.injectPageHook(page.evalInPage, 'window.__injected = 42;');
    assert.equal(page.sandbox.__injected, 42);

    const snapshot = await manager.syncHookData({
      hookId: 'h1',
      target: page.evalInPage,
      pageHookStore,
    });

    assert.equal(snapshot.h1.length, 1);
    assert.equal(pageHookStore.get('h1').length, 1);
    assert.equal(manager.getRecords('h1').length, 1);
    assert.equal(samples.length, 1);
    assert.equal(samples[0]!.hookId, 'h1');
  });

  it('falls back to pageHookStore and then manager records when page eval fails', async () => {
    const manager = new HookManager();
    const pageHookStore = new HookStore<HookDataRecord>(50);
    manager.addRecord('m_only', {hookId: 'm_only', timestamp: 1});
    pageHookStore.add('p_first', {hookId: 'p_first', timestamp: 2});
    manager.addRecord('p_first', {hookId: 'p_first', timestamp: 3});

    const failingEval: PageEvalFn = async () => {
      throw new Error('page crashed');
    };

    const snapshot = await manager.syncHookData({
      target: failingEval,
      pageHookStore,
    });

    assert.deepEqual(
      snapshot.p_first.map(r => (r as HookDataRecord).timestamp),
      [2],
    );
    assert.deepEqual(
      snapshot.m_only.map(r => (r as HookDataRecord).timestamp),
      [1],
    );
  });
});

describe('HookManager.listHooks', () => {
  it('merges manager, __mcp_hooks__ registry and __hookStore by hookId', async () => {
    const manager = new HookManager();
    manager.create({type: 'fetch', hookId: 'm1', description: 'created'});
    manager.addRecord('m1', {hookId: 'm1', timestamp: 1, payload: 'a'});

    const page = createPageSandbox({
      store: {
        m1: [{type: 'fetch', timestamp: 1, data: {}}],
        b1: [{type: 'xhr', timestamp: 2, data: {}}],
      },
      registry: {
        m1: {target: 'fetch'},
        b1: {target: 'xhr'},
        idle: {target: 'window.sign'},
      },
    });

    const result = await manager.listHooks({target: page.evalInPage});

    assert.equal(result.message, '同步完成，3 个 Hook，共 2 条记录');
    assert.deepEqual(result.data.syncedHookIds, ['m1', 'b1', 'idle']);
    assert.equal(result.data.totalHooks, 3);
    assert.equal(result.data.totalRecords, 2);
  });

  it('derives legacy obj.constructor.name + methodName target when registry entry lacks target', async () => {
    const manager = new HookManager();
    const page = createPageSandbox({
      store: {},
      registry: {
        legacy: {obj: new Date(), methodName: 'getTime'},
      },
    });

    const result = await manager.listHooks({target: page.evalInPage});
    assert.deepEqual(result.data.syncedHookIds, ['legacy']);
  });

  it('skips browser sync on eval failure', async () => {
    const manager = new HookManager();
    manager.create({type: 'fetch', hookId: 'm1'});
    const failingEval: PageEvalFn = async () => {
      throw new Error('browser unavailable');
    };

    const result = await manager.listHooks({target: failingEval});

    assert.equal(result.message, '共 1 个 Hook');
    assert.deepEqual(result.data.syncedHookIds, ['m1']);
  });

  it('does not evaluate page runtime when syncFromBrowser is false', async () => {
    const manager = new HookManager();
    manager.create({type: 'fetch', hookId: 'm1'});
    const guardEval: PageEvalFn = async () => {
      throw new Error('should not be called');
    };

    const result = await manager.listHooks({
      target: guardEval,
      syncFromBrowser: false,
    });

    assert.equal(result.message, '共 1 个 Hook');
  });
});

describe('HookManager.removeHook', () => {
  it('clears manager, page store, runs entry.restore(), and deletes registry/store entries', async () => {
    const originalSign = (v: string) => `orig:${v}`;
    const app = {
      sign: (_v: string) => 'hooked',
    };
    const page = createPageSandbox({
      store: {m1: [{event: 'call'}]},
      registry: {
        m1: {
          restore: () => {
            app.sign = originalSign;
          },
        },
      },
    });

    const manager = new HookManager();
    manager.create({type: 'fetch', hookId: 'm1'});
    manager.addRecord('m1', {hookId: 'm1', timestamp: 1});
    const cleared: string[] = [];

    const result = await manager.removeHook('m1', {
      target: page.evalInPage,
      pageHookStore: {
        clear: id => {
          cleared.push(String(id));
        },
      },
    });

    assert.deepEqual(result, {
      removed: true,
      restored: true,
      browserCleaned: true,
    });
    assert.equal(app.sign, originalSign);
    assert.equal(manager.getHook('m1'), undefined);
    assert.deepEqual(manager.getRecords('m1'), []);
    assert.deepEqual(cleared, ['m1']);
    assert.equal(
      (page.sandbox.__mcp_hooks__ as Record<string, unknown>).m1,
      undefined,
    );
    assert.equal(
      (page.sandbox[DEFAULT_HOOK_STORE_KEY] as Record<string, unknown>).m1,
      undefined,
    );
  });

  it('restores legacy obj/methodName/original entries when restore function is absent', async () => {
    const originalFn = () => 'orig';
    const holder = {fn: () => 'wrapped'};
    const page = createPageSandbox({
      store: {leg: [{event: 'call'}]},
      registry: {
        leg: {obj: holder, methodName: 'fn', original: originalFn},
      },
    });
    const manager = new HookManager();

    const result = await manager.removeHook('leg', {target: page.evalInPage});

    assert.deepEqual(result, {
      removed: false,
      restored: true,
      browserCleaned: true,
    });
    assert.equal(holder.fn, originalFn);
  });

  it('preserves __mcp_hooks__ and __hookStore when restore() throws', async () => {
    const page = createPageSandbox({
      store: {fragile: [{event: 'call'}]},
      registry: {
        fragile: {
          restore: () => {
            throw new Error('cannot unhook');
          },
        },
      },
    });
    const manager = new HookManager();

    const result = await manager.removeHook('fragile', {
      target: page.evalInPage,
    });

    assert.deepEqual(result, {
      removed: false,
      restored: false,
      browserCleaned: false,
    });
    assert.ok((page.sandbox.__mcp_hooks__ as Record<string, unknown>).fragile);
    assert.ok(
      (page.sandbox[DEFAULT_HOOK_STORE_KEY] as Record<string, unknown>).fragile,
    );
  });

  it('reports store-only cleanup when manager and registry have no hook', async () => {
    const page = createPageSandbox({
      store: {'page-only': [{event: 'call'}]},
    });
    const manager = new HookManager();

    const result = await manager.removeHook('page-only', {
      target: page.evalInPage,
    });

    assert.deepEqual(result, {
      removed: false,
      restored: false,
      browserCleaned: true,
    });
    assert.equal(
      (page.sandbox[DEFAULT_HOOK_STORE_KEY] as Record<string, unknown>)[
        'page-only'
      ],
      undefined,
    );
  });

  it('skips browser cleanup when cleanBrowser is false and ignores eval errors', async () => {
    const manager = new HookManager();
    manager.create({type: 'fetch', hookId: 'm1'});
    const guardEval: PageEvalFn = async () => {
      throw new Error('page closed');
    };

    const skipped = await manager.removeHook('m1', {
      cleanBrowser: false,
      target: guardEval,
    });
    assert.equal(skipped.removed, true);
    assert.equal(skipped.browserCleaned, false);

    manager.create({type: 'fetch', hookId: 'm2'});
    const failed = await manager.removeHook('m2', {target: guardEval});
    assert.deepEqual(failed, {
      removed: true,
      restored: false,
      browserCleaned: false,
    });
  });
});
