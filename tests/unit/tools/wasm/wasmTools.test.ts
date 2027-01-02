/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {mkdir, mkdtemp, readFile, rm, stat} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {afterEach, beforeEach, describe, it} from 'node:test';

import type {Page} from 'patchright';

import {ToolManifest} from '../../../../src/tools/ToolManifest.js';
import {manifest as wasmManifest} from '../../../../src/tools/wasm.js';
import {ErrorCodes} from '../../../../src/utils/errors.js';
import {SessionContext} from '../../../../src/worker/SessionContext.js';
import {ToolExecutor} from '../../../../src/worker/ToolExecutor.js';
import {createFakeBrowserPage} from '../../helpers/fakeBrowserFixtures.js';

const ADD_WASM = new Uint8Array(
  readFileSync(path.resolve('tests/fixtures/browsercli-reliability/add.wasm')),
);
const manifest = ToolManifest.fromStatic('full');

interface Structured {
  success: boolean;
  message: string;
  data: Record<string, unknown>;
}

interface FakeWasmPage {
  page: Page;
  responseListeners(): number;
  preloadAdded(): number;
  preloadRemoved(): number;
  emitWasmResponse(): void;
}

/**
 * 本地内存页面：goto 时按配置回放 add.wasm 响应，CDP 只记录预注入句柄的安装与卸载。
 */
function createWasmPage(
  options: {
    serveWasm?: boolean;
    hangGoto?: boolean;
    runtime?: () => Record<string, unknown>;
  } = {},
): FakeWasmPage & {releaseGoto(): void} {
  const commands: string[] = [];
  let release: () => void = () => undefined;
  const client = {
    on: () => undefined,
    off: () => undefined,
    send: async (method: string) => {
      commands.push(method);
      if (method === 'Page.addScriptToEvaluateOnNewDocument') {
        return {identifier: 'wasm-preload'};
      }
      if (method === 'Runtime.evaluate') {
        return {
          result: {
            value: options.runtime?.() ?? {
              installed: true,
              modules: [],
              events: [],
            },
          },
        };
      }
      return {};
    },
    detach: async () => undefined,
  };
  const page = createFakeBrowserPage({
    context: () => ({newCDPSession: async () => client}),
    goto: async () => {
      if (options.hangGoto) {
        await new Promise<void>(resolve => {
          release = resolve;
        });
        return;
      }
      if (options.serveWasm) emitWasmResponse();
    },
  });
  function emitWasmResponse() {
    page.emit('response', {
      url: () => 'http://127.0.0.1/add.wasm',
      headers: () => ({'content-type': 'application/wasm'}),
      body: async () => Buffer.from(ADD_WASM),
    });
  }
  const baseOn = page.on;
  const baseOff = page.off;
  let responseListeners = 0;
  page.on = (event: string, fn: (...args: unknown[]) => void) => {
    if (event === 'response') responseListeners += 1;
    baseOn(event, fn);
  };
  page.off = (event: string, fn: (...args: unknown[]) => void) => {
    if (event === 'response') responseListeners -= 1;
    baseOff(event, fn);
  };
  return {
    page: page as Page,
    responseListeners: () => responseListeners,
    preloadAdded: () =>
      commands.filter(c => c === 'Page.addScriptToEvaluateOnNewDocument')
        .length,
    preloadRemoved: () =>
      commands.filter(c => c === 'Page.removeScriptToEvaluateOnNewDocument')
        .length,
    emitWasmResponse,
    releaseGoto: () => release(),
  };
}

function setup(...pages: FakeWasmPage[]) {
  const session = new SessionContext();
  session.setPages(pages.map(p => p.page));
  session.selectPage(pages[0].page);
  const executor = new ToolExecutor({session});
  const run = async (name: string, params: Record<string, unknown>) => {
    const result = (await executor.execute(manifest.get(name)!, params)) as {
      structuredContent: Structured;
    };
    return result.structuredContent;
  };
  const pageId = (p: FakeWasmPage) => session.getPageId(p.page);
  return {session, run, pageId};
}

