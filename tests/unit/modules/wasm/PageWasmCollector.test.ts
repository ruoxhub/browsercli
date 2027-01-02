/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {describe, it} from 'node:test';

import type {Page} from 'patchright';

import {
  createPlaywrightWasmPageAdapter,
  PageWasmCollector,
  type WasmNetworkBinaryEntry,
  type WasmPageAdapter,
  type WasmRuntimeCaptureSnapshot,
} from '../../../../src/modules/wasm/PageWasmCollector.js';
import {ErrorCodes} from '../../../../src/utils/errors.js';

const ADD_WASM = new Uint8Array(
  readFileSync(path.resolve('tests/fixtures/browsercli-reliability/add.wasm')),
);
/** 合法的空模块（仅 magic + version），与 add.wasm 哈希不同。 */
const EMPTY_WASM = Uint8Array.from([0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0]);

/** 纯内存适配器：navigate 回放网络二进制，运行时快照由测试直接设置。 */
class InMemoryWasmPageAdapter implements WasmPageAdapter {
  activeResponseListeners = 0;
  preloadInstalled = 0;
  preloadDisposed = 0;
  networkOnNavigate: Uint8Array[] = [];
  hangNavigate = false;
  runtime: WasmRuntimeCaptureSnapshot = {
    installed: true,
    modules: [],
    events: [],
  };
  private listener?: (entry: WasmNetworkBinaryEntry) => void;

  async installPreload() {
    this.preloadInstalled += 1;
    return {
      dispose: async () => {
        this.preloadDisposed += 1;
      },
    };
  }

  subscribeNetworkBinaries(onBinary: (entry: WasmNetworkBinaryEntry) => void) {
    this.activeResponseListeners += 1;
    this.listener = onBinary;
    let active = true;
    return {
      unsubscribe: () => {
        if (!active) return;
        active = false;
        this.activeResponseListeners -= 1;
      },
      drain: async () => undefined,
    };
  }

  /** 模拟监听器已卸载后才抵达的迟到响应。 */
  emitLate(bytes: Uint8Array): void {
    this.listener?.({url: 'late.wasm', bytes, timestamp: Date.now()});
  }

  async navigate(_url: string, _timeoutMs: number, signal: AbortSignal) {
    if (this.hangNavigate) {
      await new Promise(() => undefined);
    }
    signal.throwIfAborted();
    for (const bytes of this.networkOnNavigate) {
      this.listener?.({
        url: 'http://127.0.0.1/add.wasm',
        contentType: 'application/wasm',
        bytes,
        timestamp: 1,
      });
    }
  }

  async readRuntimeCapture() {
    return structuredClone(this.runtime);
  }
}

