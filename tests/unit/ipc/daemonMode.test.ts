/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {describe, it} from 'node:test';

import {buildDaemonArgPlan} from '../../../src/ipc/daemonArgs.js';
import {subscribeToolInvokeEvents} from '../../../src/ipc/daemonSessionHost.js';
import {STATIC_TOOL_HANDLERS} from '../../../src/tools/generated-tools-index.js';
import type {ToolMeta} from '../../../src/tools/ToolManifest.js';
import {ErrorCodes, ToolError} from '../../../src/utils/errors.js';
import {
  seedConfig,
  startDaemonConfigWatcher,
} from '../../../src/worker/daemonMain.js';
import {SessionContext} from '../../../src/worker/SessionContext.js';
import {ToolExecutor} from '../../../src/worker/ToolExecutor.js';
import {
  defineToolFixture,
  throwingFixture,
} from '../worker/fixtures/toolAdapterFixtures.js';

describe('buildDaemonArgPlan', () => {
  it('consumes daemon-only tokens and keeps the rest for SessionConfig', () => {
    assert.deepEqual(
      buildDaemonArgPlan([
        '--daemon',
        '--session',
        'proj-a',
        '--no-console',
        '--browsercli-daemon',
        '--browser-connect-via-ipc',
      ]),
      {
        daemon: true,
        browsercliDaemon: true,
        browserConnectViaIpc: true,
        session: 'proj-a',
        noConsole: true,
        consolePort: undefined,
        spawnFlags: [],
      },
    );
  });

  it('accepts --session=x and --console-port=x; non-daemon argv returns daemon:false', () => {
    assert.deepEqual(buildDaemonArgPlan(['--daemon', '--session=x']), {
      daemon: true,
      browsercliDaemon: false,
      browserConnectViaIpc: false,
      session: 'x',
      noConsole: false,
      consolePort: undefined,
      spawnFlags: [],
    });
    assert.deepEqual(
      buildDaemonArgPlan(['--headless', '--console-port=9000']),
      {
        daemon: false,
        browsercliDaemon: false,
        browserConnectViaIpc: false,
        session: 'default',
        noConsole: false,
        consolePort: 9000,
        spawnFlags: ['--headless'],
      },
    );
  });

  it('falls back to BROWSERCLI_SESSION env then default', () => {
    process.env.BROWSERCLI_SESSION = 'e1';
    try {
      assert.equal(buildDaemonArgPlan(['--daemon']).session, 'e1');
    } finally {
      delete process.env.BROWSERCLI_SESSION;
    }
    assert.equal(buildDaemonArgPlan(['--daemon']).session, 'default');
  });

  it('routes all non-daemon flags including --minimal-stealth into spawnFlags untouched', () => {
    const plan = buildDaemonArgPlan([
      '--daemon',
      '--console-port=9100',
      '--cloak',
      '--unknown-flag',
      '--minimal-stealth',
    ]);
    assert.equal(plan.consolePort, 9100);
    assert.deepEqual(plan.spawnFlags, [
      '--cloak',
      '--unknown-flag',
      '--minimal-stealth',
    ]);
  });

  it('supports space-separated --console-port value', () => {
    const plan = buildDaemonArgPlan(['--daemon', '--console-port', '9200']);
    assert.equal(plan.consolePort, 9200);
    assert.deepEqual(plan.spawnFlags, []);
  });
});

