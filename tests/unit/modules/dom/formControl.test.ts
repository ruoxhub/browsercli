/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {
  fillControl,
  isSensitiveField,
  parseToggleBoolean,
  probeFormControl,
} from '../../../../src/modules/dom/formControl.js';
import {
  fakeFormElement,
  fakeFormLocator,
} from '../../helpers/fakeFormControl.js';

describe('parseToggleBoolean', () => {
  it('normalizes every boolean alias case-insensitively', () => {
    for (const value of ['true', '1', 'yes', 'on', 'checked', ' YES ']) {
      assert.equal(parseToggleBoolean(value), true, value);
    }
    for (const value of ['false', '0', 'no', 'off', 'unchecked', 'Off']) {
      assert.equal(parseToggleBoolean(value), false, value);
    }
    for (const value of ['', 'maybe', '2', 'truthy']) {
      assert.equal(parseToggleBoolean(value), undefined, value);
    }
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

describe('probeFormControl (in-page probe)', () => {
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
    assert.deepEqual(probeFormControl(el), {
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
    const probe = probeFormControl(el);
    assert.equal(probe.kind, 'toggle');
    assert.equal(probe.value, 'true');
  });

  it('reads select value plus option label/text alternates', () => {
    const el = {
      tagName: 'SELECT',
      value: 'cn',
      selectedOptions: [{label: '中国', textContent: ' 中国 '}],
    } as unknown as Element;
    const probe = probeFormControl(el);
    assert.equal(probe.kind, 'select');
    assert.equal(probe.value, 'cn');
    assert.deepEqual(probe.alternates, ['中国', '中国']);
  });

  it('reads contenteditable text content', () => {
    const el = {tagName: 'DIV', textContent: 'hello'} as unknown as Element;
    assert.deepEqual(probeFormControl(el), {
      kind: 'contenteditable',
      value: 'hello',
    });
  });
});

describe('probeFormControl (ARIA toggles)', () => {
  it('classifies role="switch" as a toggle and reads aria-checked', () => {
    const el = fakeFormElement({
      tag: 'div',
      text: '开启',
      attrs: {role: 'switch', 'aria-checked': 'true'},
    });
    assert.deepEqual(probeFormControl(el as unknown as Element), {
      kind: 'toggle',
      value: 'true',
      role: 'switch',
    });
  });

  it('treats a missing or mixed aria-checked as unchecked', () => {
    for (const checked of [undefined, 'mixed']) {
      const el = fakeFormElement({
        tag: 'div',
        attrs: {
          role: 'checkbox',
          ...(checked ? {'aria-checked': checked} : {}),
        },
      });
      assert.equal(probeFormControl(el as unknown as Element).value, 'false');
    }
  });

  it('keeps non-toggle roles as contenteditable text', () => {
    const el = fakeFormElement({
      tag: 'div',
      text: 'hi',
      attrs: {role: 'textbox'},
    });
    assert.equal(
      probeFormControl(el as unknown as Element).kind,
      'contenteditable',
    );
  });
});

describe('fillControl', () => {
  it('fills a text input with a bounded action and reports non-sensitive', async () => {
    const el = fakeFormElement({tag: 'input', name: 'nick'});
    const locator = fakeFormLocator(el);

    const result = await fillControl(locator, 'alice', {timeoutMs: 20});

    assert.deepEqual(result, {
      found: true,
      kind: 'text',
      isSelect: false,
      isToggle: false,
      sensitive: false,
    });
    assert.deepEqual(
      locator.calls.map(c => c.method),
      ['count', 'evaluate', 'fill'],
    );
    assert.deepEqual(locator.calls[2]!.args, ['alice', {timeout: 20}]);
    assert.equal(el.value, 'alice');
  });

  it('runs the classification probe in the isolated world', async () => {
    const locator = fakeFormLocator(fakeFormElement({tag: 'input'}));
    await fillControl(locator, 'alice');
    const probes = locator.calls.filter(c => c.method === 'evaluate');
    assert.deepEqual(probes, [{method: 'evaluate', args: [undefined, true]}]);
  });

  it('flags sensitive fields from the same pre-action probe', async () => {
    for (const init of [
      {tag: 'input', type: 'password'},
      {tag: 'input', name: 'apiToken'},
      {tag: 'input', autocomplete: 'current-password'},
    ]) {
      const result = await fillControl(
        fakeFormLocator(fakeFormElement(init)),
        'x',
      );
      assert.equal(result.sensitive, true, JSON.stringify(init));
    }
  });

  it('returns found=false without acting when nothing matches', async () => {
    const locator = fakeFormLocator(fakeFormElement({tag: 'input'}), {
      counts: [0],
    });
    const result = await fillControl(locator, 'alice');
    assert.equal(result.found, false);
    assert.deepEqual(
      locator.calls.map(c => c.method),
      ['count'],
    );
  });

  it('rejects a stalled query at its deadline', async () => {
    const locator = {
      count: async () => await new Promise<never>(() => undefined),
      fill: async () => undefined,
    };
    await assert.rejects(
      fillControl(locator, 'alice', {timeoutMs: 10}),
      /查找表单元素 超时 \(10ms\)/,
    );
  });

  it('routes <select> through selectOption', async () => {
    const el = fakeFormElement({tag: 'select'});
    const locator = fakeFormLocator(el);
    const result = await fillControl(locator, 'cn');
    assert.equal(result.isSelect, true);
    assert.equal(el.value, 'cn');
    assert.equal(
      locator.calls.some(c => c.method === 'fill'),
      false,
    );
  });

  it('toggles native and ARIA controls via setChecked for boolean aliases', async () => {
    const checkbox = fakeFormElement({tag: 'input', type: 'checkbox'});
    const sw = fakeFormElement({
      tag: 'div',
      attrs: {role: 'switch', 'aria-checked': 'true'},
    });
    const a = await fillControl(fakeFormLocator(checkbox), 'yes');
    const b = await fillControl(fakeFormLocator(sw), 'off');
    assert.equal(a.isToggle, true);
    assert.equal(checkbox.checked, true);
    assert.equal(b.isToggle, true);
    assert.equal(sw.attrs['aria-checked'], 'false');
  });

  it('falls back to fill for a toggle with a non-boolean value', async () => {
    const el = fakeFormElement({tag: 'input', type: 'checkbox'});
    const locator = fakeFormLocator(el);
    await fillControl(locator, 'maybe');
    assert.deepEqual(
      locator.calls.filter(c => c.method === 'fill').map(c => c.args[0]),
      ['maybe'],
    );
  });

  it('falls back to fill when the probe fails', async () => {
    const filled: string[] = [];
    const locator = {
      count: async () => 1,
      evaluate: async () => {
        throw new Error('Execution context was destroyed');
      },
      fill: async (value: string) => {
        filled.push(value);
      },
    };
    const result = await fillControl(locator, 'alice');
    assert.equal(result.kind, 'text');
    assert.equal(result.sensitive, false);
    assert.deepEqual(filled, ['alice']);
  });
});
