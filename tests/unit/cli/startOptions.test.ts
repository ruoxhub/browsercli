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

  it('projects explicit browser options under their IPC names', () => {
    const fromCli = buildBrowserConnectOptions({
      browserUrl: '127.0.0.1:9888',
      viewport: '1280x720',
      chromeArg: ['--no-sandbox,--disable-gpu'],
      acceptInsecureCerts: true,
    });
    assert.equal(fromCli.browserURL, 'http://127.0.0.1:9888');
    assert.deepEqual(fromCli.viewport, {width: 1280, height: 720});
    assert.deepEqual(fromCli.chromeArg, ['--no-sandbox', '--disable-gpu']);
    assert.equal(fromCli.acceptInsecureCerts, true);
  });

  it('rejects conflicting targets and invalid values', () => {
    assert.throws(
      () =>
        buildBrowserConnectOptions({
          browserUrl: 'http://127.0.0.1:9222',
          wsEndpoint: 'ws://127.0.0.1:9222',
        }),
      /mutually exclusive/,
    );
    assert.throws(
      () => buildBrowserConnectOptions({browserUrl: 'ftp://host'}),
      /must use/,
    );
    assert.throws(
      () => buildBrowserConnectOptions({viewport: '1280'}),
      /宽x高/,
    );
    assert.throws(
      () => buildBrowserConnectOptions({wsHeaders: '{"Authorization":1}'}),
      /字符串键值对象/,
    );
    assert.throws(
      () => buildBrowserConnectOptions({channel: 'invalid-browser'}),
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
    const body = buildBrowserConnectOptions(parsed);
    assert.equal(body.browserURL, 'http://127.0.0.1:9222');
    assert.deepEqual(body.viewport, {width: 1280, height: 720});
    assert.deepEqual(body.wsHeaders, {Authorization: 'Bearer tok'});

    // Invalid flags must throw at parse time (before ensureDaemon restarts anything)
    assert.throws(() => parser(['--browser-url=ftp://invalid']), /must use/);
    assert.throws(() => parser(['--viewport=bad']), /宽x高/);
    assert.throws(() => parser(['--ws-headers={"A":1}']), /字符串键值对象/);
  });

  it('projects --output-max-size and --idle-timeout-ms without yargs default, preserves 0, and rejects invalid values', () => {
    assert.equal('default' in START_YARGS_OPTIONS.outputMaxSize, false);
    assert.equal('default' in START_YARGS_OPTIONS.idleTimeoutMs, false);
    assert.equal(
      START_YARGS_OPTIONS.outputMaxSize.defaultDescription,
      '104857600',
    );
    assert.equal(
      START_YARGS_OPTIONS.idleTimeoutMs.defaultDescription,
      '3600000',
    );

    const parser = (args: string[]) =>
      yargs(args)
        .options(START_YARGS_OPTIONS)
        .strict()
        .fail(false)
        .exitProcess(false)
        .parseSync();

    // Omitted flags stay undefined so serializeStartFlags does not backfill defaults
    const empty = parser([]);
    assert.equal(empty.outputMaxSize, undefined);
    assert.equal(empty.idleTimeoutMs, undefined);
    assert.deepEqual(serializeStartFlags(empty), []);

    // Explicit 0 survives yargs parse and serializeStartFlags
    const disabled = parser(['--output-max-size', '0', '--idle-timeout-ms=0']);
    assert.equal(disabled.outputMaxSize, 0);
    assert.equal(disabled.idleTimeoutMs, 0);
    const serialized = serializeStartFlags(disabled);
    assert.ok(serialized.includes('--output-max-size=0'));
    assert.ok(serialized.includes('--idle-timeout-ms=0'));

    // Invalid values fail fast at parse time
    for (const badArgs of [
      ['--output-max-size=-1'],
      ['--output-max-size=1.5'],
      ['--output-max-size=abc'],
      ['--idle-timeout-ms=-100'],
      ['--idle-timeout-ms=2.5'],
      ['--idle-timeout-ms=abc'],
    ]) {
      assert.throws(
        () => parser(badArgs),
        /Expected a non-negative integer/,
        `expected yargs to reject ${badArgs.join(' ')}`,
      );
    }
  });
});
