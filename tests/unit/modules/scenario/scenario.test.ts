/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert';
import {describe, it} from 'node:test';

import {
  runScenario,
  buildRequestUrl,
  type ScenarioAdapter,
  type ScenarioNetworkRecord,
} from '../../../../src/modules/scenario/runner.js';
import {
  validateScenarioInput,
  type Scenario,
} from '../../../../src/modules/scenario/schema.js';
import {
  createSecretRedactor,
  resolveJsonPath,
  resolveScenarioValue,
  ScenarioValueError,
  type ScenarioValueContext,
} from '../../../../src/modules/scenario/values.js';

function baseScenario(overrides: Partial<Scenario> = {}): Scenario {
  return {
    startUrl: 'http://127.0.0.1:3000/',
    actions: [{action: 'wait_for_timeout', ms: 1}],
    ...overrides,
  } as Scenario;
}

interface AdapterTrace {
  gotos: Array<{url: string; waitUntil: string}>;
  storages: Array<{kind: string; entries: Record<string, string>}>;
  requests: Array<{
    method: string;
    url: string;
    headers: Record<string, string>;
    body?: string;
  }>;
  locatorActions: string[];
}

function createFakeAdapter(overrides: Partial<ScenarioAdapter> = {}): {
  adapter: ScenarioAdapter;
  trace: AdapterTrace;
} {
  const trace: AdapterTrace = {
    gotos: [],
    storages: [],
    requests: [],
    locatorActions: [],
  };
  const network: ScenarioNetworkRecord[] = [];
  const adapter: ScenarioAdapter = {
    async goto(url, waitUntil) {
      trace.gotos.push({url, waitUntil});
    },
    resolveLocator(locator) {
      return {
        async click() {
          trace.locatorActions.push(`click:${locator.uid ?? locator.selector}`);
        },
        async fill(value) {
          trace.locatorActions.push(`fill:${value}`);
        },
        async press(key) {
          trace.locatorActions.push(`press:${key}`);
        },
        async waitFor(options) {
          trace.locatorActions.push(`wait:${options.state}`);
        },
      };
    },
    async waitForText() {
      return undefined;
    },
    async waitForTimeout() {
      return undefined;
    },
    async request(input) {
      trace.requests.push(input);
      if (input.url.endsWith('/api/items')) {
        return {
          status: 201,
          url: input.url,
          bodyText: JSON.stringify({data: {id: 'item-1'}}),
          json: {data: {id: 'item-1'}},
        };
      }
      return {status: 200, url: input.url, bodyText: 'ok'};
    },
    async getCookies() {
      return {csrftoken: 'token-123'};
    },
    async setStorage(kind, entries) {
      trace.storages.push({kind, entries});
    },
    getCurrentUrl() {
      return 'http://127.0.0.1:3000/app';
    },
    async getTitle() {
      return 'App';
    },
    async getNetworkRecords() {
      return [...network];
    },
    getConsoleRecords() {
      return [];
    },
    ...overrides,
  };
  return {adapter, trace};
}

describe('scenario schema validation', () => {
  it('accepts a minimal scenario and rejects unknown fields', () => {
    const ok = validateScenarioInput({
      startUrl: 'http://127.0.0.1:3000',
      actions: [{action: 'wait_for_timeout', ms: 10}],
    });
    assert.strictEqual(ok.valid, true);

    const bad = validateScenarioInput({
      startUrl: 'http://127.0.0.1:3000',
      actions: [{action: 'wait_for_timeout', ms: 10}],
      extra: true,
    });
    assert.strictEqual(bad.valid, false);
  });

  it('rejects empty actions and invalid locator pairs', () => {
    assert.strictEqual(
      validateScenarioInput({
        startUrl: 'http://127.0.0.1:3000',
        actions: [],
      }).valid,
      false,
    );

    assert.strictEqual(
      validateScenarioInput({
        startUrl: 'http://127.0.0.1:3000',
        actions: [
          {
            action: 'click',
            locator: {uid: '1_2', selector: '#a'},
          },
        ],
      }).valid,
      false,
    );
  });

  it('warns on duplicate stepId, unknown saved refs and undeclared secrets', () => {
    const result = validateScenarioInput({
      startUrl: 'http://127.0.0.1:3000',
      actions: [
        {
          stepId: 'dup',
          action: 'fill',
          locator: {selector: '#a'},
          value: {source: 'secret', name: 'missing'},
        },
        {
          stepId: 'dup',
          action: 'fill',
          locator: {selector: '#b'},
          value: {source: 'saved', name: 'notyet'},
        },
      ],
    });
    assert.strictEqual(result.valid, true);
    if (result.valid) {
      assert.strictEqual(result.warnings.length, 3);
    }
  });

  it('tracks saved values produced by request steps', () => {
    const result = validateScenarioInput({
      startUrl: 'http://127.0.0.1:3000',
      secrets: {token: 's3cret'},
      actions: [
        {
          action: 'request',
          method: 'GET',
          path: '/api/items',
          saveResponse: {as: 'token', path: 'data.token'},
        },
        {
          action: 'fill',
          locator: {selector: '#token'},
          value: {source: 'saved', name: 'token'},
        },
      ],
    });
    assert.strictEqual(result.valid, true);
    if (result.valid) assert.deepStrictEqual(result.warnings, []);
  });
});