describe('PageWasmCollector', () => {
  it('merges network and runtime captures of the same binary into one hybrid record', async () => {
    const adapter = new InMemoryWasmPageAdapter();
    adapter.networkOnNavigate = [ADD_WASM];
    adapter.runtime = {
      installed: true,
      modules: [
        {
          runtimeModuleId: 'rt_1',
          timestamp: 2,
          loadMethod: 'instantiate',
          base64: Buffer.from(ADD_WASM).toString('base64'),
        },
      ],
      events: [
        {
          id: 'e1',
          type: 'export_call',
          timestamp: 3,
          runtimeModuleId: 'rt_1',
          exportName: 'add',
        },
      ],
    };
    const collector = new PageWasmCollector(adapter);
    const result = await collector.collect({
      url: 'http://127.0.0.1/',
      waitAfterLoadMs: 0,
    });

    assert.equal(result.totalModules, 1);
    const [record] = result.modules;
    assert.equal(record.origin, 'hybrid');
    assert.deepEqual(record.loadMethods, ['network', 'instantiate']);
    assert.deepEqual(record.runtimeModuleIds, ['rt_1']);
    assert.equal(record.exports[0]?.callCount, 1);
    assert.equal(result.runtimeEvents[0]?.moduleId, record.id);
    assert.equal(adapter.preloadDisposed, 1);
    assert.equal(adapter.activeResponseListeners, 0);
  });

  it('returns defensive clones of records, bytes and events', async () => {
    const adapter = new InMemoryWasmPageAdapter();
    adapter.networkOnNavigate = [ADD_WASM];
    adapter.runtime.events = [{id: 'e1', type: 'instantiate', timestamp: 1}];
    const collector = new PageWasmCollector(adapter);
    await collector.collect({url: 'http://127.0.0.1/', waitAfterLoadMs: 0});

    const [record] = collector.getModules();
    record.exports.length = 0;
    collector.getModuleBytes(record.id)![0] = 0xff;
    collector.getRuntimeEvents()[0]!.type = 'export_call';

    assert.equal(collector.getModuleById(record.id)?.exports.length, 1);
    assert.equal(collector.getModuleBytes(record.id)![0], 0x00);
    assert.equal(collector.getRuntimeEvents()[0]?.type, 'instantiate');
  });

  it('keeps two page collectors isolated when one clears previous results', async () => {
    const adapterA = new InMemoryWasmPageAdapter();
    adapterA.networkOnNavigate = [ADD_WASM];
    const a = new PageWasmCollector(adapterA);
    const b = new PageWasmCollector(new InMemoryWasmPageAdapter());
    await a.collect({url: 'http://127.0.0.1/a', waitAfterLoadMs: 0});
    await b.collect({
      url: 'http://127.0.0.1/b',
      waitAfterLoadMs: 0,
      clearPrevious: true,
    });
    assert.equal(a.getModules().length, 1);
    assert.equal(b.getModules().length, 0);
  });

  it('times out with one deadline, releases listener and preload, and drops late binaries', async () => {
    const adapter = new InMemoryWasmPageAdapter();
    adapter.hangNavigate = true;
    const collector = new PageWasmCollector(adapter);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      await assert.rejects(
        collector.collect({url: 'http://127.0.0.1/slow', timeout: 30}),
        {code: ErrorCodes.TIMEOUT},
      );
      assert.equal(adapter.activeResponseListeners, 0);
      assert.equal(adapter.preloadDisposed, 1);
      adapter.emitLate(ADD_WASM);
      await new Promise(resolve => setTimeout(resolve, 20));
      assert.equal(collector.getModules().length, 0);
      assert.deepEqual(unhandled, []);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('aborts immediately on an external signal with the caller reason', async () => {
    const adapter = new InMemoryWasmPageAdapter();
    adapter.hangNavigate = true;
    const collector = new PageWasmCollector(adapter);
    const controller = new AbortController();
    const pending = collector.collect(
      {url: 'http://127.0.0.1/slow', timeout: 10_000},
      controller.signal,
    );
    await new Promise(resolve => setImmediate(resolve));
    const reason = new Error('caller cancelled');
    controller.abort(reason);
    await assert.rejects(pending, error => error === reason);
    assert.equal(adapter.activeResponseListeners, 0);
    assert.equal(adapter.preloadDisposed, 1);
  });

  it('disposes a preload handle that resolves only after the timeout fired', async () => {
    const adapter = new InMemoryWasmPageAdapter();
    let resolveInstall: () => void = () => undefined;
    const install = adapter.installPreload.bind(adapter);
    adapter.installPreload = () =>
      new Promise(resolve => {
        resolveInstall = () => void install().then(resolve);
      });
    const collector = new PageWasmCollector(adapter);
    await assert.rejects(
      collector.collect({url: 'http://127.0.0.1/slow', timeout: 20}),
      {code: ErrorCodes.TIMEOUT},
    );
    assert.equal(adapter.preloadDisposed, 0);
    resolveInstall();
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(adapter.preloadInstalled, 1);
    assert.equal(adapter.preloadDisposed, 1);
    assert.equal(adapter.activeResponseListeners, 0);
  });

  it('dispose aborts in-flight collection, frees buffers and rejects later use', async () => {
    const adapter = new InMemoryWasmPageAdapter();
    adapter.networkOnNavigate = [ADD_WASM];
    const collector = new PageWasmCollector(adapter);
    await collector.collect({url: 'http://127.0.0.1/', waitAfterLoadMs: 0});
    const moduleId = collector.getModules()[0]!.id;

    adapter.hangNavigate = true;
    const pending = collector.collect({
      url: 'http://127.0.0.1/slow',
      timeout: 10_000,
    });
    await new Promise(resolve => setImmediate(resolve));
    collector.dispose();
    await assert.rejects(pending, {code: ErrorCodes.RUNTIME});
    assert.equal(adapter.activeResponseListeners, 0);
    assert.equal(adapter.preloadDisposed, 2);
    assert.equal(collector.getModules().length, 0);
    assert.equal(collector.getModuleBytes(moduleId), undefined);
    await assert.rejects(collector.refresh(), {code: ErrorCodes.RUNTIME});
  });

  it('refresh reports preloadInstalled and deduplicates events by id', async () => {
    const adapter = new InMemoryWasmPageAdapter();
    const collector = new PageWasmCollector(adapter);
    adapter.runtime = {installed: false, modules: [], events: []};
    assert.deepEqual(await collector.refresh(), {
      preloadInstalled: false,
      addedModules: 0,
      addedEvents: 0,
    });

    adapter.runtime = {
      installed: true,
      modules: [
        {
          runtimeModuleId: 'rt_1',
          timestamp: 1,
          loadMethod: 'compile',
          base64: Buffer.from(ADD_WASM).toString('base64'),
        },
      ],
      events: [{id: 'e1', type: 'compile', timestamp: 1}],
    };
    assert.deepEqual(await collector.refresh(), {
      preloadInstalled: true,
      addedModules: 1,
      addedEvents: 1,
    });
    adapter.runtime.events.push({id: 'e2', type: 'instantiate', timestamp: 2});
    const again = await collector.refresh();
    assert.equal(again.addedEvents, 1);
    assert.equal(again.addedModules, 0);
    assert.equal(collector.getRuntimeEvents().length, 2);
  });

  it('rejects on the deadline even when preload dispose never settles', async () => {
    const adapter = new InMemoryWasmPageAdapter();
    adapter.hangNavigate = true;
    adapter.installPreload = async () => {
      adapter.preloadInstalled += 1;
      return {dispose: () => new Promise<void>(() => undefined)};
    };
    const collector = new PageWasmCollector(adapter);
    const startedAt = Date.now();
    const outcome = await Promise.race([
      collector.collect({url: 'http://127.0.0.1/slow', timeout: 30}).then(
        () => 'resolved',
        (error: {code?: string}) => error.code,
      ),
      new Promise(resolve => setTimeout(() => resolve('pending'), 500)),
    ]);
    assert.equal(outcome, ErrorCodes.TIMEOUT);
    assert.ok(Date.now() - startedAt < 300);
    assert.equal(adapter.activeResponseListeners, 0);
  });

  it('waits for preload cleanup before resolving a successful collection', async () => {
    const adapter = new InMemoryWasmPageAdapter();
    let cleaned = false;
    adapter.installPreload = async () => ({
      dispose: () =>
        new Promise<void>(resolve =>
          setTimeout(() => {
            cleaned = true;
            resolve();
          }, 30),
        ),
    });
    const collector = new PageWasmCollector(adapter);
    await collector.collect({url: 'http://127.0.0.1/', waitAfterLoadMs: 0});
    assert.equal(cleaned, true);
  });

  it('limits returned modules to maxModules but reports the full total', async () => {
    const adapter = new InMemoryWasmPageAdapter();
    adapter.networkOnNavigate = [ADD_WASM, EMPTY_WASM];
    const collector = new PageWasmCollector(adapter);
    const result = await collector.collect({
      url: 'http://127.0.0.1/',
      waitAfterLoadMs: 0,
      maxModules: 1,
    });
    assert.equal(result.modules.length, 1);
    assert.equal(result.totalModules, 2);
  });

  it('refresh discards a snapshot that arrives after dispose', async () => {
    const adapter = new InMemoryWasmPageAdapter();
    const collector = new PageWasmCollector(adapter);
    adapter.readRuntimeCapture = async () => {
      collector.dispose();
      return {
        installed: true,
        modules: [
          {
            runtimeModuleId: 'rt_1',
            timestamp: 1,
            loadMethod: 'compile',
            base64: Buffer.from(ADD_WASM).toString('base64'),
          },
        ],
        events: [{id: 'e1', type: 'compile', timestamp: 1}],
      };
    };
    await assert.rejects(collector.refresh(), {code: ErrorCodes.RUNTIME});
    assert.equal(collector.getModules().length, 0);
    assert.equal(collector.getRuntimeEvents().length, 0);
  });

  it('refresh honors an abort that lands while the page is being read', async () => {
    const adapter = new InMemoryWasmPageAdapter();
    const collector = new PageWasmCollector(adapter);
    const controller = new AbortController();
    adapter.readRuntimeCapture = async () => {
      controller.abort(new Error('caller left'));
      return {
        installed: true,
        modules: [],
        events: [{id: 'e1', type: 'compile', timestamp: 1}],
      };
    };
    await assert.rejects(collector.refresh({signal: controller.signal}), {
      message: 'caller left',
    });
    assert.equal(collector.getRuntimeEvents().length, 0);
  });

  it('production adapter drops a response body that resolves after unsubscribe', async () => {
    const listeners = new Set<(response: unknown) => void>();
    const page = {
      on: (_event: string, fn: (response: unknown) => void) =>
        listeners.add(fn),
      off: (_event: string, fn: (response: unknown) => void) =>
        listeners.delete(fn),
    } as unknown as Page;
    const adapter = createPlaywrightWasmPageAdapter(page);
    const received: string[] = [];
    const subscription = adapter.subscribeNetworkBinaries(entry =>
      received.push(entry.url),
    );
    const respond = (url: string) => {
      let resolveBody: (body: Buffer) => void = () => undefined;
      const body = new Promise<Buffer>(resolve => {
        resolveBody = resolve;
      });
      for (const fn of listeners) {
        fn({
          url: () => url,
          headers: () => ({'content-type': 'application/wasm'}),
          body: () => body,
        });
      }
      return () => resolveBody(Buffer.from(ADD_WASM));
    };
    const onTime = respond('http://127.0.0.1/on-time.wasm');
    const late = respond('http://127.0.0.1/late.wasm');
    onTime();
    await new Promise(resolve => setImmediate(resolve));
    subscription.unsubscribe();
    assert.equal(listeners.size, 0);
    late();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(received, ['http://127.0.0.1/on-time.wasm']);
  });
});
