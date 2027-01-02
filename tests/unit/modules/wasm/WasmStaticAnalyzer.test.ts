/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {describe, it} from 'node:test';

import {
  analyzeWasmBinary,
  analyzeWasmRecord,
  isWasmBinary,
} from '../../../../src/modules/wasm/WasmStaticAnalyzer.js';

const ADD_WASM = new Uint8Array(
  readFileSync(path.resolve('tests/fixtures/browsercli-reliability/add.wasm')),
);

function uleb(value: number): number[] {
  const out: number[] = [];
  do {
    let byte = value & 0x7f;
    value >>>= 7;
    if (value !== 0) byte |= 0x80;
    out.push(byte);
  } while (value !== 0);
  return out;
}

function section(id: number, payload: number[]): number[] {
  return [id, ...uleb(payload.length), ...payload];
}

/** 最小模块：1 页内存 + 单个 active 数据段（offset 16）。 */
function moduleWithData(text: string): Uint8Array {
  const bytes = [...Buffer.from(text, 'latin1')];
  return Uint8Array.from([
    0x00,
    0x61,
    0x73,
    0x6d,
    0x01,
    0x00,
    0x00,
    0x00,
    ...section(5, [0x01, 0x00, 0x01]),
    ...section(11, [
      0x01,
      0x00,
      0x41,
      0x10,
      0x0b,
      ...uleb(bytes.length),
      ...bytes,
    ]),
  ]);
}

describe('WasmStaticAnalyzer', () => {
  it('parses the add.wasm fixture sections and function signatures', () => {
    assert.equal(ADD_WASM.byteLength, 41);
    assert.equal(isWasmBinary(ADD_WASM), true);
    const result = analyzeWasmRecord(
      {id: 'wasm_add', hash: 'h', size: ADD_WASM.byteLength},
      ADD_WASM,
      {includeFunctionSignatures: true},
    );
    assert.deepEqual(
      result.sections.map(s => s.name),
      ['type', 'function', 'export', 'code'],
    );
    assert.deepEqual(result.imports, []);
    assert.deepEqual(
      result.exports.map(({name, kind, params, results}) => ({
        name,
        kind,
        params,
        results,
      })),
      [
        {
          name: 'add',
          kind: 'function',
          params: ['i32', 'i32'],
          results: ['i32'],
        },
      ],
    );
    assert.equal(result.moduleId, 'wasm_add');
    assert.equal(result.functionCount, 1);
    assert.equal(result.codeBodyCount, 1);
    assert.deepEqual(result.fingerprints, [
      {
        family: 'unknown',
        confidence: 0.2,
        reason: 'No strong Wasm ecosystem fingerprint detected',
      },
    ]);
  });

  it('rejects invalid magic, unsupported versions and truncated input', () => {
    assert.equal(isWasmBinary(Uint8Array.from([0, 0x61, 0x73])), false);
    assert.throws(() => analyzeWasmBinary(Uint8Array.from([1, 2, 3])), {
      message: 'Wasm binary is too small',
    });
    assert.throws(
      () =>
        analyzeWasmBinary(Uint8Array.from([0, 0x61, 0x73, 0x6e, 1, 0, 0, 0])),
      {message: 'Invalid Wasm magic header'},
    );
    assert.throws(
      () =>
        analyzeWasmBinary(Uint8Array.from([0, 0x61, 0x73, 0x6d, 2, 0, 0, 0])),
      {message: 'Unsupported Wasm binary version'},
    );
    assert.throws(() => analyzeWasmBinary(ADD_WASM.slice(0, 35)), {
      message: 'Unexpected end of Wasm payload',
    });
  });

  it('masks sensitive data-segment strings and derives risk tags', () => {
    const secret = 'secret_key_material';
    const result = analyzeWasmBinary(moduleWithData(secret));
    const slot = result.dataSegments[0]?.stringSlots[0];
    assert.equal(result.dataSegments[0]?.offset, 16);
    assert.equal(slot?.value, secret);
    assert.equal(slot?.category, 'key-material');
    assert.equal(slot?.masked, true);
    assert.equal(slot?.displayValue, 'secr***rial');
    assert.deepEqual(result.riskTags, [
      'memory-bridge',
      'embedded-key-material',
    ]);

    const plain = analyzeWasmBinary(moduleWithData(secret), {
      maskSensitiveStrings: false,
    });
    assert.equal(plain.dataSegments[0]?.stringSlots[0]?.displayValue, secret);
  });
});
