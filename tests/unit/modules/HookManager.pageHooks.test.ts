/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import assert from 'node:assert';
import {describe, it} from 'node:test';

import {
  HookManager,
  type PageHookStorageAdapter,
} from '../../../src/modules/hook/index.js';

function fakeAdapter(
  overrides: Partial<PageHookStorageAdapter> = {},
): PageHookStorageAdapter {
  return {
    readStore: async () => null,
    readRegistry: async () => [],
    restoreHook: async () => ({restored: false, browserCleaned: false}),
    ...overrides,
  };
}

describe('HookManager.listHooks', () => {
  it('merges manager, __mcp_hooks__ registry and __hookStore by hookId', async () => {
    const manager = new HookManager();
    manager.create({type: 'fetch', hookId: 'm1', description: 'created'});
    manager.addRecord('m1', {hookId: 'm1', timestamp: 1, payload: 'a'});

    const adapter = fakeAdapter({
      readStore: async () => ({
        m1: [{type: 'fetch', timestamp: 1, data: {}}],
        b1: [{type: 'xhr', timestamp: 2, data: {}}],
      }),
      readRegistry: async () => [
        {id: 'm1', target: 'fetch'},
        {id: 'b1', target: 'xhr'},
      ],
    });

    const result = await manager.listHooks({adapter});

    assert.equal(result.message, '同步完成，2 个 Hook，共 2 条记录');
    assert.deepEqual(result.data.syncedHookIds, ['m1', 'b1']);
    assert.equal(result.data.totalHooks, 2);
    assert.equal(result.data.totalRecords, 2);
  });

  it('returns merged entries when browser store is absent', async () => {
    const manager = new HookManager();
    manager.create({type: 'fetch', hookId: 'm1', description: 'created'});
    manager.addRecord('m1', {hookId: 'm1', timestamp: 1, payload: 'a'});

    const adapter = fakeAdapter({
      readStore: async () => null,
      readRegistry: async () => [{id: 'b1', target: 'xhr'}],
    });

    const result = await manager.listHooks({adapter});
    const hooks = result.data.hooks as Array<Record<string, unknown>>;

    assert.equal(result.message, '共 2 个 Hook');
    assert.equal(result.data.totalHooks, 2);
    assert.equal(result.data.totalEnabled, 2);
    assert.equal(result.data.totalDisabled, 0);
    assert.equal(result.data.totalRecords, 1);
    assert.deepEqual(
      hooks.map(h => h.hookId),
      ['m1', 'b1'],
    );
    assert.equal(hooks[1].browserActive, true);
    assert.equal(hooks[1].target, 'xhr');
  });

  it('skips browser sync on adapter failure', async () => {
    const manager = new HookManager();
    manager.create({type: 'fetch', hookId: 'm1'});
    const adapter = fakeAdapter({
      readStore: async () => {
        throw new Error('browser unavailable');
      },
    });

    const result = await manager.listHooks({adapter});

    assert.equal(result.message, '共 1 个 Hook');
    assert.deepEqual(result.data.syncedHookIds, ['m1']);
  });

  it('does not touch the adapter when syncFromBrowser is false', async () => {
    const manager = new HookManager();
    manager.create({type: 'fetch', hookId: 'm1'});
    const adapter = fakeAdapter({
      readStore: async () => {
        throw new Error('should not be called');
      },
    });

    const result = await manager.listHooks({adapter, syncFromBrowser: false});

    assert.equal(result.message, '共 1 个 Hook');
  });
});

describe('HookManager.removeHook', () => {
  it('clears manager, page store and restores browser hook', async () => {
    const manager = new HookManager();
    manager.create({type: 'fetch', hookId: 'm1'});
    manager.addRecord('m1', {hookId: 'm1', timestamp: 1});
    const cleared: string[] = [];
    const adapter = fakeAdapter({
      restoreHook: async hookId => {
        assert.equal(hookId, 'm1');
        return {restored: true, browserCleaned: true};
      },
    });

    const result = await manager.removeHook('m1', {
      adapter,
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
    assert.equal(manager.getHook('m1'), undefined);
    assert.deepEqual(manager.getRecords('m1'), []);
    assert.deepEqual(cleared, ['m1']);
  });

  it('reports browser-only cleanup when manager has no hook', async () => {
    const manager = new HookManager();
    const adapter = fakeAdapter({
      restoreHook: async () => ({restored: false, browserCleaned: true}),
    });

    const result = await manager.removeHook('page-only', {adapter});

    assert.deepEqual(result, {
      removed: false,
      restored: false,
      browserCleaned: true,
    });
  });

  it('skips browser cleanup when cleanBrowser is false', async () => {
    const manager = new HookManager();
    manager.create({type: 'fetch', hookId: 'm1'});
    const adapter = fakeAdapter({
      restoreHook: async () => {
        throw new Error('should not be called');
      },
    });

    const result = await manager.removeHook('m1', {
      cleanBrowser: false,
      adapter,
    });

    assert.equal(result.removed, true);
    assert.equal(result.browserCleaned, false);
  });

  it('ignores adapter cleanup failures', async () => {
    const manager = new HookManager();
    manager.create({type: 'fetch', hookId: 'm1'});
    const adapter = fakeAdapter({
      restoreHook: async () => {
        throw new Error('page closed');
      },
    });

    const result = await manager.removeHook('m1', {adapter});

    assert.equal(result.removed, true);
    assert.equal(result.restored, false);
    assert.equal(result.browserCleaned, false);
  });
});
