/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import assert from 'node:assert';
import {describe, it} from 'node:test';

import {buildLaunchArgs} from '../../../src/modules/browser/browser-helpers.js';

describe('buildLaunchArgs', () => {
  it('enables the Extensions CDP domain by default', () => {
    // ExtensionManager 在浏览器级 CDP session 上调用 Extensions.*，
    // Chrome 145+ 需要该 flag 才暴露 Extensions 域。
    const args = buildLaunchArgs([], 'chromium', {includeDefaults: true});
    assert.ok(args.includes('--enable-unsafe-extension-debugging'));
  });
});
