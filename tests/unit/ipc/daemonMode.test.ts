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
import {
  seedConfig,
  startDaemonConfigWatcher,
} from '../../../src/worker/daemonMain.js';

describe('buildDaemonArgPlan', () => {
  it('consumes daemon-only tokens and keeps the rest for SessionConfig', () => {
    assert.deepEqual(
      buildDaemonArgPlan([
        '--daemon',
        '--session',
        'proj-a',
        '--no-console',
        '--browsercli-daemon',
      ]),
      {
        daemon: true,
        browsercliDaemon: true,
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
});
