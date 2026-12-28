/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
/**
 * Test setup file
 * Loaded before running tests
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.NODE_ENV = 'test';

// Isolate tests from host ~/.browsercli/config.json (and XDG/PLUGIN_DATA/
// legacy ~/.proxycli fallbacks) without overriding HOME/LOCALAPPDATA, which
// tests/e2e/helpers/browserFixture.ts uses to locate Playwright Chromium.
if (!process.env.BROWSERCLI_CONFIG_DIR && !process.env.PROXYCLI_CONFIG_DIR) {
  const testConfigDir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'browsercli-test-config-'),
  );
  process.env.BROWSERCLI_CONFIG_DIR = testConfigDir;
  process.once('exit', () => {
    try {
      fs.rmSync(testConfigDir, {recursive: true, force: true});
    } catch {
      // Ignore cleanup errors during process exit.
    }
  });
}

if (!process.env.DEBUG) {
  global.console = {
    ...console,
    // eslint-disable-next-line @typescript-eslint/no-empty-function -- required stub: suppress console output during tests
    log: () => {},
    // eslint-disable-next-line @typescript-eslint/no-empty-function -- required stub: suppress console output during tests
    debug: () => {},
    // eslint-disable-next-line @typescript-eslint/no-empty-function -- required stub: suppress console output during tests
    info: () => {},
    // eslint-disable-next-line @typescript-eslint/no-empty-function -- required stub: suppress console output during tests
    warn: () => {},
  };
}