describe('scenario values', () => {
  it('resolves JSON paths including bracket indices', () => {
    const data = {data: {items: [{token: 'abc'}], total: 2}};
    assert.strictEqual(resolveJsonPath(data, 'data.items[0].token'), 'abc');
    assert.strictEqual(resolveJsonPath(data, '$.data.total'), 2);
    assert.throws(
      () => resolveJsonPath(data, 'data.missing'),
      ScenarioValueError,
    );
  });

  it('resolves literal/cookie/saved/secret sources', async () => {
    const ctx: ScenarioValueContext = {
      cookies: {csrftoken: 'token-1'},
      saved: new Map([['count', 3]]),
      secrets: {password: 'p@ss'},
    };
    assert.strictEqual(
      await resolveScenarioValue({source: 'literal', value: 42}, ctx),
      '42',
    );
    assert.strictEqual(
      await resolveScenarioValue({source: 'cookie', name: 'csrftoken'}, ctx),
      'token-1',
    );
    assert.strictEqual(
      await resolveScenarioValue({source: 'saved', name: 'count'}, ctx),
      '3',
    );
    assert.strictEqual(
      await resolveScenarioValue({source: 'secret', name: 'password'}, ctx),
      'p@ss',
    );
    await assert.rejects(
      resolveScenarioValue({source: 'secret', name: 'nope'}, ctx),
      ScenarioValueError,
    );
  });

  it('redacts secrets recursively, longest first', () => {
    const redact = createSecretRedactor({short: 'abc', long: 'abcdef'});
    assert.deepStrictEqual(redact({text: 'abcdef abc'}), {
      text: '[REDACTED] [REDACTED]',
    });
  });
});

describe('scenario runner', () => {
  it('runs steps, seeds storage, saves response values and captures network', async () => {
    const {adapter, trace} = createFakeAdapter();
    const scenario = baseScenario({
      storage: {local: {theme: 'dark'}},
      capture: {network: true},
      actions: [
        {
          action: 'request',
          method: 'POST',
          path: '/api/items',
          headers: [
            {name: 'X-CSRFToken', value: {source: 'cookie', name: 'csrftoken'}},
          ],
          body: {kind: 'json', value: {name: 'demo'}},
          saveResponse: {as: 'itemId', path: 'data.id'},
        },
        {
          action: 'fill',
          locator: {selector: '#token'},
          value: {source: 'saved', name: 'itemId'},
        },
        {action: 'click', locator: {uid: '1_2'}},
      ],
    });

    const result = await runScenario(scenario, adapter);
    assert.strictEqual(result.status, 'ok');
    assert.strictEqual(result.steps.length, 3);
    assert.deepStrictEqual(result.savedValues, {itemId: 'item-1'});
    assert.deepStrictEqual(trace.storages, [
      {kind: 'local', entries: {theme: 'dark'}},
    ]);
    assert.strictEqual(trace.requests.length, 1);
    assert.strictEqual(
      trace.requests[0].url,
      'http://127.0.0.1:3000/api/items',
    );
    assert.strictEqual(trace.requests[0].headers['X-CSRFToken'], 'token-123');
    assert.deepStrictEqual(trace.locatorActions, ['fill:item-1', 'click:1_2']);
    assert.deepStrictEqual(result.capture?.network, []);
  });

  it('marks remaining steps skipped after first failure', async () => {
    const {adapter} = createFakeAdapter({
      async request() {
        return {
          status: 500,
          url: 'http://127.0.0.1:3000/api/items',
          bodyText: 'oops',
        };
      },
    });
    const scenario = baseScenario({
      actions: [
        {
          action: 'request',
          method: 'POST',
          path: '/api/items',
          saveResponse: {as: 'itemId', path: 'data.id'},
        },
        {action: 'wait_for_timeout', ms: 1},
      ],
    });
    const result = await runScenario(scenario, adapter);
    assert.strictEqual(result.status, 'failed');
    assert.strictEqual(result.steps[0].status, 'failed');
    assert.strictEqual(result.steps[1].status, 'skipped');
  });

  it('fails whole run when initial navigation fails', async () => {
    const {adapter} = createFakeAdapter({
      async goto() {
        throw new Error('navigation failed');
      },
    });
    const result = await runScenario(baseScenario(), adapter);
    assert.strictEqual(result.status, 'failed');
    assert.match(result.error ?? '', /navigation failed/);
    assert.strictEqual(result.steps[0].status, 'skipped');
  });

  it('builds request URLs against the current page', () => {
    assert.strictEqual(
      buildRequestUrl('/api/items', 'http://127.0.0.1:3000/app').toString(),
      'http://127.0.0.1:3000/api/items',
    );
    assert.strictEqual(
      buildRequestUrl(
        'https://example.com/x',
        'http://127.0.0.1:3000',
      ).toString(),
      'https://example.com/x',
    );
  });
});