const flush = () => new Promise(resolve => setTimeout(resolve, 20));

describe('wasm tools', () => {
  let tmpDir: string;
  let previousCwd: string;

  beforeEach(async () => {
    previousCwd = process.cwd();
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'browsercli-wasm-'));
    // 相对路径以 cwd 为安全根；进入嵌套目录后 ../ 仍落在临时目录内，旧实现误写也不会污染仓库。
    const root = path.join(tmpDir, 'root');
    await mkdir(root);
    process.chdir(root);
  });

  afterEach(async () => {
    process.chdir(previousCwd);
    await rm(tmpDir, {recursive: true, force: true});
  });

  it('exposes collectWasm, wasmDump and wasmVmpTrace in the full WASM manifest', () => {
    assert.deepEqual(
      wasmManifest.tools.map(item => item.handlerName),
      ['collectWasm', 'wasmDump', 'wasmVmpTrace'],
    );
  });

  it('isolates captures per page: clearPrevious on page B keeps page A modules', async () => {
    const a = createWasmPage({serveWasm: true});
    const b = createWasmPage();
    const {session, run, pageId} = setup(a, b);
    try {
      const collectedA = await run('collect_wasm', {
        url: 'http://127.0.0.1/a',
        waitAfterLoadMs: 0,
        pageId: pageId(a),
      });
      assert.equal(collectedA.data.totalModules, 1);

      const collectedB = await run('collect_wasm', {
        url: 'http://127.0.0.1/b',
        waitAfterLoadMs: 0,
        clearPrevious: true,
        pageId: pageId(b),
      });
      assert.equal(collectedB.data.totalModules, 0);

      const traceA = await run('wasm_vmp_trace', {
        refresh: false,
        pageId: pageId(a),
      });
      assert.equal((traceA.data.modules as unknown[]).length, 1);
      const traceB = await run('wasm_vmp_trace', {
        refresh: false,
        pageId: pageId(b),
      });
      assert.equal((traceB.data.modules as unknown[]).length, 0);
    } finally {
      await session.dispose();
    }
  });

  it('wasm_dump exports only the addressed page and defaults to the selected page', async () => {
    const a = createWasmPage({serveWasm: true});
    const b = createWasmPage();
    const {session, run, pageId} = setup(a, b);
    try {
      await run('collect_wasm', {
        url: 'http://127.0.0.1/a',
        waitAfterLoadMs: 0,
        pageId: pageId(a),
      });
      const dumped = await run('wasm_dump', {
        outputPath: 'a.wasm',
        pageId: pageId(a),
      });
      assert.equal(dumped.data.size, 41);
      assert.deepEqual(
        new Uint8Array(await readFile(path.join(process.cwd(), 'a.wasm'))),
        ADD_WASM,
      );
      // 缺省作用于选中页（page A），保持 CLI 位置参数兼容
      const byDefault = await run('wasm_dump', {
        moduleIndex: 0,
        outputPath: 'default.wasm',
      });
      assert.equal(byDefault.data.size, 41);
      await assert.rejects(
        run('wasm_dump', {outputPath: 'b.wasm', pageId: pageId(b)}),
        {code: ErrorCodes.NOT_FOUND},
      );
    } finally {
      await session.dispose();
    }
  });

  it('wasm_dump blocks ../ traversal with VALIDATION and creates missing parent directories', async () => {
    const a = createWasmPage({serveWasm: true});
    const {session, run} = setup(a);
    try {
      await run('collect_wasm', {
        url: 'http://127.0.0.1/a',
        waitAfterLoadMs: 0,
      });

      await assert.rejects(
        run('wasm_dump', {outputPath: '../escape-test.wasm'}),
        {code: ErrorCodes.VALIDATION},
      );
      await assert.rejects(stat(path.join(tmpDir, 'escape-test.wasm')), {
        code: 'ENOENT',
      });

      const nested = await run('wasm_dump', {
        outputPath: 'nested/dir/mod0.wasm',
      });
      const target = path.join(process.cwd(), 'nested/dir/mod0.wasm');
      assert.equal(nested.data.outputPath, target);
      assert.equal((await readFile(target)).byteLength, 41);
    } finally {
      await session.dispose();
    }
  });

  it('collect_wasm timeout releases the response listener and preload and drops late data', async () => {
    const a = createWasmPage({hangGoto: true});
    const {session, run} = setup(a);
    try {
      await assert.rejects(
        run('collect_wasm', {url: 'http://127.0.0.1/slow', timeout: 30}),
        {code: ErrorCodes.TIMEOUT},
      );
      assert.equal(a.responseListeners(), 0);
      assert.equal(a.preloadAdded(), 1);
      assert.equal(a.preloadRemoved(), 1);

      // 迟到的响应与导航完成不得回写
      a.emitWasmResponse();
      a.releaseGoto();
      await flush();
      await flush();
      const trace = await run('wasm_vmp_trace', {refresh: false});
      assert.equal((trace.data.modules as unknown[]).length, 0);
      assert.equal(a.responseListeners(), 0);
    } finally {
      await session.dispose();
    }
  });

  it('closing the page aborts an in-flight collect_wasm and releases its handles', async () => {
    const a = createWasmPage({hangGoto: true});
    const b = createWasmPage();
    const {session, run, pageId} = setup(a, b);
    try {
      const pending = run('collect_wasm', {
        url: 'http://127.0.0.1/slow',
        timeout: 10_000,
        pageId: pageId(a),
      });
      const outcome = pending.then(
        () => 'resolved',
        () => 'rejected',
      );
      await flush();
      await a.page.close();
      const settled = await Promise.race([
        outcome,
        new Promise(resolve => setTimeout(() => resolve('pending'), 500)),
      ]);
      assert.equal(settled, 'rejected');
      assert.equal(a.responseListeners(), 0);
      assert.equal(a.preloadRemoved(), 1);
      a.releaseGoto();
    } finally {
      await session.dispose();
    }
  });

  it('wasm_vmp_trace reports preloadInstalled=false with a diagnostic when the interceptor is missing', async () => {
    const a = createWasmPage({
      runtime: () => ({installed: false, modules: [], events: []}),
    });
    const {session, run} = setup(a);
    try {
      const trace = await run('wasm_vmp_trace', {});
      assert.equal(trace.success, true);
      assert.deepEqual(trace.data.events, []);
      assert.equal(trace.data.preloadInstalled, false);
      assert.match(String(trace.data.diagnostic), /collect_wasm/);
      assert.match(trace.message, /collect_wasm/);
    } finally {
      await session.dispose();
    }
  });

  it('wasm_vmp_trace refreshes incremental events from the page and filters by module', async () => {
    let events = [{id: 'e1', type: 'instantiate', timestamp: 1}];
    const a = createWasmPage({
      serveWasm: true,
      runtime: () => ({installed: true, modules: [], events}),
    });
    const {session, run} = setup(a);
    try {
      const collected = await run('collect_wasm', {
        url: 'http://127.0.0.1/a',
        waitAfterLoadMs: 0,
      });
      const moduleId = (collected.data.modules as Array<{id: string}>)[0].id;
      events = [
        {id: 'e1', type: 'instantiate', timestamp: 1},
        {id: 'e2', type: 'export_call', timestamp: 2},
      ];
      const trace = await run('wasm_vmp_trace', {maxEvents: 10});
      assert.equal(trace.data.totalEvents, 2);
      assert.equal(trace.data.preloadInstalled, true);
      assert.equal(trace.data.diagnostic, undefined);
      const filtered = await run('wasm_vmp_trace', {
        refresh: false,
        filterModule: moduleId,
      });
      assert.equal(filtered.data.filteredEvents, 0);
      assert.equal(filtered.data.totalEvents, 2);
    } finally {
      await session.dispose();
    }
  });
});
