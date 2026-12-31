/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */
import assert from 'node:assert/strict';
import {before, describe, it} from 'node:test';

import {zod} from '../../../src/third_party/index.js';
import {validateToolInput} from '../../../src/tools/tool-arg-validator.js';
import {
  ensureManifest,
  getManifestMeta,
} from '../../../src/tools/ToolManifest.js';
import {extractArgSpecsFromSchema} from '../../../src/tools/zod-introspect.js';

function validateTool(
  toolName: string,
  rawArgs: Record<string, unknown>,
  schema?: zod.ZodRawShape,
) {
  return validateToolInput(
    {toolName, argSpecs: getManifestMeta(toolName)?.argSpecs, schema},
    rawArgs,
  );
}

describe('ToolArgSpec range extraction', () => {
  it('extracts int/min/max from a zod number schema', () => {
    const specs = extractArgSpecsFromSchema({
      width: zod.number().int().min(1).max(10000),
    });
    assert.ok(specs.width?.range);
    assert.equal(specs.width!.range!.int, true);
    assert.equal(specs.width!.range!.min?.value, 1);
    assert.equal(specs.width!.range!.min?.inclusive, true);
    assert.equal(specs.width!.range!.max?.value, 10000);
  });

  it('returns undefined range for unbounded numbers', () => {
    assert.equal(
      extractArgSpecsFromSchema({rate: zod.number()}).rate?.range,
      undefined,
    );
  });
});

describe('validateToolInput numeric range enforcement (resize_page)', () => {
  before(async () => {
    await ensureManifest();
  });

  it('resize_page meta carries the range from its schema', () => {
    const meta = getManifestMeta('resize_page');
    assert.ok(meta, 'resize_page meta 应存在');
    const width = meta!.argSpecs.width;
    assert.ok(width?.range, 'width range 应被提取');
    assert.equal(width!.range!.int, true);
    assert.equal(width!.range!.max?.value, 10000);
  });

  it('rejects width=0 (below min 1)', () => {
    const result = validateTool('resize_page', {width: 0, height: 720});
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.match(result.error, /width/);
      assert.match(result.error, /1/);
    }
  });

  it('rejects width=0.5 (non-integer)', () => {
    const result = validateTool('resize_page', {width: 0.5, height: 720});
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.match(result.error, /整数|integer/i);
    }
  });

  it('rejects width=20000 (above max 10000)', () => {
    const result = validateTool('resize_page', {width: 20000, height: 720});
    assert.equal(result.ok, false);
  });

  it('accepts width=1280', () => {
    const result = validateTool('resize_page', {width: 1280, height: 720});
    assert.equal(result.ok, true);
  });

  it('coerces numeric strings before range checking (CLI path)', () => {
    const result = validateTool('resize_page', {
      width: '1280',
      height: '720',
    });
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.value.width, 1280);
    }
  });

  it('resize_page enforces its 1..10000 range on height', () => {
    const bad = validateTool('resize_page', {width: 1280, height: 20000});
    assert.equal(bad.ok, false);
    const good = validateTool('resize_page', {width: 1280, height: 720});
    assert.equal(good.ok, true);
  });
});

describe('validateToolInput single-pass field ZodEffects', () => {
  it('runs field ZodEffects in the same pass as spec/range validation', () => {
    const schema = {
      width: zod
        .number()
        .int()
        .min(1)
        .transform(v => v * 2),
    };
    const argSpecs = extractArgSpecsFromSchema(schema);
    const ok = validateToolInput(
      {toolName: 'demo', argSpecs, schema},
      {width: 2},
    );
    assert.equal(ok.ok, true);
    if (ok.ok) {
      assert.equal(ok.value.width, 4);
    }
    const bad = validateToolInput(
      {toolName: 'demo', argSpecs, schema},
      {width: 0},
    );
    assert.equal(bad.ok, false);
    if (!bad.ok) {
      assert.match(bad.error, /width/);
    }
  });

  it('preserves the ZodEffects failure message format', () => {
    const schema = {
      name: zod
        .string()
        .refine(v => v.startsWith('ok'), {message: 'must start with ok'}),
    };
    const argSpecs = extractArgSpecsFromSchema(schema);
    const bad = validateToolInput(
      {toolName: 'demo', argSpecs, schema},
      {name: 'nope'},
    );
    assert.equal(bad.ok, false);
    if (!bad.ok) {
      assert.equal(bad.error, 'demo 的参数 name 无效：must start with ok');
    }
  });

  it('does not support root-level z.object refine/transform', () => {
    const root = zod
      .object({name: zod.string()})
      .refine(() => false, {message: 'root rejected'});
    const result = validateToolInput(
      {
        toolName: 'demo',
        argSpecs: extractArgSpecsFromSchema({name: zod.string()}),
        schema: root as unknown as zod.ZodRawShape,
      },
      {name: 'x'},
    );
    assert.equal(result.ok, true);
  });
});
