/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import assert from 'node:assert';
import {createWriteStream} from 'node:fs';
import fs from 'node:fs';
import http from 'node:http';
import type {AddressInfo} from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {afterEach, beforeEach, describe, it} from 'node:test';

import {chromium, firefox} from 'patchright';

import {
  normalizeBrowserConnectPatch,
  parseConfigFileContent,
  SessionConfig,
} from '../../../src/config/SessionConfig.js';
import {BrowserManager, launch} from '../../../src/modules/browser/index.js';
import {
  StealthScripts2025,
  type StealthReport,
} from '../../../src/modules/stealth/StealthScripts2025.js';

interface ResettableStealthScripts {
  injectAll: typeof StealthScripts2025.injectAll;
}

interface ProcessLike {
  stderr: {pipe(destination: unknown): void};
  stdout: {pipe(destination: unknown): void};
}

interface PageLike {
  resize(): Promise<void>;
}

interface BrowserLike {
  connected: boolean;
  isConnected?(): boolean;
  process?(): ProcessLike;
  pages(): Promise<unknown[]>;
  contexts(): Array<{
    pages(): unknown[];
    on?: (event: string, handler: unknown) => void;
  }>;
  version(): string;
  on(event: string, handler: unknown): void;
  close(): Promise<void>;
}

interface BrowserManagerLike {
  browser?: BrowserLike;
  connectToRemoteBrowser(): Promise<BrowserLike>;
  launchBrowser(): Promise<BrowserLike>;
}

type TargetCreatedHandler = (target: {
  type(): string;
  page(): Promise<{id: string}>;
}) => Promise<void>;

function makeStealthReport(preset: string): StealthReport {
  return {
    preset,
    injectedFeatures: ['mockChrome'],
    skippedFeatures: [],
    userAgent: 'mock-agent',
    platform: 'mock-platform',
  };
}

