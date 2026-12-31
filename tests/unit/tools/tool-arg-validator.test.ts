/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {before, describe, it} from 'node:test';

import {validateToolInput} from '../../../src/tools/tool-arg-validator.js';
import {zod} from '../../../src/third_party/index.js';
import {
  ensureManifest,
  getManifestMeta,
} from '../../../src/tools/ToolManifest.js';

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

describe('validateToolInput numeric string-id coercion', () => {
  before(async () => {
    // getManifestMeta (sync) 依赖 ensureManifest 预热的缓存；未初始化时
    // 会回退到空 argSpecs 导致校验被跳过。
    await ensureManifest();
  });

  it('get_script_source 的 scriptId 在 meta 中为 string 类型', () => {
    const meta = getManifestMeta('get_script_source');
    assert.ok(meta, 'get_script_source meta 应存在');
    assert.equal(meta!.argSpecs.scriptId?.type, 'string');
  });

  it('coerces a numeric scriptId (from CLI) to string instead of rejecting', () => {
    const result = validateTool('get_script_source', {scriptId: 190139});

    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.value.scriptId, '190139');
    }
  });

  it('still rejects a non-string, non-number value for a string param', () => {
    const result = validateTool('get_script_source', {scriptId: {a: 1}});

    assert.equal(result.ok, false);
  });
});

describe('validateToolInput browsercli regression contracts', () => {
  before(async () => {
    await ensureManifest();
  });

  it('applies the default occurrence for set_breakpoint_on_text', () => {
    const result = validateTool('set_breakpoint_on_text', {
      text: 'targetFn',
    });

    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.value.occurrence, 1);
    }
  });
});

describe('validateToolInput strict parameter validation and alias removal', () => {
  before(async () => {
    await ensureManifest();
  });

  it('rejects former alias --depth for get_dom_structure and suggests maxDepth', () => {
    const result = validateTool('get_dom_structure', {depth: 2});

    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.ok(
        result.error.includes('不支持参数 --depth'),
        `error 应包含 '不支持参数 --depth'，实际: ${result.error}`,
      );
      assert.ok(
        result.error.includes('maxDepth'),
        `error 应建议 maxDepth，实际: ${result.error}`,
      );
      assert.ok(
        result.error.includes('get_dom_structure 支持参数：'),
        `error 应列出支持的参数，实际: ${result.error}`,
      );
    }
  });

  it('accepts canonical parameter --maxDepth for get_dom_structure', () => {
    const result = validateTool('get_dom_structure', {maxDepth: 2});

    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.value.maxDepth, 2);
    }
  });

  it('rejects other former parameter aliases with suggestions', () => {
    const res2 = validateTool('list_network_requests', {url: 'api'});
    assert.equal(res2.ok, false);
    if (!res2.ok) {
      assert.ok(res2.error.includes('不支持参数 --url'));
      assert.ok(res2.error.includes('urlFilter'));
    }

    const res3 = validateTool('collect_code', {mode: 'fast'});
    assert.equal(res3.ok, false);
    if (!res3.ok) {
      assert.ok(res3.error.includes('不支持参数 --mode'));
      assert.ok(res3.error.includes('smartMode'));
    }
  });

  it('string[] rejects scalar string and accepts string array', () => {
    const rejectResult = validateTool('monitor_events', {
      events: 'click',
    });
    assert.equal(rejectResult.ok, false);
    if (!rejectResult.ok) {
      assert.ok(
        rejectResult.error.includes('必须是字符串数组'),
        `error 应提示必须是字符串数组，实际: ${rejectResult.error}`,
      );
    }

    const acceptResult = validateTool('monitor_events', {
      events: ['click'],
    });
    assert.equal(acceptResult.ok, true);
    if (acceptResult.ok) {
      assert.deepEqual(acceptResult.value.events, ['click']);
    }
  });

  it('enum validation error lists all accepted case-sensitive values', () => {
    const caseResult = validateTool('handle_dialog', {
      action: 'ACCEPT',
    });
    assert.equal(caseResult.ok, false);
    if (!caseResult.ok) {
      assert.equal(
        caseResult.error,
        'handle_dialog 的参数 action 仅支持：accept, dismiss',
      );
    }

    const invalidResult = validateTool('handle_dialog', {
      action: 'invalid_mode',
    });
    assert.equal(invalidResult.ok, false);
    if (!invalidResult.ok) {
      assert.equal(
        invalidResult.error,
        'handle_dialog 的参数 action 仅支持：accept, dismiss',
      );
    }

    const validResult = validateTool('handle_dialog', {
      action: 'dismiss',
    });
    assert.equal(validResult.ok, true);
    if (validResult.ok) {
      assert.equal(validResult.value.action, 'dismiss');
    }
  });
});
