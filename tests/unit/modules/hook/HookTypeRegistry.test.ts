/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {HookCodeBuilder} from '../../../../src/modules/hook/HookCodeBuilder.js';
import {HookTypeRegistry} from '../../../../src/modules/hook/HookTypeRegistry.js';

function buildPluginScript(
  registry: HookTypeRegistry,
  typeName: string,
  params: Record<string, unknown>,
  configure?: (builder: HookCodeBuilder) => void,
): string {
  const plugin = registry.get(typeName);
  assert.ok(plugin, `Expected plugin "${typeName}" to be registered`);

  const builder = new HookCodeBuilder(`test_${typeName}`);
  plugin.apply(builder, params);
  configure?.(builder);

  if (plugin.customBuild) {
    const custom = plugin.customBuild(builder, params);
    if (custom !== null) {
      return custom;
    }
  }
  return builder.build();
}

describe('HookTypeRegistry', () => {
  it('registers all 12 built-in hook plugins and supports register/unregister', () => {
    const registry = new HookTypeRegistry();
    const expected = [
      'function',
      'fetch',
      'xhr',
      'websocket',
      'property',
      'event',
      'timer',
      'localstorage',
      'cookie',
      'eval',
      'object-method',
      'custom',
    ];
    for (const name of expected) {
      assert.equal(registry.has(name), true, `missing built-in: ${name}`);
    }
    assert.equal(registry.list().length, expected.length);

    registry.register({
      name: 'probe',
      description: 'custom test plugin',
      apply: b => b.intercept('window.probe'),
    });
    assert.equal(registry.has('probe'), true);
    assert.equal(registry.unregister('probe'), true);
    assert.equal(registry.has('probe'), false);
  });

  it('generates syntactically valid JavaScript for every built-in plugin', () => {
    const registry = new HookTypeRegistry();
    const cases: Array<[string, Record<string, unknown>]> = [
      ['function', {target: 'window.btoa'}],
      ['fetch', {urlPattern: '/api/'}],
      ['xhr', {urlPattern: '/v1/'}],
      ['websocket', {urlPattern: 'wss://'}],
      ['property', {object: 'window', property: 'title'}],
      ['event', {eventName: 'click'}],
      ['timer', {timerType: 'both'}],
      ['localstorage', {keyPattern: 'token'}],
      ['cookie', {}],
      ['eval', {}],
      ['object-method', {object: 'JSON', method: 'stringify'}],
      ['custom', {script: 'window.__customProbe = true;'}],
    ];

    for (const [name, params] of cases) {
      const script = buildPluginScript(registry, name, params, b => {
        b.captureStack(5).storeTo('__hookStore', 42);
      });
      assert.doesNotThrow(
        () => new Function(script),
        `Invalid JS generated for plugin "${name}"`,
      );
    }
  });

  it('supports custom storeKey, maxRecords, stack frames, block action, and restore handles', () => {
    const registry = new HookTypeRegistry();

    const fetchScript = buildPluginScript(
      registry,
      'fetch',
      {urlPattern: '/secret'},
      b => {
        b.storeTo('__customStore', 15)
          .console(false)
          .captureStack(7)
          .action('block')
          .before('console.log("before")');
      },
    );
    assert.match(fetchScript, /window\.__customStore\['test_fetch'\]/);
    assert.match(fetchScript, /hookData\.blocked = true;/);
    assert.match(fetchScript, /slice\(2, 9\)/);
    assert.match(fetchScript, /window\.__mcp_hooks__\["test_fetch"\]/);
    assert.match(fetchScript, /window\.fetch = __originalFetch;/);

    const xhrScript = buildPluginScript(registry, 'xhr', {}, b => {
      b.storeTo('__hookStore', 25);
    });
    assert.match(xhrScript, /__records\.length >= 25/);
    assert.match(xhrScript, /window\.__mcp_hooks__\["test_xhr"\]/);
    assert.match(xhrScript, /XMLHttpRequest\.prototype\.open = __origOpen;/);

    const evalScript = buildPluginScript(registry, 'eval', {}, b => {
      b.action('block');
    });
    assert.match(evalScript, /window\.__mcp_hooks__\["test_eval"\]/);
    assert.match(evalScript, /window\.eval = __origEval;/);
    assert.match(evalScript, /hookData\.blocked = true;/);
  });

  it('validates required plugin parameters', () => {
    const registry = new HookTypeRegistry();

    assert.throws(
      () => buildPluginScript(registry, 'function', {}),
      /params\.target is required/,
    );
    assert.throws(
      () => buildPluginScript(registry, 'property', {object: 'window'}),
      /params\.object and params\.property are required/,
    );
    assert.throws(
      () => buildPluginScript(registry, 'object-method', {object: 'JSON'}),
      /params\.object and params\.method are required/,
    );
    assert.throws(
      () => buildPluginScript(registry, 'custom', {}),
      /params\.script is required/,
    );
  });
});
