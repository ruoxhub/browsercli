/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {describe, it, mock} from 'node:test';

import {ErrorCodes} from '../../../src/utils/errors.js';
import {PageHealthTracker} from '../../../src/worker/context/PageHealthTracker.js';
import {
  type ExecutionGateInput,
  type GateTargetPage,
  ToolExecutionGate,
} from '../../../src/worker/ToolExecutionGate.js';

const missingPage = {
  code: ErrorCodes.PAGE_REQUIRED,
  retryable: false,
  recovery: {
    tool: 'list_pages',
    command: 'browsercli list_pages',
    reason: 'List or open a page first.',
  },
};
const disconnected = {code: ErrorCodes.BROWSER_REQUIRED, retryable: false};

function fixture() {
  const health = new PageHealthTracker();
  const ensureDebugger = mock.fn(async () => undefined);
  const page: GateTargetPage = {
    id: '2',
    rawPage: {},
    getSelectedFrameOrNull: () => ({}),
    getExistingDebugger: () => undefined,
    ensureDebugger,
  };
  const session = {isBrowserConnected: () => true};
  const gate = new ToolExecutionGate(session, health);
  const check = (input: Partial<ExecutionGateInput>) =>
    gate.assertCanExecute({
      toolName: 'probe',
      tool: {scope: 'browser'},
      ...input,
    });
  return {check, session, health, page, ensureDebugger};
}

describe('ToolExecutionGate', () => {
  for (const [name, input] of Object.entries({
    'requirements.page': {requirements: {page: 'selected'}},
    'page scope': {tool: {scope: 'page'}},
    'legacy requiresPage': {
      legacyPrerequisites: [{condition: 'requiresPage', fix: 'legacy'}],
    },
  } satisfies Record<string, Partial<ExecutionGateInput>>)) {
    it(name + ' requires a live page with list_pages recovery', () => {
      const {check, page} = fixture();
      assert.throws(() => check(input), missingPage);
      assert.throws(
        () => check({...input, targetPage: {...page, isClosed: () => true}}),
        missingPage,
      );
      check({...input, targetPage: page});
      check({...input, isServiceWorkerQuery: true});
    });
  }

  it('allows offline page tools unless an explicit requirement applies', () => {
    const {check} = fixture();
    const tool = {scope: 'page', requirePage: false} as const;
    check({tool});
    assert.throws(
      () => check({tool, requirements: {page: 'selected'}}),
      missingPage,
    );
  });

  it('checks connection, page, frame, health, debugger and dialog in order', () => {
    const {check, session, health, page, ensureDebugger} = fixture();
    const input: ExecutionGateInput = {
      toolName: 'probe',
      tool: {scope: 'page', blockedByDialog: true},
      requirements: {
        browser: 'connected',
        frame: 'selected',
        debugger: 'running',
      },
    };
    session.isBrowserConnected = () => false;
    assert.throws(() => check(input), disconnected);
    session.isBrowserConnected = () => true;
    assert.throws(() => check(input), missingPage);
    const targetPage = {
      ...page,
      getDialog: () => ({type: () => 'alert', message: () => 'blocked'}),
      getExistingDebugger: () => ({isPaused: () => true}),
    };
    health.markUnresponsive(page.id);
    assert.throws(
      () =>
        check({
          ...input,
          targetPage: {...targetPage, getSelectedFrameOrNull: () => null},
        }),
      {code: ErrorCodes.FRAME_REQUIRED, retryable: false},
    );
    assert.throws(() => check({...input, targetPage}), {
      code: ErrorCodes.PAGE_UNRESPONSIVE,
      retryable: true,
    });
    assert.throws(
      () =>
        check({
          ...input,
          targetPage,
          requirements: {...input.requirements, recovery: true},
        }),
      {
        code: ErrorCodes.DEBUGGER_PAUSED,
        retryable: true,
        recovery: {
          tool: 'resume',
          command: 'browsercli resume',
          reason: 'Resume execution or evaluate the current call frame.',
        },
      },
    );
    health.recordSuccess(page.id);
    const paused = {debugger: 'paused'} as const;
    assert.throws(() => check({...input, targetPage, requirements: paused}), {
      code: ErrorCodes.PREREQUISITE,
      retryable: false,
      recovery: {
        tool: 'handle_dialog',
        command: 'browsercli handle_dialog --action accept',
        reason: 'Accept or dismiss the open dialog before retrying.',
      },
    });
    check({targetPage, requirements: paused});
    assert.equal(ensureDebugger.mock.callCount(), 0);
  });

  it('treats a detached debugger as running without enabling it', () => {
    const {check, page, ensureDebugger} = fixture();
    for (const targetPage of [
      page,
      {...page, getExistingDebugger: () => ({isPaused: () => false})},
    ]) {
      check({targetPage, requirements: {debugger: 'running'}});
      assert.throws(
        () => check({targetPage, requirements: {debugger: 'paused'}}),
        {
          code: ErrorCodes.DEBUGGER_NOT_PAUSED,
          retryable: false,
          recovery: {
            tool: 'pause',
            command: 'browsercli pause',
            reason: 'Pause page execution before inspecting call frames.',
          },
        },
      );
    }
    assert.equal(ensureDebugger.mock.callCount(), 0);
  });

  for (const [name, input] of Object.entries({
    available: {requirements: {debugger: 'available'}},
    requiresDebugger: {
      legacyPrerequisites: [{condition: 'requiresDebugger', fix: 'legacy'}],
    },
  } satisfies Record<string, Partial<ExecutionGateInput>>)) {
    it(
      name +
        ' requires a connected browser and a live, debugger-capable page without attaching',
      () => {
        const {check, session, page, ensureDebugger} = fixture();
        session.isBrowserConnected = () => false;
        assert.throws(() => check(input), disconnected);
        session.isBrowserConnected = () => true;
        assert.throws(() => check(input), missingPage);
        assert.throws(
          () => check({...input, targetPage: {...page, isClosed: () => true}}),
          missingPage,
        );
        assert.throws(
          () =>
            check({...input, targetPage: {...page, ensureDebugger: undefined}}),
          {code: ErrorCodes.PREREQUISITE, retryable: false},
        );
        check({...input, targetPage: page});
        check({
          ...input,
          targetPage: {
            ...page,
            ensureDebugger: undefined,
            getExistingDebugger: () => ({isPaused: () => true}),
          },
        });
        assert.equal(ensureDebugger.mock.callCount(), 0);
      },
    );
  }
});