describe('browser.ts mocked', () => {
  let originalLaunch: typeof chromium.launch;
  let originalConnect: typeof chromium.connectOverCDP;
  let originalInjectAll: typeof StealthScripts2025.injectAll;

  beforeEach(async () => {
    await Promise.resolve();
    originalLaunch = chromium.launch;
    originalConnect = chromium.connectOverCDP;
    originalInjectAll = StealthScripts2025.injectAll;
  });

  afterEach(async () => {
    chromium.launch = originalLaunch;
    chromium.connectOverCDP = originalConnect;
    (StealthScripts2025 as unknown as ResettableStealthScripts).injectAll =
      originalInjectAll;
    try {
      const manager = new BrowserManager({
        headless: true,
        isolated: true,
      });
      await manager.close();
    } catch {
      // no-op
    }
    await Promise.resolve();
  });

  it('launch() passes options, resizes viewport and handles already running error', async () => {
    let launchArgs: Record<string, unknown> | null = null;
    let resized = 0;
    const fakeBrowser: BrowserLike = {
      connected: true,
      process: () => ({
        stderr: {pipe: () => undefined},
        stdout: {pipe: () => undefined},
      }),
      pages: async () => [
        {
          resize: async () => {
            resized += 1;
          },
        } satisfies PageLike,
      ],
      contexts: () => [
        {
          pages: () => [
            {
              setViewportSize: async () => {
                resized += 1;
              },
            },
          ],
        },
      ],
      version: () => 'Chrome/144.0.0.0',
      on: () => undefined,
      close: async () => undefined,
    };

    chromium.launch = async opts => {
      launchArgs = (opts ?? {}) as Record<string, unknown>;
      return fakeBrowser as unknown as Awaited<
        ReturnType<typeof chromium.launch>
      >;
    };

    const out = await launch({
      headless: true,
      isolated: true,
      devtools: true,
      args: ['--x-test'],
      viewport: {width: 800, height: 600},
      logFile: createWriteStream('/tmp/js-reverse-mcp-browser-mocked.log'),
    });

    assert.strictEqual(
      out,
      fakeBrowser as unknown as Awaited<ReturnType<typeof chromium.launch>>,
    );
    assert.ok(launchArgs);
    assert.strictEqual(Array.isArray((launchArgs ?? {})['args']), true);
    assert.strictEqual(resized, 1);

    chromium.launch = async () => {
      throw new Error('The browser is already running');
    };
    await assert.rejects(async () => {
      await launch({
        headless: false,
        isolated: false,
        devtools: false,
        userDataDir: '/tmp/browser-profile',
      });
    }, /Use --isolated/);
  });

  it('connectToRemoteBrowser handles success and failure', async t => {
    const manager = new BrowserManager({
      remoteDebuggingUrl: 'ws://127.0.0.1:9222/devtools/browser/test',
      wsHeaders: {Authorization: 'x'},
      isolated: true,
      headless: true,
    });

    t.after(() => manager.close());
    const browser: BrowserLike = {
      connected: true,
      isConnected: () => true,
      on: () => undefined,
      pages: async () => [],
      contexts: () => [{pages: () => []}],
      version: () => 'Chrome/144.0.0.0',
      close: async () => undefined,
    };
    chromium.connectOverCDP = async () =>
      browser as unknown as Awaited<ReturnType<typeof chromium.connectOverCDP>>;

    const connected = await (
      manager as unknown as BrowserManagerLike
    ).connectToRemoteBrowser();
    assert.strictEqual(connected, browser);

    chromium.connectOverCDP = async () => {
      throw new Error('refused');
    };
    await assert.rejects(async () => {
      await (manager as unknown as BrowserManagerLike).connectToRemoteBrowser();
    }, /Failed to connect to remote browser: refused/);
  });

  it('starts crash recovery when the remote socket closes during handler registration', async () => {
    const manager = new BrowserManager({
      wsEndpoint: 'ws://127.0.0.1:9222/devtools/browser/test',
      isolated: true,
      headless: true,
    }) as unknown as BrowserManagerLike & {
      handleBrowserCrash(): Promise<void>;
    };
    let crashCount = 0;
    manager.handleBrowserCrash = async () => {
      crashCount += 1;
    };

    const browser: BrowserLike = {
      connected: true,
      on: (event, handler) => {
        if (event === 'disconnected') (handler as () => void)();
      },
      pages: async () => [],
      contexts: () => [{pages: () => []}],
      version: () => 'Chrome/144.0.0.0',
      close: async () => undefined,
    };
    chromium.connectOverCDP = async () =>
      browser as unknown as Awaited<ReturnType<typeof chromium.connectOverCDP>>;

    await manager.connectToRemoteBrowser();
    assert.strictEqual(crashCount, 1);
    await (manager as unknown as BrowserManager).close();
  });

  it('connectToRemoteBrowser creates an isolated context when newContext is available', async t => {
    const manager = new BrowserManager({
      wsEndpoint: 'ws://127.0.0.1:9222/devtools/browser/test',
      isolated: true,
      headless: true,
    });

    t.after(() => manager.close());
    const defaultContext = {pages: () => [], tag: 'default'};
    const isolatedContext = {pages: () => [], tag: 'isolated'};
    let newContextCalls = 0;
    const browser = {
      connected: true,
      on: () => undefined,
      pages: async () => [],
      contexts: () => [defaultContext],
      newContext: async () => {
        newContextCalls += 1;
        return isolatedContext;
      },
      version: () => 'Chrome/144.0.0.0',
      close: async () => undefined,
    };
    chromium.connectOverCDP = async () =>
      browser as unknown as Awaited<ReturnType<typeof chromium.connectOverCDP>>;

    await (manager as unknown as BrowserManagerLike).connectToRemoteBrowser();

    assert.strictEqual(newContextCalls, 1);
    assert.strictEqual(manager.getContext(), isolatedContext as never);
  });

  it('launchBrowser handles success path and failure wrapping', async () => {
    const manager = new BrowserManager({
      isolated: true,
      headless: true,
      devtools: false,
      args: ['--a'],
    });

    const browser: BrowserLike = {
      connected: true,
      isConnected: () => true,
      on: () => undefined,
      pages: async () => [],
      contexts: () => [{pages: () => []}],
      version: () => 'Chrome/144.0.0.0',
      close: async () => undefined,
    };
    chromium.launch = async () =>
      browser as unknown as Awaited<ReturnType<typeof chromium.launch>>;
    const launched = await (
      manager as unknown as BrowserManagerLike
    ).launchBrowser();
    assert.strictEqual(launched, browser);
    assert.strictEqual(manager.isConnected(), true);

    chromium.launch = async () => {
      throw new Error('failed to spawn');
    };
    await assert.rejects(async () => {
      await (manager as unknown as BrowserManagerLike).launchBrowser();
    }, /Failed to launch browser: failed to spawn/);
  });

  it('routes moz-firefox channel to firefox.launch without Chromium-only args', async () => {
    await Promise.resolve();
    const manager = new BrowserManager({
      channel: 'moz-firefox',
      isolated: true,
      headless: true,
      devtools: true,
      useStealthScripts: true,
      args: ['--user-flag'],
    });

    let firefoxArgs: Record<string, unknown> | null = null;
    let chromiumCalled = false;
    const originalFirefoxLaunch = firefox.launch;
    const fakeFirefoxBrowser = {
      connected: true,
      on: () => undefined,
      pages: async () => [],
      contexts: () => [
        {
          pages: () => [],
          newPage: async () => ({once: () => undefined, isClosed: () => false}),
        },
      ],
      close: async () => undefined,
      isConnected: () => true,
    };
    firefox.launch = async opts => {
      firefoxArgs = (opts ?? {}) as Record<string, unknown>;
      return fakeFirefoxBrowser as unknown as Awaited<
        ReturnType<typeof firefox.launch>
      >;
    };
    const originalChromiumLaunch = chromium.launch;
    chromium.launch = async () => {
      chromiumCalled = true;
      throw new Error('chromium.launch should not be called for moz-firefox');
    };

    try {
      await (manager as unknown as BrowserManagerLike).launchBrowser();
    } finally {
      firefox.launch = originalFirefoxLaunch;
      chromium.launch = originalChromiumLaunch;
    }

    assert.strictEqual(chromiumCalled, false);
    assert.ok(firefoxArgs, 'firefox.launch should have been invoked');
    assert.strictEqual(
      (firefoxArgs as Record<string, unknown>)['channel'],
      'moz-firefox',
      'Firefox channel must pass through unchanged for prefix dispatch',
    );
    assert.strictEqual(
      'ignoreDefaultArgs' in (firefoxArgs as Record<string, unknown>),
      false,
      'ignoreDefaultArgs is Chromium-only and must not be sent to firefox.launch',
    );
    const passedArgs = (firefoxArgs as Record<string, unknown>)[
      'args'
    ] as string[];
    assert.ok(Array.isArray(passedArgs));
    assert.ok(
      passedArgs.includes('--user-flag'),
      'user-supplied args must still be forwarded',
    );
    assert.ok(
      !passedArgs.includes('--hide-crash-restore-bubble'),
      'Chromium-only flag must not leak into Firefox launch args',
    );
    assert.ok(
      !passedArgs.includes('--auto-open-devtools-for-tabs'),
      'devtools flag is Chromium-only',
    );
  });

  it('normalizes Chrome aliases across SessionConfig inputs and passes bidi channels to chromium.launch', async () => {
    let launchChannel: string | undefined;
    const fakeChromiumBrowser = {
      connected: true,
      on: () => undefined,
      pages: async () => [],
      contexts: () => [{pages: () => []}],
      close: async () => undefined,
      isConnected: () => true,
    };
    chromium.launch = async opts => {
      launchChannel = opts?.channel;
      return fakeChromiumBrowser as unknown as Awaited<
        ReturnType<typeof chromium.launch>
      >;
    };

    for (const [channel, canonical] of [
      ['chrome', 'stable'],
      ['chrome-beta', 'beta'],
      ['chrome-dev', 'dev'],
      ['chrome-canary', 'canary'],
      ['bidi-chrome', 'bidi-chrome'],
    ]) {
      const env = {BROWSERCLI_NO_CONFIG_DISCOVERY: 'true'};
      const patched = SessionConfig.create({env});
      patched
        .previewBrowserPatch(normalizeBrowserConnectPatch({channel}))
        .commit();
      const sources = [
        SessionConfig.fromDaemonPlan(
          {spawnFlags: ['--channel', channel]},
          {env},
        ),
        SessionConfig.create({env: {BROWSER_CHANNEL: channel}}),
        SessionConfig.create({
          env,
          fileArgs: parseConfigFileContent(JSON.stringify({channel}), {
            strict: true,
          }),
        }),
        SessionConfig.create({
          env,
          fileArgs: parseConfigFileContent(
            JSON.stringify({browser: {channel}}),
          ),
        }),
        patched,
      ];
      for (const source of sources) {
        const config = source.toBrowserManagerConfig();
        assert.strictEqual(config.channel, canonical);
        const manager = new BrowserManager({...config, isolated: true});
        launchChannel = undefined;
        try {
          await manager.ensureBrowser();
          assert.strictEqual(launchChannel, channel);
        } finally {
          await manager.close();
        }
      }
    }
  });

  it('injectStealth supports duplicate skip and targetcreated injection', async () => {
    const manager = new BrowserManager({
      headless: true,
      isolated: true,
    });
    let createdHandler: TargetCreatedHandler | null = null;
    const browser: BrowserLike = {
      connected: true,
      isConnected: () => true,
      pages: async () => [{id: 'a'}],
      contexts: () => [
        {
          pages: () => [{id: 'a'}],
          on: (event: string, handler: unknown) => {
            if (event === 'page') {
              createdHandler = (async (target: {
                type(): string;
                page(): Promise<{id: string}>;
              }) => {
                const p = await target.page();
                await (handler as (p: {id: string}) => Promise<void>)(p);
              }) as TargetCreatedHandler;
            }
          },
        },
      ],
      version: () => 'Chrome/144.0.0.0',
      on: (event: string, handler: unknown) => {
        if (event === 'targetcreated') {
          createdHandler = handler as TargetCreatedHandler;
        }
      },
      close: async () => undefined,
    };
    (manager as unknown as BrowserManagerLike).browser = browser;

    let injectCount = 0;
    (StealthScripts2025 as unknown as ResettableStealthScripts).injectAll =
      async () => {
        injectCount += 1;
        return makeStealthReport('windows-chrome');
      };

    await manager.injectStealth('windows-chrome');
    assert.strictEqual(injectCount, 1);

    await manager.injectStealth();
    assert.strictEqual(injectCount, 1);

    if (!createdHandler) {
      throw new Error('expected targetcreated handler');
    }
    const targetCreatedHandler: TargetCreatedHandler = createdHandler;
    await targetCreatedHandler({
      type: () => 'page',
      page: async () => ({id: 'new-page'}),
    });
    assert.strictEqual(injectCount, 2);
  });

  it('connectToRemoteBrowser reuses a live DevToolsActivePort after HTTP 404', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'browsercli-'));
    const server = http.createServer((_req, res) => {
      res.statusCode = 404;
      res.end();
    });
    await new Promise<void>(resolve =>
      server.listen(0, '127.0.0.1', () => resolve()),
    );
    const port = (server.address() as AddressInfo).port;
    const wsPath = '/devtools/browser/from-file';
    fs.writeFileSync(
      path.join(dir, 'DevToolsActivePort'),
      String(port) + '\n' + wsPath + '\n',
    );
    const manager = new BrowserManager({
      browserURL: 'http://127.0.0.1:' + port,
      userDataDir: dir,
    });
    let captured: string | undefined;
    chromium.connectOverCDP = (async (endpoint: string) => {
      captured = endpoint;
      return {contexts: () => [], on: () => undefined} as never;
    }) as typeof chromium.connectOverCDP;
    try {
      await (manager as unknown as BrowserManagerLike).connectToRemoteBrowser();
      assert.strictEqual(captured, 'ws://127.0.0.1:' + port + wsPath);
    } finally {
      await manager.close();
      await new Promise<void>(resolve => server.close(() => resolve()));
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });

  it('connectToRemoteBrowser preserves a custom HTTP WebSocket endpoint', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'browsercli-'));
    const server = http.createServer((_req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          webSocketDebuggerUrl: 'ws://127.0.0.1:1/devtools/browser/from-http',
        }),
      );
    });
    await new Promise<void>(resolve =>
      server.listen(0, '127.0.0.1', () => resolve()),
    );
    const port = (server.address() as AddressInfo).port;
    const wsPath = '/devtools/browser/from-file';
    fs.writeFileSync(
      path.join(dir, 'DevToolsActivePort'),
      String(port) + '\n' + wsPath + '\n',
    );
    const manager = new BrowserManager({
      browserURL: 'http://127.0.0.1:' + port,
      userDataDir: dir,
    });
    let captured: string | undefined;
    chromium.connectOverCDP = (async (endpoint: string) => {
      captured = endpoint;
      return {contexts: () => [], on: () => undefined} as never;
    }) as typeof chromium.connectOverCDP;
    try {
      await (manager as unknown as BrowserManagerLike).connectToRemoteBrowser();
      assert.strictEqual(
        captured,
        'ws://127.0.0.1:1/devtools/browser/from-http',
      );
    } finally {
      await manager.close();
      await new Promise<void>(resolve => server.close(() => resolve()));
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });

  it('connectToRemoteBrowser falls back from default 9222 to a live active port', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'browsercli-'));
    const server = http.createServer((_req, res) => {
      res.statusCode = 404;
      res.end();
    });
    await new Promise<void>(resolve =>
      server.listen(0, '127.0.0.1', () => resolve()),
    );
    const port = (server.address() as AddressInfo).port;
    const wsPath = '/devtools/browser/from-file';
    fs.writeFileSync(
      path.join(dir, 'DevToolsActivePort'),
      String(port) + '\n' + wsPath + '\n',
    );
    const manager = new BrowserManager({
      browserURL: 'http://127.0.0.1:9222',
      userDataDir: dir,
    });
    let captured: string | undefined;
    chromium.connectOverCDP = (async (endpoint: string) => {
      captured = endpoint;
      return {contexts: () => [], on: () => undefined} as never;
    }) as typeof chromium.connectOverCDP;
    try {
      await (manager as unknown as BrowserManagerLike).connectToRemoteBrowser();
      assert.strictEqual(captured, 'ws://127.0.0.1:' + port + wsPath);
    } finally {
      await manager.close();
      await new Promise<void>(resolve => server.close(() => resolve()));
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });

  it('connectToRemoteBrowser surfaces a 404 hint when no DevToolsActivePort fallback exists', async () => {
    // 反向场景：fetch /json/version 仍 404，但本机没有 DevToolsActivePort 文件。
    // 应当把 404 错误包装成可读的指引，告诉用户改用 --wsEndpoint。
    const originalFetch = globalThis.fetch;
    const originalReadFileSync = fs.readFileSync;
    globalThis.fetch = (async () => {
      throw new TypeError(
        'fetch failed: ... Unexpected status 404 when connecting to http://127.0.0.1:9222/json/version/. This does not look like a DevTools server, try connecting via ws://.',
      );
    }) as unknown as typeof fetch;
    fs.readFileSync = (() => {
      throw Object.assign(new Error('ENOENT'), {code: 'ENOENT'});
    }) as typeof fs.readFileSync;

    try {
      const manager = new BrowserManager({
        browserURL: 'http://127.0.0.1:9222',
        isolated: true,
        headless: true,
      });
      chromium.connectOverCDP = (async () => {
        throw new Error(
          'Unexpected status 404 when connecting to http://127.0.0.1:9222/json/version/. This does not look like a DevTools server, try connecting via ws://.',
        );
      }) as typeof chromium.connectOverCDP;

      await assert.rejects(async () => {
        await (
          manager as unknown as BrowserManagerLike
        ).connectToRemoteBrowser();
      }, /DevTools 端点/);
    } finally {
      globalThis.fetch = originalFetch;
      fs.readFileSync = originalReadFileSync;
    }
  });

  it('connectToRemoteBrowser does not leak uncaughtException listener on failure', async () => {
    // 场景：连接反复失败，不应产生 EventEmitter memory leak
    const beforeListeners = process.listenerCount('uncaughtException');
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new Error('connect ECONNREFUSED 127.0.0.1:9999');
    }) as unknown as typeof fetch;

    try {
      const manager = new BrowserManager({
        browserURL: 'http://127.0.0.1:9999',
        isolated: true,
        headless: true,
      });
      chromium.connectOverCDP = (async () => {
        throw new Error('connect ECONNREFUSED 127.0.0.1:9999');
      }) as typeof chromium.connectOverCDP;

      for (let i = 0; i < 15; i++) {
        await assert.rejects(async () => {
          await (
            manager as unknown as BrowserManagerLike
          ).connectToRemoteBrowser();
        });
        await manager.close();
      }

      const afterListeners = process.listenerCount('uncaughtException');
      assert.strictEqual(afterListeners, beforeListeners);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('does NOT fall back to a stale DevToolsActivePort when the configured port differs', async () => {
    // 回归：配置了 browserURL=127.0.0.1:19222，但本机 DevToolsActivePort 里残留着
    // 一个早已关闭的端口（例如上一次运行留下的 53687）。旧实现在
    // fetch 抛错时无条件回退到该文件，把连接导向死端点，表现为
    // "connect ECONNREFUSED 127.0.0.1:53687" —— 用户配置的端口完全没被使用。
    // 正确行为：端口不一致时不得回退，应回到配置的 browserURL。
    const originalFetch = globalThis.fetch;
    const originalReadFileSync = fs.readFileSync;
    globalThis.fetch = (async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch;
    fs.readFileSync = ((p: fs.PathOrFileDescriptor) => {
      if (String(p).endsWith('DevToolsActivePort')) {
        return ['53687', '/devtools/browser/stale-uuid', ''].join(
          String.fromCharCode(10),
        );
      }
      throw Object.assign(new Error('ENOENT'), {code: 'ENOENT'});
    }) as typeof fs.readFileSync;

    try {
      const manager = new BrowserManager({
        browserURL: 'http://127.0.0.1:19222',
        isolated: true,
        headless: true,
      });

      let capturedEndpoint: string | undefined;
      chromium.connectOverCDP = (async (endpoint: string) => {
        capturedEndpoint = String(endpoint);
        return {
          isConnected: () => true,
          contexts: () => [{pages: () => []}],
          on: () => undefined,
        };
      }) as unknown as typeof chromium.connectOverCDP;

      await (manager as unknown as BrowserManagerLike).connectToRemoteBrowser();

      assert.ok(capturedEndpoint, 'connectOverCDP should have been called');
      assert.ok(
        !capturedEndpoint!.includes('53687'),
        `不得连接残留端口，实际=${capturedEndpoint}`,
      );
      assert.ok(
        capturedEndpoint!.includes('19222'),
        `应使用配置端口，实际=${capturedEndpoint}`,
      );
    } finally {
      globalThis.fetch = originalFetch;
      fs.readFileSync = originalReadFileSync;
    }
  });
});
