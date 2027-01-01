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

import {ConfigLocator} from '../../../src/config/ConfigLocator.js';
import {
  getSettableConfigKeys,
  isSettableConfigKey,
  normalizeBrowserConnectPatch,
  normalizeBrowserUrl,
  parseCliFlagArgs,
  parseConfigFileContent,
  parseConfigSetEntry,
  parseEnvConfig,
  SessionConfig,
  SessionConfigError,
} from '../../../src/config/SessionConfig.js';

describe('SessionConfig (deep module interface)', () => {
  describe('ADR-0004 four-tier precedence (CLI > env > config.json > defaults)', () => {
    it('lets explicit CLI flags beat environment variables and file config in both resolved and BrowserManagerConfig', () => {
      const env: NodeJS.ProcessEnv = {
        BROWSER_HEADLESS: 'false',
        BROWSER_URL: 'http://env:9222',
        BROWSER_MINIMAL_STEALTH: 'false',
        BROWSER_CLOAK: 'true',
      };

      const cfg = SessionConfig.create({
        cliArgs: {
          viaCli: true,
          headless: true,
          browserUrl: 'http://cli:9555',
          minimalStealth: true,
          cloak: false,
        },
        fileArgs: {
          headless: false,
          browserUrl: 'http://file:9111',
          cloak: true,
        },
        env,
        suppressUsageStatisticsNotice: true,
      });

      assert.equal(cfg.resolved.headless, true);
      assert.equal(cfg.resolved.browserUrl, 'http://cli:9555');
      assert.equal(cfg.resolved.minimalStealth, true);
      assert.equal(cfg.resolved.cloak, false);

      const bm = cfg.toBrowserManagerConfig();
      assert.equal(bm.headless, true);
      assert.equal(bm.browserURL, 'http://cli:9555');
      assert.equal(bm.minimalStealth, true);
      assert.equal(bm.cloak, false);
    });

    it('rejects unsupported channels in environment variables and config files', () => {
      assert.throws(
        () => SessionConfig.create({env: {BROWSER_CHANNEL: 'invalid-browser'}}),
        /Invalid configuration: channel/,
      );
      assert.throws(
        () => parseConfigFileContent('{"channel":"invalid-browser"}'),
        /Invalid configuration: channel/,
      );
    });

    it('lets environment variables beat config.json (both flat and nested browser) and defaults', () => {
      const env: NodeJS.ProcessEnv = {
        BROWSER_HEADLESS: 'false',
        BROWSER_URL: 'http://env:9333',
        BROWSER_TIMEOUT: '45000',
        BROWSER_ARGS: '--disable-gpu,--no-sandbox',
        BROWSER_RECORD_TOOL_RESULTS: 'true',
        BROWSER_TOOL_RESULTS_DIR: '/tmp/env-records',
      };

      const cfg = SessionConfig.create({
        cliArgs: {viaCli: true},
        fileArgs: {
          headless: true,
          browser: {
            browserURL: 'http://file:9222',
            timeout: 15000,
          },
          toolResultRecording: {
            enabled: false,
            outputDir: '/tmp/file-records',
          },
        },
        env,
        suppressUsageStatisticsNotice: true,
      });

      const bm = cfg.toBrowserManagerConfig();
      assert.equal(bm.headless, false);
      assert.equal(bm.browserURL, 'http://env:9333');
      assert.equal(bm.timeout, 45000);
      assert.deepEqual(bm.args, ['--disable-gpu', '--no-sandbox']);

      const rec = cfg.toToolResultRecordingConfig();
      assert.deepEqual(rec, {
        enabled: true,
        outputDir: '/tmp/env-records',
        outputMaxSize: 104_857_600,
      });
    });

    it('suppresses lower-tier mutually exclusive browser targets when a higher tier declares one', () => {
      const cfg = SessionConfig.create({
        cliArgs: {wsEndpoint: 'ws://127.0.0.1:9222/devtools/browser/cli'},
        fileArgs: {
          browserUrl: 'http://127.0.0.1:9222',
          browser: {browserURL: 'http://127.0.0.1:9222'},
        },
        env: {BROWSER_CHANNEL: 'beta'},
        suppressUsageStatisticsNotice: true,
      });

      assert.equal(
        cfg.resolved.wsEndpoint,
        'ws://127.0.0.1:9222/devtools/browser/cli',
      );
      assert.equal(cfg.resolved.browserUrl, undefined);
      assert.equal(cfg.resolved.channel, undefined);

      const bm = cfg.toBrowserManagerConfig();
      assert.equal(bm.wsEndpoint, 'ws://127.0.0.1:9222/devtools/browser/cli');
      assert.equal(bm.browserURL, undefined);
      assert.equal(bm.channel, undefined);
    });

    it('clears stale wsHeaders when a higher tier replaces wsEndpoint with browserUrl', () => {
      const cfg = SessionConfig.create({
        cliArgs: {browserUrl: 'http://127.0.0.1:9222'},
        fileArgs: {
          wsEndpoint: 'ws://127.0.0.1:9222/devtools/browser/old',
          wsHeaders: {Authorization: 'Bearer old'},
        },
        env: {},
        suppressUsageStatisticsNotice: true,
      });
      assert.equal(cfg.resolved.browserUrl, 'http://127.0.0.1:9222');
      assert.equal(cfg.resolved.wsEndpoint, undefined);
      assert.equal(cfg.resolved.wsHeaders, undefined);
    });

    it('rejects same-tier target conflicts and unsatisfied implications', () => {
      assert.throws(
        () =>
          SessionConfig.create({
            cliArgs: {
              browserUrl: 'http://127.0.0.1:9222',
              wsEndpoint: 'ws://127.0.0.1:9222/devtools/browser/1',
            },
            env: {},
          }),
        /mutually exclusive/,
      );

      assert.throws(
        () =>
          SessionConfig.create({
            cliArgs: {wsHeaders: {Authorization: 'Bearer tok'}},
            env: {},
          }),
        /wsHeaders -> wsEndpoint/,
      );
    });

    it('applies viaCli defaults and CI usageStatistics suppression', () => {
      const cfg = SessionConfig.create({
        cliArgs: {viaCli: true},
        env: {CI: '1'},
        suppressUsageStatisticsNotice: true,
      });
      assert.equal(cfg.resolved.headless, true);
      assert.equal(cfg.resolved.isolated, true);
      assert.equal(cfg.resolved.pageIdRouting, true);
      assert.equal(cfg.resolved.allowUnrestrictedPaths, true);
      assert.equal(cfg.resolved.categoryExtensions, true);
      assert.equal(cfg.resolved.usageStatistics, false);
      assert.equal(cfg.resolved.outputMaxSize, 104_857_600);
      assert.equal(cfg.resolved.idleTimeoutMs, 3_600_000);
    });

    it('enforces CLI > env > config > default precedence for outputMaxSize and idleTimeoutMs including 0', () => {
      // Defaults
      const defaultsOnly = SessionConfig.create({
        env: {},
        suppressUsageStatisticsNotice: true,
      });
      assert.equal(defaultsOnly.resolved.outputMaxSize, 104_857_600);
      assert.equal(defaultsOnly.resolved.idleTimeoutMs, 3_600_000);
      assert.equal(
        defaultsOnly.toToolResultRecordingConfig().outputMaxSize,
        104_857_600,
      );

      // Config beats default (including 0)
      const fromFile = SessionConfig.create({
        fileArgs: {outputMaxSize: 0, idleTimeoutMs: 60_000},
        env: {},
        suppressUsageStatisticsNotice: true,
      });
      assert.equal(fromFile.resolved.outputMaxSize, 0);
      assert.equal(fromFile.resolved.idleTimeoutMs, 60_000);
      assert.equal(fromFile.toToolResultRecordingConfig().outputMaxSize, 0);

      // Env beats config (including 0)
      const fromEnv = SessionConfig.create({
        fileArgs: {outputMaxSize: 50_000, idleTimeoutMs: 60_000},
        env: {
          BROWSERCLI_OUTPUT_MAX_SIZE: '2048',
          BROWSERCLI_IDLE_TIMEOUT_MS: '0',
        },
        suppressUsageStatisticsNotice: true,
      });
      assert.equal(fromEnv.resolved.outputMaxSize, 2048);
      assert.equal(fromEnv.resolved.idleTimeoutMs, 0);
      assert.equal(fromEnv.toToolResultRecordingConfig().outputMaxSize, 2048);

      // CLI beats env & config (including 0)
      const fromCli = SessionConfig.create({
        cliArgs: {outputMaxSize: 0, idleTimeoutMs: 0},
        fileArgs: {outputMaxSize: 50_000, idleTimeoutMs: 60_000},
        env: {
          BROWSERCLI_OUTPUT_MAX_SIZE: '2048',
          BROWSERCLI_IDLE_TIMEOUT_MS: '15000',
        },
        suppressUsageStatisticsNotice: true,
      });
      assert.equal(fromCli.resolved.outputMaxSize, 0);
      assert.equal(fromCli.resolved.idleTimeoutMs, 0);
      assert.equal(fromCli.toToolResultRecordingConfig().outputMaxSize, 0);
    });

    it('rejects invalid outputMaxSize and idleTimeoutMs in env vars and config files', () => {
      for (const envKey of [
        'BROWSERCLI_OUTPUT_MAX_SIZE',
        'BROWSERCLI_IDLE_TIMEOUT_MS',
      ] as const) {
        for (const bad of ['-1', '1.5', 'abc', '   ', 'Infinity']) {
          assert.throws(
            () => parseEnvConfig({[envKey]: bad}),
            err =>
              err instanceof SessionConfigError && err.code === 'VALIDATION',
            `expected parseEnvConfig to reject ${envKey}=${JSON.stringify(bad)}`,
          );
          assert.throws(
            () => SessionConfig.create({env: {[envKey]: bad}}),
            err =>
              err instanceof SessionConfigError && err.code === 'VALIDATION',
            `expected SessionConfig.create to reject ${envKey}=${JSON.stringify(bad)}`,
          );
        }
      }

      for (const key of ['outputMaxSize', 'idleTimeoutMs'] as const) {
        for (const bad of [-1, 1.5, '', '   ', null, false, 'abc']) {
          const json = JSON.stringify({[key]: bad});
          assert.throws(
            () => parseConfigFileContent(json),
            /Invalid configuration/,
            `expected non-strict config file to reject ${key}=${JSON.stringify(bad)}`,
          );
          assert.throws(
            () => parseConfigFileContent(json, {strict: true}),
            /Expected a non-negative integer|Invalid configuration/,
            `expected strict config file to reject ${key}=${JSON.stringify(bad)}`,
          );
        }
      }
    });
  });

  describe('Unified ~/.browsercli/config.json schema & config --set round-trip', () => {
    it('coerces CLI and DaemonSession keys to canonical types that pass strict config parsing', () => {
      const entries: Array<[string, string, unknown]> = [
        [
          'workerEntry',
          '/opt/browsercli/worker.js',
          '/opt/browsercli/worker.js',
        ],
        ['isolate_workspace', 'true', true],
        ['outputFormat', 'toon', 'toon'],
        ['headless', 'false', false],
        ['autoConnect', 'true', true],
        ['channel', 'beta', 'beta'],
        ['browserUrl', '127.0.0.1:9222', 'http://127.0.0.1:9222'],
        ['proxyServer', 'http://127.0.0.1:8080', 'http://127.0.0.1:8080'],
        ['viewport', '1440x900', {width: 1440, height: 900}],
        ['screenshotQuality', '85', 85],
        ['outputMaxSize', '0', 0],
        ['idleTimeoutMs', '120000', 120000],
        ['watchConfig', 'true', true],
        [
          'chromeArg',
          '--no-sandbox,--disable-gpu',
          ['--no-sandbox', '--disable-gpu'],
        ],
      ];

      const assembled: Record<string, unknown> = {};
      for (const [key, raw, expected] of entries) {
        assert.equal(isSettableConfigKey(key), true);
        const parsed = parseConfigSetEntry(key, raw);
        assert.equal(parsed.key, key);
        assert.deepEqual(parsed.value, expected);
        assembled[parsed.key] = parsed.value;
      }

      // Remove mutually exclusive targets before strict file validation of the whole file
      const strictFile = {...assembled};
      delete strictFile.autoConnect;
      delete strictFile.channel;

      const parsedStrict = parseConfigFileContent(JSON.stringify(strictFile), {
        strict: true,
      });
      assert.equal(parsedStrict.workerEntry, '/opt/browsercli/worker.js');
      assert.equal(parsedStrict.isolate_workspace, true);
      assert.equal(parsedStrict.outputFormat, 'toon');
      assert.equal(parsedStrict.headless, false);
      assert.equal(parsedStrict.browserUrl, 'http://127.0.0.1:9222');
      assert.deepEqual(parsedStrict.viewport, {width: 1440, height: 900});
    });

    it('rejects unknown keys, forbidden keys, and invalid typed values', () => {
      assert.equal(isSettableConfigKey('config'), false);
      assert.equal(isSettableConfigKey('viaCli'), false);
      assert.equal(isSettableConfigKey('unknownKey'), false);
      assert.ok(getSettableConfigKeys().includes('outputFormat'));
      assert.ok(getSettableConfigKeys().includes('watchConfig'));

      const invalidCases: Array<[string, string]> = [
        ['unknownKey', '1'],
        ['config', '/tmp/a.json'],
        ['headless', 'not-a-bool'],
        ['screenshotQuality', '150'],
        ['outputFormat', 'yaml'],
        ['channel', 'invalid-browser'],
        ['browserUrl', 'ftp://host'],
        ['wsEndpoint', 'http://host'],
      ];
      for (const [k, v] of invalidCases) {
        assert.throws(
          () => parseConfigSetEntry(k, v),
          err => err instanceof SessionConfigError && err.code === 'VALIDATION',
          `expected VALIDATION error for ${k}=${v}`,
        );
      }
    });

    it('strict mode rejects unknown keys and forbidden meta keys in JSON files', () => {
      assert.throws(
        () => parseConfigFileContent('{"bogus":true}', {strict: true}),
        /Unknown config option/,
      );
      assert.throws(
        () =>
          parseConfigFileContent('{"config":"/etc/x.json"}', {strict: true}),
        /cannot be specified inside a config file/,
      );
    });
  });

  describe('CLI flag parsing & fromDaemonPlan', () => {
    it('parses kebab, camel, short aliases, negated flags, arrays, and --minimal-stealth uniformly', () => {
      const parsed = parseCliFlagArgs([
        '--no-headless',
        '--minimal-stealth',
        '--no-cloak',
        '-u',
        'http://127.0.0.1:9222',
        '--chrome-arg=--no-sandbox,--disable-gpu',
        '--screenshot-format=webp',
        '--watch-config',
      ]);

      assert.equal(parsed.headless, false);
      assert.equal(parsed.minimalStealth, true);
      assert.equal(parsed.cloak, false);
      assert.equal(parsed.browserUrl, 'http://127.0.0.1:9222');
      assert.deepEqual(parsed.chromeArg, ['--no-sandbox', '--disable-gpu']);
      assert.equal(parsed.screenshotFormat, 'webp');
      assert.equal(parsed.watchConfig, true);

      const negated = parseCliFlagArgs(['--no-minimal-stealth']);
      assert.equal(negated.minimalStealth, false);
    });

    it('regression: --no-via-cli cannot override viaCli: true and daemon flags normalize values identically to CLI', () => {
      const cfg = SessionConfig.fromDaemonPlan(
        {
          spawnFlags: [
            '--no-via-cli',
            '--browser-url=127.0.0.1:9222',
            '--viewport=1280x720',
            '--ws-headers={"X-Test":"1"}',
            '--max-navigation-saved=5',
          ],
        },
        {
          env: {},
          locator: {locate: () => undefined} as unknown as ConfigLocator,
        },
      );
      assert.equal(cfg.resolved.viaCli, true);
      assert.equal(cfg.resolved.headless, true);
      assert.equal(cfg.resolved.browserUrl, 'http://127.0.0.1:9222');
      assert.deepEqual(cfg.resolved.viewport, {width: 1280, height: 720});
      assert.deepEqual(cfg.resolved.wsHeaders, {'X-Test': '1'});
      assert.equal(cfg.resolved.maxNavigationSaved, 5);

      assert.throws(
        () => parseCliFlagArgs(['--browser-url=ftp://bad']),
        err => err instanceof SessionConfigError && err.code === 'VALIDATION',
      );
      assert.throws(
        () => parseCliFlagArgs(['--max-navigation-saved=99']),
        err => err instanceof SessionConfigError && err.code === 'VALIDATION',
      );
    });

    it('preserves 0 for --output-max-size and --idle-timeout-ms in parseCliFlagArgs and fromDaemonPlan', () => {
      const spaceParsed = parseCliFlagArgs([
        '--output-max-size',
        '0',
        '--idle-timeout-ms',
        '0',
      ]);
      assert.equal(spaceParsed.outputMaxSize, 0);
      assert.equal(spaceParsed.idleTimeoutMs, 0);

      const cfg = SessionConfig.fromDaemonPlan(
        {
          spawnFlags: ['--output-max-size=0', '--idle-timeout-ms=0'],
        },
        {
          env: {
            BROWSERCLI_OUTPUT_MAX_SIZE: '9999',
            BROWSERCLI_IDLE_TIMEOUT_MS: '8888',
          },
          locator: {locate: () => undefined} as unknown as ConfigLocator,
        },
      );
      assert.equal(cfg.resolved.outputMaxSize, 0);
      assert.equal(cfg.resolved.idleTimeoutMs, 0);
      assert.equal(cfg.toToolResultRecordingConfig().outputMaxSize, 0);

      assert.throws(
        () => parseCliFlagArgs(['--output-max-size=-10']),
        err => err instanceof SessionConfigError && err.code === 'VALIDATION',
      );
      assert.throws(
        () => parseCliFlagArgs(['--idle-timeout-ms', '-1']),
        err => err instanceof SessionConfigError && err.code === 'VALIDATION',
      );
      assert.throws(
        () => parseCliFlagArgs(['--idle-timeout-ms=1.5']),
        err => err instanceof SessionConfigError && err.code === 'VALIDATION',
      );
    });

    it('fromDaemonPlan merges explicit --config file, env, and CLI flags in strict ADR-0004 order', () => {
      const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'bcli-sc-'));
      try {
        const cfgPath = path.join(tmpDir, 'config.json');
        writeFileSync(
          cfgPath,
          JSON.stringify({
            workerEntry: '/custom/worker.js',
            outputFormat: 'json',
            headless: false,
            screenshotFormat: 'png',
            redactNetworkHeaders: false,
          }),
          'utf-8',
        );

        const cfg = SessionConfig.fromDaemonPlan(
          {
            spawnFlags: [
              `--config=${cfgPath}`,
              '--headless',
              '--screenshot-format=jpeg',
            ],
          },
          {
            env: {
              BROWSER_HEADLESS: 'false',
              BROWSER_URL: 'http://env:9222',
            },
            locator: new ConfigLocator(),
          },
        );

        assert.equal(cfg.configPath, path.resolve(cfgPath));
        assert.equal(cfg.resolved.workerEntry, '/custom/worker.js');
        assert.equal(cfg.resolved.outputFormat, 'json');
        assert.equal(cfg.resolved.headless, true);
        assert.equal(cfg.resolved.screenshotFormat, 'jpeg');
        assert.equal(cfg.toBrowserManagerConfig().headless, true);
        assert.equal(
          cfg.toBrowserManagerConfig().browserURL,
          'http://env:9222',
        );
      } finally {
        rmSync(tmpDir, {recursive: true, force: true});
      }
    });
  });

  describe('Runtime browser patch & hot-reload semantics', () => {
    it('does not carry local isolation defaults into an existing browser', () => {
      for (const target of [
        {browserURL: 'http://127.0.0.1:9222'},
        {wsEndpoint: 'ws://127.0.0.1:9222/devtools/browser/test'},
        {autoConnect: true},
      ]) {
        const cfg = SessionConfig.create({cliArgs: {viaCli: true}, env: {}});
        const preview = cfg.previewBrowserPatch(target);
        assert.equal(cfg.toBrowserManagerConfig().isolated, true);
        assert.equal(preview.config.isolated, false);
        preview.commit();
        assert.equal(cfg.toBrowserManagerConfig().isolated, false);
        assert.equal(
          cfg.previewBrowserPatch({channel: 'stable'}).config.isolated,
          true,
        );
      }
    });

    it('preserves explicit isolation when attaching and accepts an explicit override', () => {
      const cfg = SessionConfig.create({
        cliArgs: {viaCli: true},
        fileArgs: {browser: {isolated: true}},
        env: {},
      });
      const preview = cfg.previewBrowserPatch({
        browserURL: 'http://127.0.0.1:9222',
      });
      assert.equal(preview.config.isolated, true);
      preview.commit();
      assert.equal(
        cfg.previewBrowserPatch({isolated: false}).config.isolated,
        false,
      );
    });

    it('previewBrowserPatch isolates uncommitted state, commits cleanly, and survives reloadable hot-reload', () => {
      const cfg = SessionConfig.create({
        cliArgs: {screenshotFormat: 'jpeg'},
        fileArgs: {
          browserUrl: 'http://127.0.0.1:9222',
          redactNetworkHeaders: false,
          headless: true,
        },
        env: {},
        suppressUsageStatisticsNotice: true,
      });

      const patch = normalizeBrowserConnectPatch({
        channel: 'stable',
        headless: false,
        proxyServer: 'http://127.0.0.1:8080',
      });
      const preview = cfg.previewBrowserPatch(patch);

      // Before commit, active config is untouched
      assert.equal(
        cfg.toBrowserManagerConfig().browserURL,
        'http://127.0.0.1:9222',
      );
      assert.equal(preview.config.channel, 'stable');
      assert.equal(preview.config.browserURL, undefined);
      assert.equal(preview.config.proxyServer, 'http://127.0.0.1:8080');

      preview.commit();
      assert.equal(cfg.toBrowserManagerConfig().channel, 'stable');
      assert.equal(cfg.toBrowserManagerConfig().browserURL, undefined);

      // Hot-reload updates reloadable keys, reports non-reloadable ones, preserves CLI & runtime patch
      const candidate = cfg.withFileArgs({
        browserUrl: 'http://127.0.0.1:9222',
        screenshotFormat: 'webp',
        redactNetworkHeaders: true,
        headless: false,
      });
      const restartRequired = cfg.getRestartRequiredChanges(candidate);
      assert.deepEqual(restartRequired, ['headless']);

      const merged = cfg.mergeReloadable(candidate);
      cfg.commit(merged);
      assert.equal(cfg.resolved.screenshotFormat, 'jpeg'); // CLI wins
      assert.equal(cfg.resolved.redactNetworkHeaders, true); // reloadable updated
      assert.equal(cfg.resolved.headless, true); // non-reloadable kept
      assert.equal(cfg.toBrowserManagerConfig().channel, 'stable'); // runtime patch preserved
    });

    it('hot-reloads outputMaxSize and idleTimeoutMs across 0 <-> >0 transitions and reflects in toToolResultRecordingConfig', () => {
      const cfg = SessionConfig.create({
        fileArgs: {outputMaxSize: 10_000, idleTimeoutMs: 5_000},
        env: {},
        suppressUsageStatisticsNotice: true,
      });
      assert.equal(cfg.resolved.outputMaxSize, 10_000);
      assert.equal(cfg.resolved.idleTimeoutMs, 5_000);
      assert.equal(cfg.toToolResultRecordingConfig().outputMaxSize, 10_000);

      // >0 -> 0
      const disabledCandidate = cfg.withFileArgs({
        outputMaxSize: 0,
        idleTimeoutMs: 0,
      });
      assert.deepEqual(cfg.getRestartRequiredChanges(disabledCandidate), []);
      cfg.commit(cfg.mergeReloadable(disabledCandidate));
      assert.equal(cfg.resolved.outputMaxSize, 0);
      assert.equal(cfg.resolved.idleTimeoutMs, 0);
      assert.equal(cfg.toToolResultRecordingConfig().outputMaxSize, 0);

      // 0 -> >0
      const reenabledCandidate = cfg.withFileArgs({
        outputMaxSize: 20_000,
        idleTimeoutMs: 12_000,
      });
      cfg.commit(cfg.mergeReloadable(reenabledCandidate));
      assert.equal(cfg.resolved.outputMaxSize, 20_000);
      assert.equal(cfg.resolved.idleTimeoutMs, 12_000);
      assert.equal(cfg.toToolResultRecordingConfig().outputMaxSize, 20_000);
    });

    it('parseEnvConfig and normalizeBrowserUrl handle bare host:port and malformed env JSON safely', () => {
      assert.equal(
        normalizeBrowserUrl(
          '127.0.0.1:9222',
          ['http:', 'https:'],
          'browserUrl',
        ),
        'http://127.0.0.1:9222',
      );
      const envParsed = parseEnvConfig({
        BROWSER_WS_HEADERS: '{invalid-json',
        BROWSERCLI_OUTPUT_FORMAT: 'md',
        BROWSERCLI_ISOLATE_WORKSPACE: '1',
      });
      assert.equal(envParsed.wsHeaders, undefined);
      assert.equal(envParsed.outputFormat, 'md');
      assert.equal(envParsed.isolate_workspace, true);
    });

    it('normalizeBrowserConnectPatch clears stale selectors, forwards proxy/args, and rejects invalid/conflicting patches', () => {
      const wsPatch = normalizeBrowserConnectPatch({
        wsEndpoint: 'ws://new/devtools',
        headless: false,
      });
      assert.equal(wsPatch.wsEndpoint, 'ws://new/devtools');
      assert.equal(wsPatch.headless, false);
      assert.equal(wsPatch.browserURL, undefined);
      assert.equal(wsPatch.channel, undefined);
      assert.equal(wsPatch.executablePath, undefined);
      assert.equal(wsPatch.remoteDebuggingUrl, undefined);

      const http = normalizeBrowserConnectPatch({
        browserURL: 'https://new:9222',
      });
      assert.equal(http.browserURL, 'https://new:9222');
      assert.equal(http.wsEndpoint, undefined);
      assert.equal(http.remoteDebuggingUrl, undefined);

      const unadorned = normalizeBrowserConnectPatch({
        browserURL: '127.0.0.1:53687',
      });
      assert.equal(unadorned.browserURL, 'http://127.0.0.1:53687');

      const channel = normalizeBrowserConnectPatch({channel: 'stable'});
      assert.equal(channel.channel, 'stable');
      assert.equal(channel.browserURL, undefined);
      assert.equal(channel.executablePath, undefined);
      assert.equal(channel.remoteDebuggingUrl, undefined);

      const exe = normalizeBrowserConnectPatch({
        executablePath: 'new-browser.exe',
      });
      assert.equal(exe.executablePath, 'new-browser.exe');
      assert.equal(exe.browserURL, undefined);
      assert.equal(exe.channel, undefined);
      assert.equal(exe.wsEndpoint, undefined);

      const forwarded = normalizeBrowserConnectPatch({
        proxyServer: 'http://127.0.0.1:8080',
        chromeArg: ['--no-sandbox'],
        ignoreDefaultChromeArg: ['--enable-automation'],
      });
      assert.equal(forwarded.proxyServer, 'http://127.0.0.1:8080');
      assert.deepEqual(forwarded.chromeArg, ['--no-sandbox']);
      assert.deepEqual(forwarded.ignoreDefaultChromeArg, [
        '--enable-automation',
      ]);

      assert.deepEqual(normalizeBrowserConnectPatch({}), {});

      const cases: Array<[unknown, 'VALIDATION' | 'BROWSER_CONFIG_CONFLICT']> =
        [
          [null, 'VALIDATION'],
          [[], 'VALIDATION'],
          [
            {
              browserURL: 'http://host:9222',
              wsEndpoint: 'ws://host/devtools',
            },
            'BROWSER_CONFIG_CONFLICT',
          ],
          [
            {channel: 'stable', executablePath: 'a.exe'},
            'BROWSER_CONFIG_CONFLICT',
          ],
          [
            {channel: 'stable', browserURL: 'http://host:9222'},
            'BROWSER_CONFIG_CONFLICT',
          ],
          [{browserURL: 'ftp://host'}, 'VALIDATION'],
          [{wsEndpoint: 'http://host'}, 'VALIDATION'],
          [{executablePath: ''}, 'VALIDATION'],
          [{viewport: {width: 0, height: 720}}, 'VALIDATION'],
          [{wsHeaders: {Authorization: 123}}, 'VALIDATION'],
          [{unknownField: true}, 'VALIDATION'],
        ];

      for (const [body, expectedCode] of cases) {
        assert.throws(
          () => normalizeBrowserConnectPatch(body),
          (error: unknown) =>
            error instanceof SessionConfigError && error.code === expectedCode,
          `expected ${expectedCode} for ${JSON.stringify(body)}`,
        );
      }
    });
  });
});
