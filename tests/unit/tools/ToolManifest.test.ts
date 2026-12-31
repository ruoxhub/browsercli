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
});
