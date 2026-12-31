/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import assert from 'node:assert';
import {access, mkdtemp, readFile, rm} from 'node:fs/promises';
import {createServer, type Server} from 'node:http';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {after, before, describe, it} from 'node:test';

import {chromium, type Browser, type Page} from 'patchright';

import {BrowserTargetInspector} from '../../src/modules/browser/BrowserTargetInspector.js';
import {ServiceWorkerHistory} from '../../src/modules/browser/ServiceWorkerHistory.js';
import {ServiceWorkerMonitor} from '../../src/modules/browser/ServiceWorkerMonitor.js';
import {ensureManifest, getManifestMeta} from '../../src/tools/ToolManifest.js';
import {ToolExecutor} from '../../src/worker/ToolExecutor.js';
import {startIsolatedBrowserSession} from '../e2e/helpers/browserFixture.js';
import {runCli, runCliJson} from '../e2e/helpers/cliRunner.js';
import {createTestExtensionDir} from '../e2e/helpers/extensionFixture.js';
import {createConnectedSession} from '../unit/helpers/fakeBrowserFixtures.js';

const runBrowserTests = process.env.RUN_BROWSER_TESTS === 'true';
const fixtureRoot = path.resolve('tests/fixtures/browser-targets');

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

describe(
  'BrowserTargetInspector Chromium integration',
  {skip: !runBrowserTests},
  () => {
    let server: Server;
    let browser: Browser;
    let page: Page;
    let inspector: BrowserTargetInspector;
    let fixtureUrl: string;

    before(async () => {
      const fixture = await startFixtureServer();
      server = fixture.server;
      fixtureUrl = fixture.url;
      browser = await chromium.launch({
        headless: true,
        executablePath: await resolveChromeExecutable(),
      });
      page = await browser.newPage();
      await page.goto(fixture.url);
      await page.evaluate(async () => {
        const targetWindow = window as typeof window & {
          workerReady: Promise<void>;
          blobWorkerReady: Promise<void>;
          sharedWorkerReady: Promise<void>;
          serviceWorkerReady: Promise<void>;
        };
        await Promise.all([
          targetWindow.workerReady,
          targetWindow.blobWorkerReady,
          targetWindow.sharedWorkerReady,
          targetWindow.serviceWorkerReady,
        ]);
      });
      inspector = new BrowserTargetInspector(() => browser);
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
    });

    it('dumps pre-existing ordinary, blob, shared, and service worker scripts', async () => {
      const targets = await inspector.listTargets();
      for (const type of ['worker', 'shared_worker', 'service_worker']) {
        assert.ok(
          targets.some(target => target.type === type),
          `missing ${type}`,
        );
      }

      const markerByType: Record<string, string> = {
        worker: '__ordinaryWorkerMarker',
        shared_worker: '__sharedWorkerMarker',
        service_worker: '__serviceWorkerMarker',
      };
      for (const [type, marker] of Object.entries(markerByType)) {
        const expectedUrl =
          type === 'worker'
            ? `${fixtureUrl}/worker.js`
            : type === 'shared_worker'
              ? `${fixtureUrl}/shared-worker.js`
              : `${fixtureUrl}/service-worker.js`;
        const target = targets.find(
          item => item.type === type && item.url === expectedUrl,
        );
        assert.ok(target);
        const dump = await inspector.dumpScripts(target.targetId);
        assert.ok(
          dump.scripts.some(script => script.content.includes(marker)),
          `${type} marker missing; urls=${dump.scripts.map(script => script.url).join(',')}; failures=${dump.failures.map(failure => failure.reason).join(',')}`,
        );
        if (type === 'worker') {
          assert.ok(
            dump.scripts.some(script =>
              script.content.includes('__nestedWorkerMarker'),
            ),
          );
        }
      }

      const blobTarget = targets.find(
        target => target.type === 'worker' && target.url.startsWith('blob:'),
      );
      assert.ok(blobTarget);
      const blobDump = await inspector.dumpScripts(blobTarget.targetId);
      assert.ok(
        blobDump.scripts.some(script =>
          script.content.includes('__blobWorkerMarker'),
        ),
      );
      assert.ok(
        blobDump.scripts.some(
          script =>
            script.url.startsWith('blob:') ||
            script.url.startsWith('target://'),
        ),
      );
    });

    it('uses a fresh temporary attachment after each completed dump', async () => {
      const target = (await inspector.listTargets()).find(
        item => item.type === 'worker' && !item.url.startsWith('blob:'),
      );
      assert.ok(target);
      assert.notStrictEqual(
        await inspector.dumpScripts(target.targetId),
        await inspector.dumpScripts(target.targetId),
      );
    });

    it('collects a pre-existing MV3 extension without an open page', async t => {
      const directory = await mkdtemp(path.join(tmpdir(), 'browsercli-mv3-'));
      const extension = createTestExtensionDir(directory);
      const context = await chromium.launchPersistentContext('', {
        executablePath: await resolveChromeExecutable(),
        headless: true,
        args: [
          '--disable-extensions-except=' + extension,
          '--load-extension=' + extension,
        ],
      });
      t.after(async () => {
        await context.close();
        await rm(directory, {recursive: true, force: true});
      });
      const matches = (worker: {url(): string}) =>
        worker.url().endsWith('/bg.js');
      const worker =
        context.serviceWorkers().find(matches) ??
        (await context.waitForEvent('serviceworker', {
          predicate: matches,
          timeout: 5000,
        }));
      await Promise.all(context.pages().map(tab => tab.close()));
      const history = new ServiceWorkerHistory();
      const monitor = new ServiceWorkerMonitor(context, history);
      t.after(() => monitor.dispose());
      const registration = (await monitor.list()).find(
        w => w.scriptURL === worker.url(),
      );
      assert.ok(registration);
      await worker.evaluate(() => console.log('extension event'));
      const {messages} = history.messages(registration.serviceWorkerId, {});
      assert.equal(
        messages.filter(m => m.message === 'extension event').length,
        1,
      );
    });

    it('keeps history across worker restarts, distinguishes re-registration and releases subscriptions', async t => {
      const history = new ServiceWorkerHistory();
      const monitor = new ServiceWorkerMonitor(page.context(), history);
      t.after(() => monitor.dispose());
      const session = await page.context().newCDPSession(page);
      t.after(() => session.detach());
      await session.send('ServiceWorker.enable');
      const worker = (await monitor.list()).find(
        w => w.scopeURL === fixtureUrl + '/',
      );
      assert.ok(worker);
      const current = async () =>
        (await monitor.list()).find(
          w => w.serviceWorkerId === worker.serviceWorkerId,
        );
      const [instance] = worker.instances;
      assert.equal(worker.scopeURL, fixtureUrl + '/');
      const waitFor = async (condition: () => Promise<boolean>) => {
        const deadline = Date.now() + 5000;
        while (!(await condition())) {
          assert.ok(Date.now() < deadline, 'worker event timed out');
          await new Promise(resolve => setTimeout(resolve, 25));
        }
      };
      const send = async (value: string) => {
        await page.evaluate(
          async tag =>
            (
              await navigator.serviceWorker.getRegistration()
            ).active.postMessage(tag),
          value,
        );
        await waitFor(
          async () =>
            history.requests(worker.serviceWorkerId, {
              urlFilter: 'from=' + value,
            }).total === 1,
        );
      };
      await send('before');
      await session.send('ServiceWorker.stopWorker', {
        versionId: instance.versionId,
      });
      await waitFor(async () => !(await current()).instances.length);
      await session.send('ServiceWorker.startWorker', {
        scopeURL: worker.scopeURL,
      });
      await waitFor(async () => Boolean((await current()).instances.length));
      await send('after');
      const {requests} = history.requests(worker.serviceWorkerId, {});
      assert.equal(requests.length, 2);
      assert.notEqual(requests[0].runId, requests[1].runId);
      // A scope without controlled clients can finish unregistering immediately.
      const scopeURL = fixtureUrl + '/other/';
      const register = () =>
        page.evaluate(async scope => {
          await navigator.serviceWorker.register('/service-worker.js', {scope});
        }, scopeURL);
      await register();
      const other = async () =>
        (await monitor.list()).find(
          w => w.scopeURL === scopeURL && !w.unregistered,
        );
      await waitFor(async () => Boolean(await other()));
      const previous = await other();
      assert.notEqual(previous.serviceWorkerId, worker.serviceWorkerId);
      await page.evaluate(
        async scope =>
          (await navigator.serviceWorker.getRegistration(scope)).unregister(),
        scopeURL,
      );
      await waitFor(async () => !(await other()));
      await register();
      await waitFor(async () => Boolean(await other()));
      assert.notEqual(
        (await other()).serviceWorkerId,
        previous.serviceWorkerId,
      );
      monitor.dispose();
      assert.deepEqual(await monitor.list(), []);
      assert.equal(history.requests(worker.serviceWorkerId, {}).total, 0);
    });

    it('queries a pre-existing registration after the last page closes and expires it on context close', async t => {
      const context = await browser.newContext();
      t.after(() => context.close());
      const client = await context.newPage();
      await client.goto(fixtureUrl);
      await client.evaluate(() => window['serviceWorkerReady']);
      const {session} = await createConnectedSession({browser, context});
      t.after(() => session.dispose());
      const worker = (await session.listServiceWorkers()).find(
        w => w.scopeURL === fixtureUrl + '/',
      );
      assert.ok(worker);
      await client.close();
      await session.syncPages();
      await ensureManifest();
      const executor = new ToolExecutor({session});
      const query = () =>
        executor.execute(getManifestMeta('list_console_messages'), {
          serviceWorkerId: worker.serviceWorkerId,
        });
      assert.equal(session.getSelectedBrowserPage(), null);
      assert.equal(
        ((await query()) as {structuredContent: {success: boolean}})
          .structuredContent.success,
        true,
      );
      await context.close();
      await assert.rejects(query(), {code: 'NOT_FOUND'});
    });

    it('routes CLI network and console queries to the requested registration only', async t => {
      const fixture = await startIsolatedBrowserSession('worker-history', {
        initialUrl: fixtureUrl,
        profile: 'full',
      });
      t.after(() => fixture.stop());
      const invoke = async <T>(...args: string[]): Promise<T> => {
        const result = await runCliJson(args, fixture.envCtx);
        return (result.json as {structuredContent: {data: T}}).structuredContent
          .data;
      };
      await invoke(
        'new_page',
        '--url',
        fixtureUrl,
        '--isolatedContext',
        'second',
      );
      const {serviceWorkers: allWorkers, selectedPageId} = await invoke<{
        serviceWorkers: Awaited<ReturnType<ServiceWorkerMonitor['list']>>;
        selectedPageId: string;
      }>('list_pages');
      const serviceWorkers = allWorkers.filter(
        worker => worker.scopeURL === fixtureUrl + '/',
      );
      assert.equal(serviceWorkers.length, 2);
      const {targets} = await invoke<{
        targets: Array<{targetId: string; serviceWorkerId?: string}>;
      }>('list_targets');
      for (const worker of serviceWorkers) {
        assert.ok(
          targets.some(
            target =>
              target.targetId === worker.instances[0].targetId &&
              target.serviceWorkerId === worker.serviceWorkerId,
          ),
        );
      }
      await invoke(
        'evaluate_script',
        "async () => (await navigator.serviceWorker.getRegistration()).active.postMessage('cli')",
      );
      const lists = await Promise.all(
        serviceWorkers.map(worker =>
          invoke<ReturnType<ServiceWorkerHistory['requests']>>(
            'call',
            'list_network_requests',
            '--serviceWorkerId',
            worker.serviceWorkerId,
            '--urlFilter',
            'from=cli',
          ),
        ),
      );
      assert.deepEqual(lists.map(list => list.total).sort(), [0, 1]);
      const hit = lists.find(list => list.total === 1);
      const selector = ['--serviceWorkerId', hit.serviceWorkerId];
      const request = await invoke<ReturnType<ServiceWorkerHistory['request']>>(
        'get_network_request',
        '--reqid',
        String(hit.requests[0].reqid),
        ...selector,
      );
      assert.equal(request.statusCode, 200);
      assert.equal(request.stackAvailable, true);
      const {messages} = await invoke<
        ReturnType<ServiceWorkerHistory['messages']>
      >('list_console_messages', ...selector);
      assert.equal(
        messages.filter(m => m.message === 'worker request cli').length,
        1,
      );
      const exception = messages.find(m => m.exception);
      const detail = await invoke<{
        message: string;
        stack: {callFrames: unknown[]};
      }>(
        'get_console_message',
        '--msgid',
        String(exception.msgid),
        ...selector,
      );
      assert.match(detail.message, /worker fixture exception/);
      assert.ok(detail.stack.callFrames.length);
      const conflict = await runCli(
        [
          'list_console_messages',
          ...selector,
          '--pageId',
          selectedPageId,
          '--json',
        ],
        fixture.envCtx,
      );
      assert.equal(conflict.status, 1);
      assert.equal(JSON.parse(conflict.stderr).error.code, 'VALIDATION');
    });
  },
);
