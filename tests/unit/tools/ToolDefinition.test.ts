/**
 * @license
 * Copyright 2026 JSReverser-MCP
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import type {Context} from '../../../src/tools/ToolDefinition.js';

describe('ToolDefinition.Context page delegation boundary', () => {
  it('does not expose legacy page methods on browser-level Context', () => {
    type LegacyKey = Extract<
      keyof Context,
      | 'getDebuggerContext'
      | 'getSelectedFrame'
      | 'selectFrameByIdx'
      | 'mockNetwork'
    >;
    const noLegacyKey: LegacyKey extends never ? true : false = true;
    assert.equal(noLegacyKey, true);
  });

  it('exposes browser-level methods', () => {
    type BrowserKey = Extract<
      keyof Context,
      'getSelectedPage' | 'getBrowserContext'
    >;
    const hasBrowserKey: BrowserKey extends never ? false : true = true;
    assert.equal(hasBrowserKey, true);
  });
});
