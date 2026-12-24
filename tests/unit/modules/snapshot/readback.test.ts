/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {
  checkReadback,
  decideReadbackWarning,
  isSensitiveField,
  probeLocatorSensitivity,
  probeReadbackValue,
  type ReadbackProbe,
} from '../../../../src/modules/snapshot/readback.js';

function textProbe(value: string, maxLength?: number): ReadbackProbe {
  return {
    kind: 'text',
    value,
    ...(maxLength !== undefined ? {maxLength} : {}),
    type: 'text',
  };
}

describe('readback decision (pure)', () => {
  it('returns no warning when the actual value matches the expected value', () => {
    const warning = decideReadbackWarning({
      uid: '1_4',
      target: 'uid=1_4',
      expected: 'alice',
      probe: textProbe('alice'),
    });
    assert.equal(warning, undefined);
  });

  it('reports value_truncated when the value equals the maxlength-truncated expectation', () => {
    const warning = decideReadbackWarning({
      uid: '1_4',
      target: 'uid=1_4',
      expected: 'abcdefghij',
      probe: textProbe('abcdef', 6),
    });
    assert.deepEqual(warning, {
      code: 'value_truncated',
      uid: '1_4',
      target: 'uid=1_4',
      expected: 'abcdefghij',
      actual: 'abcdef',
    });
  });

  it('reports value_rewritten for any other mismatch', () => {
    const warning = decideReadbackWarning({
      uid: '1_5',
      target: 'uid=1_5',
      expected: '13800138000',
      probe: textProbe('138****8000', 11),
    });
    assert.deepEqual(warning, {
      code: 'value_rewritten',
      uid: '1_5',
      target: 'uid=1_5',
      expected: '13800138000',
      actual: '138****8000',
    });
  });

  it('reports element_detached when the element is gone', () => {
    const warning = decideReadbackWarning({
      uid: '1_6',
      target: 'uid=1_6',
      expected: 'x',
      detached: true,
    });
    assert.deepEqual(warning, {
      code: 'element_detached',
      uid: '1_6',
      target: 'uid=1_6',
      expected: 'x',
      actual: null,
    });
  });

  it('reports navigated when the action window navigated, even if a probe exists', () => {
    const warning = decideReadbackWarning({
      uid: '1_7',
      target: 'uid=1_7',
      expected: 'x',
      probe: textProbe('x'),
      navigated: true,
    });
    assert.deepEqual(warning, {
      code: 'navigated',
      uid: '1_7',
      target: 'uid=1_7',
      expected: 'x',
      actual: null,
    });
  });

  it('sets uid to null when locating by selector', () => {
    const warning = decideReadbackWarning({
      target: '#name',
      expected: 'alice',
      probe: textProbe('bob'),
    });
    assert.equal(warning?.code, 'value_rewritten');
    assert.equal(warning?.uid, null);
    assert.deepEqual(Object.keys(warning ?? {}).sort(), [
      'actual',
      'code',
      'expected',
      'target',
      'uid',
    ]);
  });

  it('treats an unavailable probe as no conclusion', () => {
    assert.equal(
      decideReadbackWarning({target: '#name', expected: 'a', probe: undefined}),
      undefined,
    );
  });

  it('accepts select option label/text alternates as a match', () => {
    const probe: ReadbackProbe = {
      kind: 'select',
      value: 'cn',
      alternates: ['中国'],
    };
    assert.equal(
      decideReadbackWarning({target: '#country', expected: '中国', probe}),
      undefined,
    );
    assert.equal(
      decideReadbackWarning({target: '#country', expected: 'cn', probe}),
      undefined,
    );
    const mismatch = decideReadbackWarning({
      target: '#country',
      expected: 'us',
      probe,
    });
    assert.equal(mismatch?.code, 'value_rewritten');
    assert.equal(mismatch?.actual, 'cn');
  });

  it('redacts sensitive fields to value lengths only', () => {
    const warning = decideReadbackWarning({
      uid: '1_9',
      target: 'uid=1_9',
      expected: 'hunter2',
      probe: {...textProbe('hunt'), type: 'password'},
    });
    assert.deepEqual(warning, {
      code: 'value_rewritten',
      uid: '1_9',
      target: 'uid=1_9',
      expected: 7,
      actual: 4,
    });
    assert.equal(JSON.stringify(warning).includes('hunter2'), false);
    assert.equal(JSON.stringify(warning).includes('hunt'), false);
  });

  it('redacts detached and navigated warnings for pre-known sensitive targets', () => {
    assert.deepEqual(
      decideReadbackWarning({
        uid: '1_9',
        target: 'uid=1_9',
        expected: 'hunter2',
        detached: true,
        sensitive: true,
      }),
      {
        code: 'element_detached',
        uid: '1_9',
        target: 'uid=1_9',
        expected: 7,
        actual: null,
      },
    );
  });

  it('keeps sensitive redaction for truncated values too', () => {
    const warning = decideReadbackWarning({
      target: '#pwd',
      expected: 'abcdefghij',
      probe: {...textProbe('abcdef', 6), type: 'password'},
    });
    assert.equal(warning?.code, 'value_truncated');
    assert.equal(warning?.expected, 10);
    assert.equal(warning?.actual, 6);
  });
});

describe('isSensitiveField', () => {
  it('detects password type and sensitive names', () => {
    assert.equal(isSensitiveField({type: 'password'}), true);
    assert.equal(isSensitiveField({type: 'text', name: 'userPassword'}), true);
    assert.equal(
      isSensitiveField({type: 'text', autocomplete: 'current-password'}),
      true,
    );
    assert.equal(isSensitiveField({type: 'text', id: 'apiToken'}), true);
    assert.equal(isSensitiveField({type: 'text', name: 'email'}), false);
    assert.equal(isSensitiveField({}), false);
  });
});

