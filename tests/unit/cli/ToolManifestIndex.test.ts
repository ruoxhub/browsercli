/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {ToolManifestIndex} from '../../../src/cli/ToolManifestIndex.js';
import type {ToolMeta} from '../../../src/types/tool-manifest.js';

const TOOLS: ToolMeta[] = [
  {
    name: 'search_alpha',
    description: 'alpha',
    schema: {},
    argSpecs: {query: {type: 'string', required: false, description: 'query'}},
    modulePath: './a.js',
    handlerName: 'alpha',
    domain: 'test',
    profile: 'full',
  },
  {
    name: 'search_beta',
    description: 'beta',
    schema: {},
    argSpecs: {
      scriptId: {type: 'string', required: false, description: 'script'},
    },
    modulePath: './b.js',
    handlerName: 'beta',
    domain: 'test',
    profile: 'full',
  },
];

describe('ToolManifestIndex', () => {
  it('uses argument flags to disambiguate substring matches', () => {
    const index = new ToolManifestIndex(TOOLS);
    const result = index.resolve('search', {scriptId: '42'});
    assert.equal(result.kind, 'matched');
    if (result.kind === 'matched')
      assert.equal(result.tool.name, 'search_beta');
  });

  it('ignores control flags when scoring substring candidates', () => {
    const tools = TOOLS.map(tool =>
      tool.name === 'search_alpha'
        ? {
            ...tool,
            argSpecs: {
              json: {
                type: 'boolean' as const,
                required: false,
                description: 'json',
              },
            },
          }
        : tool,
    );
    const index = new ToolManifestIndex(tools);
    assert.equal(index.resolve('search', {json: true}).kind, 'not_found');
  });
});
