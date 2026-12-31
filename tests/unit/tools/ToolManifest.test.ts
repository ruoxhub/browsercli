/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {ToolManifest} from '../../../src/tools/ToolManifest.js';

describe('ToolManifest', () => {
  it('returns immutable full and workflow manifests with aliases', () => {
    const full = ToolManifest.default();
    const workflow = ToolManifest.fromStatic('workflow');
    assert.ok(full.size >= workflow.size);
    assert.ok(full.size > 0);
    assert.ok(full.list().every(Object.isFrozen));
    assert.ok(Object.isFrozen(full.list()));
    assert.equal(full.get('debugger_pause')?.name, 'pause');
    assert.equal(full.has('debugger_pause'), true);
  });

  it('respects JS_REVERSE_TOOL_PROFILE for default manifests', () => {
    const previous = process.env.JS_REVERSE_TOOL_PROFILE;
    try {
      process.env.JS_REVERSE_TOOL_PROFILE = 'workflow';
      const workflow = ToolManifest.default();
      assert.equal(workflow.size, ToolManifest.fromStatic('workflow').size);
      assert.ok(workflow.size < ToolManifest.fromStatic('full').size);
    } finally {
      if (previous === undefined) delete process.env.JS_REVERSE_TOOL_PROFILE;
      else process.env.JS_REVERSE_TOOL_PROFILE = previous;
    }
  });
});
