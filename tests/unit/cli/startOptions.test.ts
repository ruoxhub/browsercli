/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import yargs from 'yargs';

import {
  buildBrowserConnectOptions,
  hasExplicitBrowserFlags,
  serializeStartFlags,
  START_YARGS_OPTIONS,
} from '../../../src/cli/startOptions.js';
import {validateSessionConfig} from '../../../src/config/schema.js';

describe('startOptions', () => {
  it('serializes only explicit CLI flags without backfilling config.json', () => {
    const flags = serializeStartFlags({
      categoryInput: true,
      categoryNavigation: false,
      screenshotFormat: 'webp',
      proxyServer: 'http://127.0.0.1:8080',
      chromeArg: ['--no-sandbox'],
      blockedUrlPattern: ['*://ad.example.com/*'],
      watchConfig: true,
      headless: true,
      browserUrl: 'http://127.0.0.1:9999',
      json: true,
      force: true,
    });

    assert.ok(flags.includes('--category-input'));
    assert.ok(flags.includes('--no-category-navigation'));
    assert.ok(flags.includes('--screenshot-format=webp'));
    assert.ok(flags.includes('--proxy-server=http://127.0.0.1:8080'));
    assert.ok(flags.includes('--chrome-arg=--no-sandbox'));
    assert.ok(flags.includes('--blocked-url-pattern=*://ad.example.com/*'));
    assert.ok(flags.includes('--watch-config'));
    assert.ok(flags.includes('--headless'));
    assert.ok(flags.includes('--browser-url=http://127.0.0.1:9999'));
    assert.ok(!flags.includes('--json'));
    assert.ok(!flags.includes('--force'));
  });

  it('detects explicit browser flags accurately', () => {
    assert.equal(hasExplicitBrowserFlags({json: true}), false);
    assert.equal(hasExplicitBrowserFlags({channel: 'stable'}), true);
    assert.equal(hasExplicitBrowserFlags({headless: true}), true);
    assert.equal(
      hasExplicitBrowserFlags({browserUrl: 'http://127.0.0.1:9222'}),
      true,
    );
  });

  it('builds and validates browser.connect options with CLI > env > config precedence', () => {
    const env: NodeJS.ProcessEnv = {
      BROWSER_URL: 'http://127.0.0.1:9555',
      BROWSER_HEADLESS: 'false',
    };

    const fromEnv = buildBrowserConnectOptions(
      {},
      {browserUrl: 'http://127.0.0.1:9222', headless: true},
      env,
    );
    assert.equal(fromEnv.browserURL, 'http://127.0.0.1:9555');
    assert.equal(fromEnv.headless, false);

    const fromCli = buildBrowserConnectOptions(
      {
        browserUrl: '127.0.0.1:9888',
        viewport: '1280x720',
        chromeArg: ['--no-sandbox,--disable-gpu'],
        acceptInsecureCerts: true,
      },
      {browserUrl: 'http://127.0.0.1:9222'},
      env,
    );
    assert.equal(fromCli.browserURL, 'http://127.0.0.1:9888');
    assert.deepEqual(fromCli.viewport, {width: 1280, height: 720});
    assert.deepEqual(fromCli.chromeArg, ['--no-sandbox', '--disable-gpu']);
    assert.equal(fromCli.acceptInsecureCerts, true);

    // Higher-tier CLI target suppresses conflicting config.json target
    const suppressLower = buildBrowserConnectOptions(
      {wsEndpoint: 'ws://127.0.0.1:9222/devtools/browser/cli'},
      {browserUrl: 'http://127.0.0.1:9222'},
      {},
    );
    assert.equal(
      suppressLower.wsEndpoint,
      'ws://127.0.0.1:9222/devtools/browser/cli',
    );
    assert.equal(suppressLower.browserURL, undefined);
  });

  it('rejects conflicting targets and invalid values', () => {
    assert.throws(
      () =>
        buildBrowserConnectOptions(
          {
            browserUrl: 'http://127.0.0.1:9222',
            wsEndpoint: 'ws://127.0.0.1:9222',
          },
          {},
          {},
        ),
      /mutually exclusive/,
    );
    assert.throws(
      () => buildBrowserConnectOptions({browserUrl: 'ftp://host'}, {}, {}),
      /must use/,
    );
    assert.throws(
      () => buildBrowserConnectOptions({viewport: '1280'}, {}, {}),
      /宽x高/,
    );
    assert.throws(
      () =>
        buildBrowserConnectOptions({wsHeaders: '{"Authorization":1}'}, {}, {}),
      /字符串键值对象/,
    );
    assert.throws(
      () => buildBrowserConnectOptions({channel: 'invalid-browser'}, {}, {}),
      /无效的 channel 值/,
    );
  });

  it('validates unified fields in SessionConfigSchema', () => {
    const valid = validateSessionConfig({
      categoryInput: false,
      screenshotFormat: 'webp',
      maxNavigationSaved: 5,
      watchConfig: true,
      workerEntry: '/opt/worker.js',
      isolate_workspace: true,
      outputFormat: 'toon',
    });
    assert.equal(valid.categoryInput, false);
    assert.equal(valid.screenshotFormat, 'webp');
    assert.equal(valid.maxNavigationSaved, 5);
    assert.equal(valid.watchConfig, true);
    assert.equal(valid.workerEntry, '/opt/worker.js');
    assert.equal(valid.isolate_workspace, true);
    assert.equal(valid.outputFormat, 'toon');
  });

  it('forward-projects idempotent coerce so yargs.strict() fails fast before ensureDaemon', () => {
    const parser = (args: string[]) =>
      yargs(args)
        .options(START_YARGS_OPTIONS)
        .strict()
        .fail(false)
        .exitProcess(false)
        .parseSync();

    const parsed = parser([
      '--browser-url=127.0.0.1:9222',
      '--ws-headers={"Authorization":"Bearer tok"}',
      '--viewport=1280x720',
      '--chrome-arg=--no-sandbox,--disable-gpu',
      '--chrome-arg=--mute-audio',
    ]);
    assert.equal(parsed.browserUrl, 'http://127.0.0.1:9222');
    assert.deepEqual(parsed.wsHeaders, {Authorization: 'Bearer tok'});
    assert.deepEqual(parsed.viewport, {width: 1280, height: 720});
    assert.deepEqual(parsed.chromeArg, [
      '--no-sandbox',
      '--disable-gpu',
      '--mute-audio',
    ]);

    // Idempotent downstream consumption through buildBrowserConnectOptions
    const body = buildBrowserConnectOptions(parsed, {}, {});
    assert.equal(body.browserURL, 'http://127.0.0.1:9222');
    assert.deepEqual(body.viewport, {width: 1280, height: 720});
    assert.deepEqual(body.wsHeaders, {Authorization: 'Bearer tok'});

    // Invalid flags must throw at parse time (before ensureDaemon restarts anything)
    assert.throws(() => parser(['--browser-url=ftp://invalid']), /must use/);
    assert.throws(() => parser(['--viewport=bad']), /宽x高/);
    assert.throws(() => parser(['--ws-headers={"A":1}']), /字符串键值对象/);
  });
});
