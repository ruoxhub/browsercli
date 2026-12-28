/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {
  categoryToFlagName,
  ConfigToolCategory,
  CONFLICTING_ARGS,
  getBrowserConnectPatchSpecs,
  getCategoryOptions,
  getCliFlagSpecs,
  getOffByDefaultCategories,
  getOptionDefaults,
  isCategoryOffByDefault,
  isReloadableOption,
  parseOptionValue,
  SESSION_OPTION_SPECS,
  validateUrlPatterns,
} from '../../../src/config/options.js';

describe('SESSION_OPTION_SPECS (framework-free L0 single source)', () => {
  describe('urlPattern', () => {
    it('accepts valid URL patterns', () => {
      validateUrlPatterns(
        [
          'https://example.com/*',
          '*://*.google.com/api/*',
          'https://127.0.0.1:9222/*',
        ],
        '--blockedUrlPattern',
      );
    });

    it('rejects partial IPv4 wildcards on all Node versions', () => {
      assert.throws(
        () => validateUrlPatterns(['*://127.0.0.*/*'], '--blockedUrlPattern'),
        /partial IPv4 wildcard/,
      );
    });

    if (typeof globalThis.URLPattern !== 'function') {
      it('uses only the IPv4 check without native URLPattern', () => {
        validateUrlPatterns(
          [
            'https://(foo|bar).com/*',
            'https://example.com/:id',
            'not a valid [pattern',
          ],
          '--blockedUrlPattern',
        );
      });
      return;
    }

    it('rejects regexp groups and named groups', () => {
      assert.throws(
        () =>
          validateUrlPatterns(
            ['https://(foo|bar).com/*'],
            '--blockedUrlPattern',
          ),
        /regexp group/,
      );
      assert.throws(
        () =>
          validateUrlPatterns(
            ['https://example.com/:id'],
            '--allowedUrlPattern',
          ),
        /":name" named group/,
      );
    });

    it('rejects invalid URLPattern syntax', () => {
      assert.throws(
        () =>
          validateUrlPatterns(['not a valid [pattern'], '--blockedUrlPattern'),
        /Invalid --blockedUrlPattern/,
      );
    });
  });

  describe('category options', () => {
    it('marks off-by-default categories without a default property', () => {
      const options = getCategoryOptions();
      assert.equal(options.categoryInput.default, true);
      assert.equal(options.categoryInput.reloadable, true);
      assert.equal('default' in options.categoryExtensions, false);
      assert.equal(options.categoryExtensions.reloadable, false);
      assert.equal(options.categoryNetworkMocks.reloadable, false);
      assert.equal(isCategoryOffByDefault(ConfigToolCategory.EXTENSIONS), true);
      assert.equal(isCategoryOffByDefault(ConfigToolCategory.INPUT), false);
      assert.ok(
        getOffByDefaultCategories().includes(ConfigToolCategory.EXTENSIONS),
      );
      assert.equal(
        categoryToFlagName(ConfigToolCategory.NETWORK_MOCKS),
        'categoryNetworkMocks',
      );
    });
  });

  describe('idempotent parseOptionValue', () => {
    it('normalizes and validates browserUrl, wsEndpoint, and wsHeaders', () => {
      assert.equal(
        parseOptionValue('browserUrl', '127.0.0.1:9222'),
        'http://127.0.0.1:9222',
      );
      assert.equal(
        parseOptionValue('browserUrl', 'http://127.0.0.1:9222'),
        'http://127.0.0.1:9222',
      );
      assert.throws(
        () => parseOptionValue('browserUrl', 'ftp://127.0.0.1:9222'),
        /must use http: or https:/,
      );
      assert.throws(
        () => parseOptionValue('browserUrl', 'http://[invalid'),
        /not a valid URL/,
      );

      assert.equal(
        parseOptionValue(
          'wsEndpoint',
          'ws://127.0.0.1:9222/devtools/browser/1',
        ),
        'ws://127.0.0.1:9222/devtools/browser/1',
      );
      assert.throws(
        () => parseOptionValue('wsEndpoint', 'http://127.0.0.1:9222'),
        /must use ws: or wss:/,
      );

      assert.deepEqual(
        parseOptionValue('wsHeaders', '{"Authorization":"Bearer tok"}'),
        {Authorization: 'Bearer tok'},
      );
      assert.deepEqual(
        parseOptionValue('wsHeaders', {Authorization: 'Bearer tok'}),
        {Authorization: 'Bearer tok'},
      );
      assert.throws(
        () => parseOptionValue('wsHeaders', '{"Authorization":123}'),
        /字符串键值对象/,
      );
    });

    it('parses viewport and URL pattern arrays idempotently', () => {
      assert.deepEqual(parseOptionValue('viewport', '1280x720'), {
        width: 1280,
        height: 720,
      });
      assert.deepEqual(
        parseOptionValue('viewport', {width: 800, height: 600}),
        {width: 800, height: 600},
      );
      assert.throws(
        () => parseOptionValue('viewport', '1280x0'),
        /Invalid viewport/,
      );
      assert.equal(parseOptionValue('blockedUrlPattern', []), undefined);
      assert.throws(
        () => parseOptionValue('allowedUrlPattern', []),
        /at least one pattern is required/,
      );
    });

    it('validates numeric bounds from string or number input', () => {
      assert.equal(parseOptionValue('screenshotQuality', '85'), 85);
      assert.equal(parseOptionValue('screenshotQuality', 85), 85);
      assert.throws(
        () => parseOptionValue('screenshotQuality', 101),
        /Invalid screenshotQuality/,
      );
      assert.throws(
        () => parseOptionValue('screenshotMaxWidth', 0),
        /Invalid screenshotMaxWidth/,
      );
      assert.throws(
        () => parseOptionValue('screenshotMaxHeight', -5),
        /Invalid screenshotMaxHeight/,
      );
      assert.throws(
        () => parseOptionValue('screencastFps', 0),
        /Invalid screencastFps/,
      );
      assert.throws(
        () => parseOptionValue('maxNavigationSaved', 26),
        /Invalid maxNavigationSaved/,
      );
    });
  });

  describe('invariant guards', () => {
    it('excludes viaCli and all internal/nested keys from getCliFlagSpecs()', () => {
      const cliSpecs = getCliFlagSpecs();
      for (const forbidden of [
        'browser',
        'toolResultRecording',
        'runtimeDirName',
        'debug',
        'logLevel',
        'outputDir',
        'viaCli',
        'workerEntry',
        'isolate_workspace',
        'outputFormat',
      ] as const) {
        assert.equal(
          forbidden in cliSpecs,
          false,
          `${forbidden} must not be a CLI flag`,
        );
      }
      assert.equal('headless' in cliSpecs, true);
      assert.equal(cliSpecs.headless?.default, true);
      assert.equal(getOptionDefaults(false).headless, false);
      assert.equal(getOptionDefaults(true).headless, true);
      assert.equal(isReloadableOption('screenshotFormat'), true);
      assert.equal(isReloadableOption('headless'), false);
    });

    it('keeps browser.connect patch specs at the exact 18 keys matching BrowserConfig', () => {
      const patchSpecs = getBrowserConnectPatchSpecs();
      assert.deepEqual(patchSpecs.map(s => s.browserKey).sort(), [
        'acceptInsecureCerts',
        'autoConnect',
        'browserURL',
        'channel',
        'chromeArg',
        'cloak',
        'executablePath',
        'fullStealthArgs',
        'headless',
        'ignoreDefaultChromeArg',
        'isolated',
        'jsStealth',
        'minimalStealth',
        'proxyServer',
        'userDataDir',
        'viewport',
        'wsEndpoint',
        'wsHeaders',
      ]);
    });

    it('ensures all CONFLICTING_ARGS keys exist in SESSION_OPTION_SPECS', () => {
      for (const group of CONFLICTING_ARGS) {
        for (const key of group) {
          assert.ok(
            key in SESSION_OPTION_SPECS,
            `conflicting arg ${key} missing from SESSION_OPTION_SPECS`,
          );
        }
      }
    });
  });
});