describe('seedConfig priority & hot-reload', () => {
  it('explicit CLI spawnFlags override env vars and user config in BrowserManagerConfig', () => {
    const plan = buildDaemonArgPlan([
      '--daemon',
      '--browserUrl=http://127.0.0.1:9555',
      '--headless',
      '--no-minimal-stealth',
    ]);

    const sessionConfig = seedConfig(plan, {
      env: {
        BROWSERCLI_NO_CONFIG_DISCOVERY: 'true',
        BROWSER_URL: 'http://127.0.0.1:9222',
        BROWSER_HEADLESS: 'false',
        BROWSER_MINIMAL_STEALTH: 'true',
      },
    });

    assert.equal(sessionConfig.resolved.browserUrl, 'http://127.0.0.1:9555');
    assert.equal(sessionConfig.resolved.headless, true);
    assert.equal(sessionConfig.resolved.minimalStealth, false);

    const bm = sessionConfig.toBrowserManagerConfig();
    assert.equal(bm.browserURL, 'http://127.0.0.1:9555');
    assert.equal(bm.headless, true);
    assert.equal(bm.minimalStealth, false);
  });

  it('loads explicit --config file (including CLI keys) and hot-reloads reloadable options with --watch-config', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'bcli-daemon-cfg-'));
    const configPath = path.join(tmpDir, 'custom.config.json');
    writeFileSync(
      configPath,
      JSON.stringify({
        workerEntry: '/custom/worker.js',
        outputFormat: 'json',
        screenshotFormat: 'png',
        redactNetworkHeaders: false,
      }),
      'utf-8',
    );

    const plan = buildDaemonArgPlan([
      '--daemon',
      `--config=${configPath}`,
      '--watch-config',
      '--screenshot-format=jpeg',
    ]);

    const sessionConfig = seedConfig(plan, {env: {}});
    assert.equal(sessionConfig.configPath, path.resolve(configPath));
    assert.equal(sessionConfig.resolved.screenshotFormat, 'jpeg');
    assert.equal(sessionConfig.resolved.redactNetworkHeaders, false);
    assert.equal(sessionConfig.resolved.outputFormat, 'json');

    const watcher = startDaemonConfigWatcher(sessionConfig);
    assert.ok(watcher);
    try {
      writeFileSync(
        configPath,
        JSON.stringify({
          workerEntry: '/custom/worker.js',
          outputFormat: 'toon',
          screenshotFormat: 'webp',
          redactNetworkHeaders: true,
        }),
        'utf-8',
      );

      const deadline = Date.now() + 4000;
      while (!sessionConfig.resolved.redactNetworkHeaders) {
        if (Date.now() >= deadline) {
          throw new Error('Timed out waiting for daemon config hot-reload');
        }
        await new Promise(resolve => setTimeout(resolve, 30));
      }

      // CLI override (--screenshot-format=jpeg) survives hot-reload; file-only reloadable options update
      assert.equal(sessionConfig.resolved.screenshotFormat, 'jpeg');
      assert.equal(sessionConfig.resolved.redactNetworkHeaders, true);
      assert.equal(sessionConfig.resolved.outputFormat, 'toon');
    } finally {
      watcher.dispose();
      rmSync(tmpDir, {recursive: true, force: true});
    }
  });

  it('invokes onReload callback on valid outputMaxSize/idleTimeoutMs transitions (0 <-> >0) and skips invalid reloads', async () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'bcli-daemon-reload-'));
    const configPath = path.join(tmpDir, 'reload.config.json');
    writeFileSync(
      configPath,
      JSON.stringify({
        outputMaxSize: 50_000,
        idleTimeoutMs: 10_000,
      }),
      'utf-8',
    );

    const plan = buildDaemonArgPlan([
      '--daemon',
      `--config=${configPath}`,
      '--watch-config',
    ]);
    const sessionConfig = seedConfig(plan, {env: {}});
    const reloadedSnapshots: Array<{
      outputMaxSize: number | undefined;
      idleTimeoutMs: number | undefined;
    }> = [];

    const watcher = startDaemonConfigWatcher(sessionConfig, {
      onReload: cfg => {
        reloadedSnapshots.push({
          outputMaxSize: cfg.resolved.outputMaxSize,
          idleTimeoutMs: cfg.resolved.idleTimeoutMs,
        });
      },
    });
    assert.ok(watcher);
    try {
      // Transition >0 -> 0
      writeFileSync(
        configPath,
        JSON.stringify({outputMaxSize: 0, idleTimeoutMs: 0}),
        'utf-8',
      );
      const deadline1 = Date.now() + 4000;
      while (reloadedSnapshots.length < 1) {
        if (Date.now() >= deadline1) {
          throw new Error('Timed out waiting for >0 -> 0 reload callback');
        }
        await new Promise(resolve => setTimeout(resolve, 30));
      }
      assert.deepEqual(reloadedSnapshots[0], {
        outputMaxSize: 0,
        idleTimeoutMs: 0,
      });
      assert.equal(
        sessionConfig.toToolResultRecordingConfig().outputMaxSize,
        0,
      );

      // Invalid reload should be rejected and must not fire onReload
      writeFileSync(
        configPath,
        JSON.stringify({outputMaxSize: -1, idleTimeoutMs: -5}),
        'utf-8',
      );
      await new Promise(resolve => setTimeout(resolve, 300));
      assert.equal(reloadedSnapshots.length, 1);
      assert.equal(sessionConfig.resolved.idleTimeoutMs, 0);

      // Transition 0 -> >0
      writeFileSync(
        configPath,
        JSON.stringify({outputMaxSize: 8192, idleTimeoutMs: 45_000}),
        'utf-8',
      );
      const deadline2 = Date.now() + 4000;
      while (reloadedSnapshots.length < 2) {
        if (Date.now() >= deadline2) {
          throw new Error('Timed out waiting for 0 -> >0 reload callback');
        }
        await new Promise(resolve => setTimeout(resolve, 30));
      }
      assert.deepEqual(reloadedSnapshots[1], {
        outputMaxSize: 8192,
        idleTimeoutMs: 45_000,
      });
      assert.equal(
        sessionConfig.toToolResultRecordingConfig().outputMaxSize,
        8192,
      );
    } finally {
      watcher.dispose();
      rmSync(tmpDir, {recursive: true, force: true});
    }
  });
});

