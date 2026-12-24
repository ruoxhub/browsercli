/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import path from 'node:path';
import {describe, it} from 'node:test';

import {GENERATED_TOOL_REGISTRY} from '../../../src/tools/generated-tools-index.js';

const repoRoot = process.cwd();
const skillPath = path.join(repoRoot, 'skills/browsercli/SKILL.md');

describe('browsercli skill contract', () => {
  it('documents recovery and runtime tools with supported parameters', async () => {
    const skillContent = await readFile(skillPath, 'utf8');

    assert.match(skillContent, /get_script_source[\s\S]*?--filePath/);
    assert.match(skillContent, /get_script_source[\s\S]*?--startLine/);
    assert.match(skillContent, /get_script_source[\s\S]*?--endLine/);
    assert.doesNotMatch(
      skillContent,
      /get_script_source[^\n]*(--prettyPrint|--offset)/,
    );

    for (const command of [
      'browsercli screencast_start',
      'browsercli screencast_stop',
      'browsercli evaluate_script',
      'browsercli get_storage',
      'browsercli collect_wasm',
      'browsercli record_start',
      'browsercli record_stop',
    ]) {
      assert.ok(
        skillContent.includes(command),
        `missing browsercli docs: ${command}`,
      );
    }
  });

  it('documents the uid lifecycle, read-back warning shape and observe fields', async () => {
    const skillContent = await readFile(skillPath, 'utf8');

    // spec #29 用户故事 37：uid 生命周期
    assert.match(skillContent, /uid 生命周期/);
    assert.match(skillContent, /同一个 DOM 节点跨快照保持同一个 uid/);
    assert.match(skillContent, /因导航失效/);
    assert.match(skillContent, /UID_AMBIGUOUS/);
    assert.match(skillContent, /candidatesCount/);
    assert.match(skillContent, /VOM 模式的 uid/);
    assert.match(skillContent, /同进程 iframe/);
    assert.match(skillContent, /oopif, not expanded/);

    // 回读 warning 形状与 --observe 字段
    assert.match(skillContent, /\{code, uid, target, expected, actual\}/);
    assert.match(
      skillContent,
      /observation = \{waitedMs, settled, requests\[\], pending\[\], failed\[\], pageErrors\[\], snapshot\(delta\)\}/,
    );
  });

  it('indexes all registered tools in SKILL.md', async () => {
    const skillContent = await readFile(skillPath, 'utf8');

    const base = new URL('../../../../build/src/tools/', import.meta.url);
    const registered = new Set<string>();
    for (const entry of GENERATED_TOOL_REGISTRY) {
      const moduleUrl = new URL(entry.modulePath.replace(/^\.\//, ''), base)
        .href;
      const module = (await import(moduleUrl)) as Record<string, unknown>;
      const tool = module[entry.handlerName] as {name?: string} | undefined;
      if (!tool?.name) continue;
      registered.add(tool.name);
    }

    assert.ok(registered.size > 0, 'tool registry is empty');

    for (const tool of registered) {
      assert.ok(
        skillContent.includes(tool),
        `SKILL.md missing registered tool: ${tool}`,
      );
    }
  });
});