describe('probeReadbackValue (in-page probe)', () => {
  it('reads input value with maxlength and metadata', () => {
    const el = {
      tagName: 'INPUT',
      type: 'text',
      value: 'abc',
      maxLength: 6,
      name: 'nick',
      id: 'nick-input',
      autocomplete: 'off',
    } as unknown as Element;
    assert.deepEqual(probeReadbackValue(el), {
      kind: 'text',
      value: 'abc',
      maxLength: 6,
      type: 'text',
      name: 'nick',
      id: 'nick-input',
      autocomplete: 'off',
    });
  });

  it('reads checkbox state as a boolean string', () => {
    const el = {
      tagName: 'INPUT',
      type: 'checkbox',
      checked: true,
      name: '',
      id: '',
      autocomplete: '',
    } as unknown as Element;
    const probe = probeReadbackValue(el);
    assert.equal(probe.kind, 'toggle');
    assert.equal(probe.value, 'true');
  });

  it('reads select value plus option label/text alternates', () => {
    const el = {
      tagName: 'SELECT',
      value: 'cn',
      selectedOptions: [{label: '中国', textContent: ' 中国 '}],
    } as unknown as Element;
    const probe = probeReadbackValue(el);
    assert.equal(probe.kind, 'select');
    assert.equal(probe.value, 'cn');
    assert.deepEqual(probe.alternates, ['中国', '中国']);
  });

  it('reads contenteditable text content', () => {
    const el = {tagName: 'DIV', textContent: 'hello'} as unknown as Element;
    assert.deepEqual(probeReadbackValue(el), {
      kind: 'contenteditable',
      value: 'hello',
    });
  });
});

describe('readback probes run in the isolated world', () => {
  it('passes isolatedContext=true when evaluating the read-back probe', async () => {
    const seen: Array<{isolated?: boolean}> = [];
    const warning = await checkReadback({
      locator: {
        count: async () => 1,
        first: () => ({
          evaluate: async (
            _fn: (el: Element) => unknown,
            _options?: {timeout?: number},
            isolatedContext?: boolean,
          ) => {
            seen.push({isolated: isolatedContext});
            return textProbe('alice');
          },
        }),
      },
      uid: '1_4',
      target: 'uid=1_4',
      expected: 'alice',
    });
    assert.equal(warning, undefined);
    assert.deepEqual(seen, [{isolated: true}]);
  });

  it('passes isolatedContext=true when probing field sensitivity', async () => {
    const seen: Array<boolean | undefined> = [];
    const sensitive = await probeLocatorSensitivity({
      first: () => ({
        evaluate: async (
          _fn: (el: Element) => unknown,
          _options?: {timeout?: number},
          isolatedContext?: boolean,
        ) => {
          seen.push(isolatedContext);
          return {type: 'password', name: 'pw', id: '', autocomplete: ''};
        },
      }),
    });
    assert.equal(sensitive, true);
    assert.deepEqual(seen, [true]);
  });
});

describe('checkReadback (locator adapter)', () => {
  it('returns undefined when the value matches', async () => {
    const warning = await checkReadback({
      locator: {
        count: async () => 1,
        first: () => ({evaluate: async () => textProbe('alice')}),
      },
      uid: '1_4',
      target: 'uid=1_4',
      expected: 'alice',
    });
    assert.equal(warning, undefined);
  });

  it('reports element_detached when the locator no longer matches', async () => {
    const warning = await checkReadback({
      locator: {count: async () => 0},
      uid: '1_4',
      target: 'uid=1_4',
      expected: 'alice',
    });
    assert.equal(warning?.code, 'element_detached');
  });

  it('reports element_detached when evaluation throws a detached error', async () => {
    const warning = await checkReadback({
      locator: {
        first: () => ({
          evaluate: async () => {
            throw new Error('Element is detached from the DOM');
          },
        }),
      },
      target: '#name',
      expected: 'alice',
    });
    assert.equal(warning?.code, 'element_detached');
  });

  it('stays silent when the locator cannot be read at all', async () => {
    const warning = await checkReadback({
      locator: {},
      target: '#name',
      expected: 'alice',
    });
    assert.equal(warning, undefined);
  });

  it('reports navigated without touching the locator', async () => {
    let evaluated = false;
    const warning = await checkReadback({
      locator: {
        first: () => ({
          evaluate: async () => {
            evaluated = true;
            return textProbe('alice');
          },
        }),
      },
      uid: '1_4',
      target: 'uid=1_4',
      expected: 'alice',
      navigated: true,
    });
    assert.equal(warning?.code, 'navigated');
    assert.equal(evaluated, false);
  });

  it('detects sensitivity via the pre-action probe', async () => {
    const sensitive = await probeLocatorSensitivity({
      first: () => ({
        evaluate: async () => ({
          type: 'password',
          name: 'pw',
          id: '',
          autocomplete: '',
        }),
      }),
    });
    assert.equal(sensitive, true);

    const notSensitive = await probeLocatorSensitivity({
      first: () => ({
        evaluate: async () => ({
          type: 'text',
          name: 'nick',
          id: '',
          autocomplete: '',
        }),
      }),
    });
    assert.equal(notSensitive, false);

    assert.equal(await probeLocatorSensitivity({}), false);
  });
});
