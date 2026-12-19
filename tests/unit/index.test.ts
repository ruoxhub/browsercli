/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert';
import {describe, it} from 'node:test';

import {NO_CONFIG_DISCOVERY_ENV} from '../../src/config/ConfigLocator.js';
import {SessionConfig} from '../../src/config/SessionConfig.js';

describe('Worker main() startup', () => {
  it('seeds SessionConfig with CLI overrides on top of env', () => {
    const cfg = SessionConfig.fromDaemonPlan(
      {spawnFlags: ['--browserUrl', 'http://cli:9222']},
      {
        env: {
          [NO_CONFIG_DISCOVERY_ENV]: 'true',
          BROWSER_URL: 'http://env:9222',
        },
      },
    );

    assert.strictEqual(cfg.resolved.browserUrl, 'http://cli:9222');
    assert.strictEqual(
      cfg.toBrowserManagerConfig().browserURL,
      'http://cli:9222',
    );
  });

  it('does not auto-connect browser on startup when no remote target is set', () => {
    const cfg = SessionConfig.fromDaemonPlan(
      {spawnFlags: []},
      {env: {[NO_CONFIG_DISCOVERY_ENV]: 'true'}},
    );

    assert.ok(cfg.resolved);
    assert.strictEqual(cfg.toBrowserManagerConfig().browserURL, undefined);
  });
});
