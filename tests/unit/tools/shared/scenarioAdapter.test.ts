/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */
import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {createScenarioAdapter} from '../../../../src/tools/shared/scenarioAdapter.js';
import {
  fakeFormElement,
  fakeFormLocator,
} from '../../helpers/fakeFormControl.js';

function adapterFor(locator: unknown) {
  const frame = {locator: () => locator};
  return createScenarioAdapter({
    rawPage: {},
    getSelectedFrameOrNull: () => frame,
  } as never);
}

describe('scenarioAdapter.fill', () => {
  it('toggles a checkbox through setChecked instead of a raw fill', async () => {
    const el = fakeFormElement({tag: 'input', type: 'checkbox'});
    const locator = fakeFormLocator(el);

    await adapterFor(locator).resolveLocator({selector: '#agree'}).fill('true');

    assert.equal(el.checked, true);
    assert.deepEqual(
      locator.calls.filter(
        c => c.method !== 'count' && c.method !== 'evaluate',
      ),
      [{method: 'setChecked', args: [true, {timeout: 10000}]}],
    );
  });

  it('selects an option on <select> through selectOption', async () => {
    const el = fakeFormElement({tag: 'select'});
    const locator = fakeFormLocator(el);

    await adapterFor(locator).resolveLocator({selector: '#country'}).fill('cn');

    assert.equal(el.value, 'cn');
    assert.equal(
      locator.calls.some(c => c.method === 'fill'),
      false,
    );
  });

  it('keeps plain text inputs on locator.fill', async () => {
    const el = fakeFormElement({tag: 'input'});
    const locator = fakeFormLocator(el);

    await adapterFor(locator).resolveLocator({selector: '#name'}).fill('alice');

    assert.equal(el.value, 'alice');
  });

  it('waits for the element to attach before classifying it', async () => {
    const order: string[] = [];
    const locator = fakeFormLocator(fakeFormElement({tag: 'input'}));
    const waiting = {
      ...locator,
      waitFor: async (options: unknown) => {
        order.push(`waitFor:${JSON.stringify(options)}`);
      },
      count: async () => {
        order.push('count');
        return 1;
      },
    };

    await adapterFor(waiting).resolveLocator({selector: '#late'}).fill('x');

    assert.deepEqual(order, ['waitFor:{"state":"attached"}', 'count']);
  });

  it('fails instead of silently passing when the element is missing', async () => {
    const locator = fakeFormLocator(fakeFormElement({tag: 'input'}), {
      counts: [0],
    });

    await assert.rejects(
      adapterFor(locator).resolveLocator({selector: '#gone'}).fill('x'),
      /Element not found: #gone/,
    );
  });
});