describe('subscribeToolInvokeEvents', () => {
  it('bridges tool:called and tool:error into ToolInvokeEvent and respects unsubscribe', async () => {
    const fixtureModulePath = './fixtures/toolAdapterFixtures.js';
    const staticHandlers = {
      ...STATIC_TOOL_HANDLERS,
      [`${fixtureModulePath}:defineToolFixture`]: defineToolFixture,
      [`${fixtureModulePath}:throwingFixture`]: throwingFixture,
    };
    const makeFixtureMeta = (name: string, handlerName: string): ToolMeta =>
      ({
        name,
        description: '',
        argSpecs: {},
        modulePath: fixtureModulePath,
        handlerName,
      }) as ToolMeta;

    const session = new SessionContext();
    session.setPages([{mainFrame: () => ({}), isClosed: () => false} as never]);
    const executor = new ToolExecutor({session, staticHandlers});
    const events: Array<{
      traceId: string;
      toolName: string;
      phase: 'end';
      ts: number;
      durationMs?: number;
      success: boolean;
      error?: {code: string; message: string};
    }> = [];
    const unsubscribe = subscribeToolInvokeEvents(session.eventBus, event => {
      events.push(event);
    });

    const successMeta = makeFixtureMeta(
      'define_tool_fixture',
      'defineToolFixture',
    );
    await executor.execute(successMeta, {value: 'ok'});

    const failureMeta = makeFixtureMeta('throwing_fixture', 'throwingFixture');
    await assert.rejects(
      executor.execute(failureMeta, {}),
      (error: unknown) =>
        error instanceof ToolError && error.code === ErrorCodes.RUNTIME,
    );

    assert.equal(events.length, 2);

    const success = events[0]!;
    assert.equal(success.toolName, 'define_tool_fixture');
    assert.equal(success.phase, 'end');
    assert.equal(success.success, true);
    assert.match(success.traceId, /^tr_/);
    assert.equal(typeof success.durationMs, 'number');
    assert.equal(success.error, undefined);

    const failure = events[1]!;
    assert.equal(failure.toolName, 'throwing_fixture');
    assert.equal(failure.phase, 'end');
    assert.equal(failure.success, false);
    assert.match(failure.traceId, /^tr_/);
    assert.deepEqual(failure.error, {
      code: ErrorCodes.RUNTIME,
      message: 'fixture failure',
    });

    unsubscribe();
    await executor.execute(successMeta, {value: 'after-unsub'});
    assert.equal(events.length, 2);
  });
});
