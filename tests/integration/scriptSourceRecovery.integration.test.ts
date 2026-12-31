/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert';
import {mkdtempSync, rmSync} from 'node:fs';
import {access, readFile} from 'node:fs/promises';
import {createServer, type Server} from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {after, before, describe, it} from 'node:test';

import {chromium, type Browser, type Page} from 'patchright';

import type {ScriptInfo} from '../../src/modules/debugger/ScriptManager.js';
import {ensureManifest, getManifestMeta} from '../../src/tools/ToolManifest.js';
import {SessionContext} from '../../src/worker/SessionContext.js';
import {ToolExecutor} from '../../src/worker/ToolExecutor.js';

const runBrowserTests = process.env.RUN_BROWSER_TESTS === 'true';
const fixtureRoot = path.resolve('tests/fixtures/script-source-recovery');

async function startFixtureServer(): Promise<{server: Server; url: string}> {
  const server = createServer(async (request, response) => {
    try {
      const pathname = new URL(request.url ?? '/', 'http://localhost').pathname;
      const file = pathname === '/' ? 'index.html' : pathname.slice(1);
      const content = await readFile(path.join(fixtureRoot, file));
      response.writeHead(200, {
        'content-type': file.endsWith('.html')
          ? 'text/html; charset=utf-8'
          : 'text/javascript; charset=utf-8',
      });
      response.end(content);
    } catch {
      response.writeHead(404).end();
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return {server, url: `http://127.0.0.1:${address.port}`};
}

async function resolveChromeExecutable(): Promise<string | undefined> {
  const candidates = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  ].filter((candidate): candidate is string => Boolean(candidate));
  for (const candidate of candidates) {
    try {
      await access(candidate);
      return candidate;
    } catch {
      // Try the next conventional path, then fall back to bundled Chromium.
    }
  }
  return undefined;
}

async function waitFor<T>(
  predicate: () => T | undefined,
  timeoutMs = 5000,
): Promise<T> {
  const start = Date.now();
  for (;;) {
    const result = predicate();
    if (result !== undefined) return result;
    if (Date.now() - start > timeoutMs) {
      throw new Error('timed out waiting for condition');
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

interface ToolResult {
  success: boolean;
  message: string;
  data: {
    scriptId: string;
    sourcePath: string;
    sourceLength: number;
    sha256: string;
    matchedBy?: string;
    staleScriptIdRecovered?: boolean;
    locator?: {
      pageId?: string;
      url: string | null;
      sourceLength: number;
      contentHash: string;
    };
  };
}

describe(
  'script source recovery across reload (Chromium)',
  {skip: !runBrowserTests},
  () => {
    let server: Server;
    let browser: Browser;
    let page: Page;
    let fixtureUrl: string;
    let tmpDir: string;
    let chromiumUnavailable = false;

    before(async () => {
      const fixture = await startFixtureServer();
      server = fixture.server;
      fixtureUrl = fixture.url;
      tmpDir = mkdtempSync(path.join(os.tmpdir(), 'script-recovery-'));
      try {
        browser = await chromium.launch({
          headless: true,
          executablePath: await resolveChromeExecutable(),
        });
        page = await browser.newPage();
      } catch (error) {
        if (process.env.CI) throw error;
        chromiumUnavailable = true;
      }
    });

    after(async () => {
      for (const cleanup of [
        () => page?.close(),
        () => browser?.close(),
        () => new Promise<void>(resolve => server?.close(() => resolve())),
      ]) {
        try {
          await cleanup();
        } catch {
          // Continue the remaining cleanup steps.
        }
      }
      rmSync(tmpDir, {recursive: true, force: true});
    });

    it('recovers the same source by locator after a reload reassigns scriptId', async t => {
      if (chromiumUnavailable || !browser || !page) {
        t.skip('Chromium not available locally');
        return;
      }

      await page.goto(fixtureUrl);

      // 会话 1：挂载真实 DebuggerManager 到页面 CDP session。
      const session = new SessionContext();
      session.setPages([page]);
      session.selectPage(page);
      const pageId = session.getPageId(page);
      const manager = await session
        .getOrCreateBrowserPage(page)
        .ensureDebugger();
      await ensureManifest();
      const executor = new ToolExecutor({session});
      const meta = getManifestMeta('get_script_source')!;
      async function callGetScriptSource(params: Record<string, unknown>) {
        const result = (await executor.execute(meta, {pageId, ...params})) as {
          structuredContent: ToolResult;
        };
        return result.structuredContent;
      }
      const app = await waitFor<ScriptInfo>(() =>
        manager
          .getScripts()
          .find(script => script.url === `${fixtureUrl}/app.js`),
      );

      // 第一次解析：记录 locator 与 sha256。
      const first = await callGetScriptSource({
        scriptId: app.scriptId,
        filePath: path.join(tmpDir, 'first-app.js'),
      });
      assert.equal(first.success, true);
      const locator = first.data.locator;
      assert.ok(locator, '首次解析应返回可复用的 locator');
      assert.equal(locator!.pageId, pageId);
      assert.equal(locator!.contentHash, first.data.sha256);

      // 刷新页面，CDP 会为同一脚本重新分配 scriptId。复用同一个
      // DebuggerManager（同会话）：旧 scriptId 条目仍残留在 getScripts() 中，
      // 与新条目 url + 内容完全一致，必须等待新条目出现。
      await page.reload();
      await waitFor<ScriptInfo>(() =>
        manager
          .getScripts()
          .find(
            script =>
              script.url === `${fixtureUrl}/app.js` &&
              script.scriptId !== app.scriptId,
          ),
      );

      // 用旧 locator（pageId + url + contentHash）恢复脚本，断言 hash 稳定。
      const recovered = await callGetScriptSource({
        locator,
        filePath: path.join(tmpDir, 'recovered-app.js'),
      });
      assert.equal(recovered.success, true);
      assert.equal(recovered.data.sha256, first.data.sha256);
      assert.equal(recovered.data.matchedBy, 'hash');

      // 关键断言：刷新后 scriptId 可以不同，但返回源码 hash 相同。
      assert.notEqual(
        recovered.data.scriptId,
        app.scriptId,
        'reload 后 CDP 应重新分配 scriptId，locator 恢复出新的 scriptId',
      );
    });
  },
);
