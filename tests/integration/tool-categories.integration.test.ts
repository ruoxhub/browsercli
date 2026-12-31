/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {GENERATED_DOMAIN_MANIFESTS} from '../../src/tools/generated-tools-index.js';
import {
  ToolManifest,
  listRegisteredTools,
  type ToolMeta,
} from '../../src/tools/ToolManifest.js';

const fullProfileTools = listRegisteredTools(
  GENERATED_DOMAIN_MANIFESTS,
  'full',
);

describe('tool-categories (Layer 2)', () => {
  it('every registry domain is represented in the full profile', () => {
    const domains = new Set(fullProfileTools.map(tool => tool.domain));
    for (const manifest of GENERATED_DOMAIN_MANIFESTS) {
      assert.ok(
        domains.has(manifest.name),
        `domain "${manifest.name}" is not represented in the full profile`,
      );
    }
  });

  for (const manifest of GENERATED_DOMAIN_MANIFESTS) {
    it(`${manifest.name} tools load to non-null ToolMeta with valid argSpecs`, async () => {
      const tools = fullProfileTools.filter(
        tool => tool.domain === manifest.name,
      );
      assert.ok(tools.length > 0, `domain ${manifest.name} has no tools`);

      const metas: ToolMeta[] = [];
      for (const entry of tools) {
        const meta = await findManifestMeta(entry);
        assert.ok(
          meta,
          `${manifest.name}:${entry.handlerName} failed to load (conflict / missing export / not defineTool)`,
        );
        assert.equal(typeof meta.name, 'string');
        assert.ok(meta.name.length > 0);
        assert.equal(typeof meta.description, 'string');
        assert.equal(typeof meta.argSpecs, 'object');
        metas.push(meta);
      }

      assert.equal(
        metas.length,
        tools.length,
        `${manifest.name} loaded meta count must equal registry count`,
      );
    });
  }
});

function findManifestMeta(entry: {modulePath: string; handlerName: string}) {
  return (
    ToolManifest.default()
      .list()
      .find(
        meta =>
          meta.modulePath === entry.modulePath &&
          meta.handlerName === entry.handlerName,
      ) ?? null
  );
}
