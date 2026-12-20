/**
 * @license
 * Copyright 2026 JSReverser-MCP
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert';
import {describe, it} from 'node:test';

import type {DomainManifest} from '../../../src/tools/manifest.js';
import {listRegisteredTools} from '../../../src/tools/tools-meta.js';
import {manifest as wasmManifest} from '../../../src/tools/wasm.js';

describe('listRegisteredTools profile filtering', () => {
  it('includes workflow tools in workflow profile', () => {
    const manifests: DomainManifest[] = [
      {
        name: 'wf-domain',
        description: 'Workflow tools',
        tools: [
          {
            modulePath: './wf-domain/find.js',
            handlerName: 'find',
            profile: 'workflow',
          },
        ],
      },
    ];

    assert.deepStrictEqual(listRegisteredTools(manifests, 'workflow'), [
      {
        domain: 'wf-domain',
        modulePath: './wf-domain/find.js',
        handlerName: 'find',
        profile: 'workflow',
        dependencies: undefined,
      },
    ]);
  });

  it('excludes full-only tools from workflow profile', () => {
    const manifests: DomainManifest[] = [
      {
        name: 'heavy-domain',
        description: 'Heavy tools',
        tools: [
          {
            modulePath: './heavy-domain/run.js',
            handlerName: 'run',
            profile: 'full',
          },
        ],
      },
    ];

    assert.deepStrictEqual(
      listRegisteredTools(manifests, 'workflow'),
      [],
    );
  });

  it('defaults unspecified domains to workflow', () => {
    const manifests: DomainManifest[] = [
      {
        name: 'default-domain',
        description: 'Default tools',
        tools: [
          {
            modulePath: './default-domain/tool.js',
            handlerName: 'tool',
          },
        ],
      },
    ];

    assert.deepStrictEqual(
      listRegisteredTools(manifests, 'workflow')[0]?.profile,
      'workflow',
    );
  });

  it('listRegisteredTools carries optional manifest metadata without changing legacy fields', () => {
    const manifests: DomainManifest[] = [
      {
        name: 'hook',
        description: 'Hook tools',
        profile: 'workflow',
        dependencies: ['browser'],
        version: 1,
        prerequisites: {
          injectHook: [
            {
              condition: 'requiresPage',
              fix: 'Start or attach a browser page first.',
            },
          ],
        },
        toolDependencies: [
          {
            from: 'injectHook',
            to: 'createHook',
            relation: 'requires',
            weight: 1,
          },
        ],
        sceneKeywords: {
          injectHook: ['runtime', 'hook', 'instrumentation'],
        },
        tools: [
          {modulePath: './hook/InjectHook.js', handlerName: 'injectHook'},
        ],
      },
    ];

    assert.deepStrictEqual(listRegisteredTools(manifests, 'workflow'), [
      {
        domain: 'hook',
        modulePath: './hook/InjectHook.js',
        handlerName: 'injectHook',
        profile: 'workflow',
        dependencies: ['browser'],
        prerequisites: [
          {
            condition: 'requiresPage',
            fix: 'Start or attach a browser page first.',
          },
        ],
        toolDependencies: [
          {
            from: 'injectHook',
            to: 'createHook',
            relation: 'requires',
            weight: 1,
          },
        ],
        sceneKeywords: ['runtime', 'hook', 'instrumentation'],
      },
    ]);
  });

  it('exposes Wasm tools only in the full profile', () => {
    const manifests = [wasmManifest];
    assert.deepStrictEqual(listRegisteredTools(manifests, 'workflow'), []);
    assert.deepStrictEqual(
      listRegisteredTools(manifests, 'full').map(tool => tool.handlerName),
      ['collectWasm', 'wasmDump', 'wasmVmpTrace'],
    );
  });
});
