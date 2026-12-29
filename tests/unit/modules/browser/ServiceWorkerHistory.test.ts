/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import assert from 'node:assert/strict';
import {it} from 'node:test';

import {ServiceWorkerHistory} from '../../../../src/modules/browser/ServiceWorkerHistory.js';

it('bounds each registration across restarts and never recycles expired message IDs', () => {
  const history = new ServiceWorkerHistory(2, 4096);
  const run = {serviceWorkerId: 'a', targetId: 't', runId: 1};
  history.console(run, {type: 'log', message: 'first'});
  const {
    messages: [first],
  } = history.messages('a', {});
  history.console({...run, runId: 2}, {type: 'log', message: 'second'});
  history.console({...run, runId: 2}, {type: 'log', message: 'third'});
  assert.deepEqual(
    history.messages('a', {}).messages.map(m => m.message),
    ['second', 'third'],
  );
  assert.throws(() => history.message('a', first.msgid), /过期/);
  history.console(
    {...run, serviceWorkerId: 'b'},
    {type: 'log', message: 'x'.repeat(3900)},
  );
  assert.equal(history.messages('a', {}).total, 0);
  assert.equal(history.messages('b', {}).total, 1);
  history.remove('b');
  assert.equal(history.messages('b', {}).total, 0);
});
