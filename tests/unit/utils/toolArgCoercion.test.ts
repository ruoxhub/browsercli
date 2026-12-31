/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {
  coerceToolArgValue,
  parseBooleanString,
  parseFiniteNumber,
} from '../../../src/utils/toolArgCoercion.js';

describe('toolArgCoercion', () => {
  it('shares number and boolean boundaries', () => {
    assert.equal(parseFiniteNumber('1e3'), 1000);
    assert.equal(parseFiniteNumber('0x10'), undefined);
    assert.equal(parseBooleanString('TRUE'), true);
    assert.equal(parseBooleanString('0'), false);
  });
  it('coerces containers and rejects invalid shapes', () => {
    assert.deepEqual(coerceToolArgValue('["a","b"]', {type: 'string[]'}), {
      ok: true,
      value: ['a', 'b'],
    });
    assert.equal(coerceToolArgValue('[1]', {type: 'string[]'}).ok, false);
    assert.equal(
      coerceToolArgValue('{"url":"a.js"}', {type: 'object'}).ok,
      true,
    );
    assert.equal(coerceToolArgValue('true', {type: 'json'}).ok, false);
    assert.equal(coerceToolArgValue('[1]', {type: 'json'}).ok, true);
  });
});
