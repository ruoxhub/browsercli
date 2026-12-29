/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {IdleTimeoutController} from '../../../src/worker/IdleTimeoutController.js';

describe('IdleTimeoutController', () => {
  it('invokes onIdle once after timeoutMs when not busy', t => {
    t.mock.timers.enable({apis: ['setTimeout']});
    let idleCalls = 0;
    const ctrl = new IdleTimeoutController({
      timeoutMs: 1000,
      isBusy: () => false,
      onIdle: () => {
        idleCalls++;
      },
    });
    t.after(() => ctrl.dispose());

    ctrl.start();
    t.mock.timers.tick(999);
    assert.equal(idleCalls, 0);

    t.mock.timers.tick(1);
    assert.equal(idleCalls, 1);

    // Must not fire again even if time advances or touch is called
    ctrl.touch();
    t.mock.timers.tick(5000);
    assert.equal(idleCalls, 1);
  });

  it('does not schedule when timeoutMs is 0', t => {
    t.mock.timers.enable({apis: ['setTimeout']});
    let idleCalls = 0;
    const ctrl = new IdleTimeoutController({
      timeoutMs: 0,
      isBusy: () => false,
      onIdle: () => {
        idleCalls++;
      },
    });
    t.after(() => ctrl.dispose());

    ctrl.start();
    ctrl.touch();
    t.mock.timers.tick(60_000);
    assert.equal(idleCalls, 0);
  });

  it('touch() resets the countdown for a full timeoutMs window', t => {
    t.mock.timers.enable({apis: ['setTimeout']});
    let idleCalls = 0;
    const ctrl = new IdleTimeoutController({
      timeoutMs: 1000,
      isBusy: () => false,
      onIdle: () => {
        idleCalls++;
      },
    });
    t.after(() => ctrl.dispose());

    ctrl.start();
    t.mock.timers.tick(700);
    ctrl.touch();

    t.mock.timers.tick(700);
    assert.equal(idleCalls, 0);

    t.mock.timers.tick(300);
    assert.equal(idleCalls, 1);
  });

  it('extends a full timeoutMs cycle when isBusy() is true at expiry and fires once idle', t => {
    t.mock.timers.enable({apis: ['setTimeout']});
    let busy = true;
    let idleCalls = 0;
    const ctrl = new IdleTimeoutController({
      timeoutMs: 1000,
      isBusy: () => busy,
      onIdle: () => {
        idleCalls++;
      },
    });
    t.after(() => ctrl.dispose());

    ctrl.start();
    t.mock.timers.tick(1000);
    assert.equal(idleCalls, 0);

    // Still busy for another cycle
    t.mock.timers.tick(1000);
    assert.equal(idleCalls, 0);

    // Becomes idle mid-cycle; should still wait full rescheduled cycle
    busy = false;
    t.mock.timers.tick(999);
    assert.equal(idleCalls, 0);

    t.mock.timers.tick(1);
    assert.equal(idleCalls, 1);
  });

  it('supports immediate hot-reload via updateTimeout (positive -> 0 -> positive and positive -> shorter)', t => {
    t.mock.timers.enable({apis: ['setTimeout']});
    let idleCalls = 0;
    const ctrl = new IdleTimeoutController({
      timeoutMs: 1000,
      isBusy: () => false,
      onIdle: () => {
        idleCalls++;
      },
    });
    t.after(() => ctrl.dispose());

    ctrl.start();
    t.mock.timers.tick(500);

    // Disable immediately (>0 -> 0)
    ctrl.updateTimeout(0);
    t.mock.timers.tick(10_000);
    assert.equal(idleCalls, 0);

    // Re-enable immediately (0 -> >0)
    ctrl.updateTimeout(400);
    t.mock.timers.tick(399);
    assert.equal(idleCalls, 0);

    // Change positive -> shorter positive restarts immediately
    ctrl.updateTimeout(200);
    t.mock.timers.tick(199);
    assert.equal(idleCalls, 0);
    t.mock.timers.tick(1);
    assert.equal(idleCalls, 1);
  });

  it('dispose() stops pending timer and blocks further activity', t => {
    t.mock.timers.enable({apis: ['setTimeout']});
    let idleCalls = 0;
    const ctrl = new IdleTimeoutController({
      timeoutMs: 500,
      isBusy: () => false,
      onIdle: () => {
        idleCalls++;
      },
    });

    ctrl.start();
    t.mock.timers.tick(250);
    ctrl.dispose();

    ctrl.touch();
    ctrl.updateTimeout(100);
    ctrl.start();
    t.mock.timers.tick(10_000);
    assert.equal(idleCalls, 0);
  });

  it('does not overflow setTimeout when timeoutMs exceeds 32-bit signed max', async t => {
    let idleCalls = 0;
    const ctrl = new IdleTimeoutController({
      timeoutMs: 3_000_000_000,
      isBusy: () => false,
      onIdle: () => {
        idleCalls++;
      },
    });
    t.after(() => ctrl.dispose());

    ctrl.start();
    await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(idleCalls, 0);
  });

  it('treats throwing isBusy probe as busy and reschedules without crashing', t => {
    t.mock.timers.enable({apis: ['setTimeout']});
    let idleCalls = 0;
    let shouldThrow = true;
    const ctrl = new IdleTimeoutController({
      timeoutMs: 500,
      isBusy: () => {
        if (shouldThrow) throw new Error('probe failed');
        return false;
      },
      onIdle: () => {
        idleCalls++;
      },
    });

    ctrl.start();
    t.mock.timers.tick(500);
    assert.equal(idleCalls, 0);

    shouldThrow = false;
    t.mock.timers.tick(500);
    assert.equal(idleCalls, 1);
    ctrl.dispose();
  });
});
