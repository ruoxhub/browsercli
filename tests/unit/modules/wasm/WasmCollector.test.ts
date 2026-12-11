/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import type {Page} from 'patchright';

import {WasmCollector} from '../../../../src/modules/wasm/WasmCollector.js';

describe('WasmCollector', () => {
  it('uses DOM readiness instead of waiting for global network idle', async () => {
    let navigationOptions: {waitUntil?: string; timeout?: number} | undefined;
    let preloadCalls = 0;
    const page = {
      addInitScript: async () => {
        preloadCalls += 1;
      },
      evaluate: async () => ({modules: [], events: []}),
      goto: async (
        _url: string,
        options: {waitUntil?: string; timeout?: number},
      ) => {
        navigationOptions = options;
      },
      off: () => undefined,
      on: () => undefined,
    } as unknown as Page;
    const collector = new WasmCollector(
      () => page,
      {} as never,
      {} as never,
    );

    await collector.collect({
      url: 'https://example.test/wasm',
      waitAfterLoadMs: 0,
      includeRuntimeEvents: false,
    });

    assert.equal(navigationOptions?.waitUntil, 'domcontentloaded');
    assert.equal(preloadCalls, 0);
  });

  it('captures runtime events from a main-world preload', async () => {
    const commands: string[] = [];
    const contextListeners = new Set<(event: unknown) => void>();
    const client = {
      on: (event: string, listener: (event: unknown) => void) => {
        if (event === 'Runtime.executionContextCreated') {
          contextListeners.add(listener);
        }
      },
      off: (_event: string, listener: (event: unknown) => void) => {
        contextListeners.delete(listener);
      },
      send: async (method: string) => {
        commands.push(method);
        if (method === 'Page.addScriptToEvaluateOnNewDocument') {
          return {identifier: 'wasm-preload-1'};
        }
        if (method === 'Runtime.enable') {
          for (const listener of contextListeners) {
            listener({
              context: {
                id: 11,
                auxData: {isDefault: true, type: 'default'},
              },
            });
          }
          return {};
        }
        if (method === 'Runtime.evaluate') {
          return {
            result: {
              value: {
                modules: [],
                events: [{type: 'instantiate', timestamp: 1}],
              },
            },
          };
        }
        return {};
      },
      detach: async () => undefined,
    };
    const frame = {page: () => page} as never;
    const page = {
      context: () => ({newCDPSession: async () => client}),
      goto: async () => undefined,
      mainFrame: () => frame,
      off: () => undefined,
      on: () => undefined,
    } as unknown as Page;
    const collector = new WasmCollector(
      () => page,
      {} as never,
      {} as never,
    );

    const result = await collector.collect({
      url: 'https://example.test/runtime-wasm',
      waitAfterLoadMs: 0,
      includeRuntimeEvents: true,
    });

    assert.ok(commands.includes('Page.enable'));
    assert.ok(commands.includes('Page.addScriptToEvaluateOnNewDocument'));
    assert.ok(commands.includes('Page.removeScriptToEvaluateOnNewDocument'));
    assert.equal(result.totalRuntimeEvents, 1);
  });

  it('supports clearPrevious on collect and deduplicated refreshFromPage', async () => {
    let runtimeEvents = [{id: 'evt_1', type: 'instantiate', timestamp: 1}];
    const contextListeners = new Set<(event: unknown) => void>();
    const client = {
      on: (event: string, listener: (event: unknown) => void) => {
        if (event === 'Runtime.executionContextCreated') {
          contextListeners.add(listener);
        }
      },
      off: (_event: string, listener: (event: unknown) => void) => {
        contextListeners.delete(listener);
      },
      send: async (method: string) => {
        if (method === 'Page.addScriptToEvaluateOnNewDocument') {
          return {identifier: 'wasm-preload-2'};
        }
        if (method === 'Runtime.enable') {
          for (const listener of contextListeners) {
            listener({
              context: {
                id: 11,
                auxData: {isDefault: true, type: 'default'},
              },
            });
          }
          return {};
        }
        if (method === 'Runtime.evaluate') {
          return {
            result: {
              value: {modules: [], events: runtimeEvents},
            },
          };
        }
        return {};
      },
      detach: async () => undefined,
    };
    const frame = {page: () => page} as never;
    const page = {
      context: () => ({newCDPSession: async () => client}),
      goto: async () => undefined,
      mainFrame: () => frame,
      off: () => undefined,
      on: () => undefined,
    } as unknown as Page;
    const collector = new WasmCollector(
      () => page,
      {} as never,
      {} as never,
    );

    const first = await collector.collect({
      url: 'https://example.test/a',
      waitAfterLoadMs: 0,
      includeRuntimeEvents: true,
    });
    assert.equal(first.totalRuntimeEvents, 1);

    // Live incremental refresh deduplicates evt_1 and appends evt_2
    runtimeEvents = [
      {id: 'evt_1', type: 'instantiate', timestamp: 1},
      {id: 'evt_2', type: 'export_call', timestamp: 2},
    ];
    const refresh = await collector.refreshFromPage(page);
    assert.equal(refresh.addedEvents, 1);
    assert.equal(collector.getRuntimeEvents().length, 2);

    // Second collect with clearPrevious resets accumulated events
    runtimeEvents = [{id: 'evt_3', type: 'instantiate', timestamp: 3}];
    const second = await collector.collect({
      url: 'https://example.test/b',
      waitAfterLoadMs: 0,
      includeRuntimeEvents: true,
      clearPrevious: true,
    });
    assert.equal(second.totalRuntimeEvents, 1);
    assert.equal(collector.getRuntimeEvents()[0]?.id, 'evt_3');
  });

  it('rejects missing pages on both collect() and refreshFromPage() while honoring pageOverride', async () => {
    const syncNullCollector = new WasmCollector(
      () => null as never,
      {} as never,
      {} as never,
    );
    await assert.rejects(
      syncNullCollector.refreshFromPage(),
      /no page available/,
    );
    await assert.rejects(
      syncNullCollector.collect({
        url: 'https://example.test/null-sync',
        waitAfterLoadMs: 0,
        includeRuntimeEvents: false,
      }),
      /no page available/,
    );

    const asyncUndefinedCollector = new WasmCollector(
      async () => undefined as never,
      {} as never,
      {} as never,
    );
    await assert.rejects(
      asyncUndefinedCollector.refreshFromPage(),
      /no page available/,
    );
    await assert.rejects(
      asyncUndefinedCollector.collect({
        url: 'https://example.test/undefined-async',
        waitAfterLoadMs: 0,
        includeRuntimeEvents: false,
      }),
      /no page available/,
    );

    const overrideClient = {
      on: () => undefined,
      off: () => undefined,
      send: async (method: string) => {
        if (method === 'Runtime.evaluate') {
          return {
            result: {
              value: {
                modules: [],
                events: [{id: 'evt_override', type: 'instantiate', timestamp: 9}],
              },
            },
          };
        }
        return {};
      },
      detach: async () => undefined,
    };
    const overridePage = {
      mainFrame: () => ({page: () => overridePage}),
      context: () => ({newCDPSession: async () => overrideClient}),
    } as unknown as Page;

    const nullDefaultCollector = new WasmCollector(
      null as never,
      {} as never,
      {} as never,
    );
    const refreshed = await nullDefaultCollector.refreshFromPage(overridePage);
    assert.equal(refreshed.addedEvents, 1);
    assert.equal(nullDefaultCollector.getRuntimeEvents()[0]?.id, 'evt_override');
  });
});
