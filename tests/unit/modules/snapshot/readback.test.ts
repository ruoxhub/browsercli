/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import type {ControlSnapshot} from '../../../../src/modules/dom/formControl.js';
import {
  checkReadback,
  decideReadbackWarning,
} from '../../../../src/modules/snapshot/readback.js';

function textProbe(value: string, maxLength?: number): ControlSnapshot {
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
    const probe: ControlSnapshot = {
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

describe('decideReadbackWarning (toggle normalization)', () => {
  const checkbox = (value: 'true' | 'false') => ({
    kind: 'toggle' as const,
    value,
    type: 'checkbox',
  });

  for (const [expected, actual] of [
    ['yes', 'true'],
    ['1', 'true'],
    ['on', 'true'],
    ['checked', 'true'],
    [' TRUE ', 'true'],
    ['no', 'false'],
    ['0', 'false'],
    ['off', 'false'],
    ['unchecked', 'false'],
  ] as const) {
    it(`treats "${expected}" as a match for a ${actual} toggle`, () => {
      assert.equal(
        decideReadbackWarning({
          target: '#agree',
          expected,
          probe: checkbox(actual),
        }),
        undefined,
      );
    });
  }

  it('still reports value_rewritten when the toggle state differs', () => {
    assert.deepEqual(
      decideReadbackWarning({
        target: '#agree',
        expected: 'on',
        probe: checkbox('false'),
      }),
      {
        code: 'value_rewritten',
        uid: null,
        target: '#agree',
        expected: 'on',
        actual: 'false',
      },
    );
  });

  it('does not normalize booleans for text controls', () => {
    assert.equal(
      decideReadbackWarning({
        target: '#nick',
        expected: 'yes',
        probe: textProbe('true'),
      })?.code,
      'value_rewritten',
    );
  });
});

describe('checkReadback (ARIA toggles)', () => {
  function ariaLocator(role: string, ariaChecked: string) {
    const el = {
      tagName: 'DIV',
      textContent: '开启',
      getAttribute: (name: string) =>
        name === 'role' ? role : name === 'aria-checked' ? ariaChecked : null,
    };
    return {
      count: async () => 1,
      first: () => ({
        evaluate: async (fn: (node: Element) => unknown) =>
          fn(el as unknown as Element),
      }),
    };
  }

  for (const role of ['switch', 'checkbox', 'radio']) {
    it(`reads role="${role}" state from aria-checked`, async () => {
      assert.equal(
        await checkReadback({
          locator: ariaLocator(role, 'true'),
          target: '#t',
          expected: 'true',
        }),
        undefined,
      );
      assert.equal(
        (
          await checkReadback({
            locator: ariaLocator(role, 'false'),
            target: '#t',
            expected: 'true',
          })
        )?.actual,
        'false',
      );
    });
  }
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
});
