/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {WsHub, type MinimalWebSocket} from '../../../src/ipc/eventHub.js';
import type {PageScreenRecorderState} from '../../../src/modules/browser/CdpScreenRecording.js';
import {IdleTimeoutController} from '../../../src/worker/IdleTimeoutController.js';
import {JobStore} from '../../../src/worker/JobStore.js';
import {SessionContext} from '../../../src/worker/SessionContext.js';

function createFakePage(options?: {
  onNewCdpSession?: () => void;
  cdpSend?: (method: string) => Promise<unknown>;
  cdpOn?: (event: string, listener: (payload: unknown) => void) => void;
}) {
  const fakeCdp = {
    send: options?.cdpSend ?? (async () => ({})),
    on: options?.cdpOn ?? (() => undefined),
    off: () => undefined,
    detach: async () => undefined,
  };
  return {
    mainFrame: () => ({}),
    isClosed: () => false,
    on: () => undefined,
    off: () => undefined,
    context: () => ({
      newCDPSession: async () => {
        options?.onNewCdpSession?.();
        return fakeCdp;
      },
    }),
  };
}

describe('JobStore.hasActiveJobs', () => {
  it('returns true for pending and running jobs, false once finalized', () => {
    const store = new JobStore();
    assert.equal(store.hasActiveJobs(), false);

    const pending = store.create('s1', 'tool_a', {});
    assert.equal(store.hasActiveJobs(), true);

    store.markRunning(pending.jobId);
    assert.equal(store.hasActiveJobs(), true);

    store.complete(pending.jobId, {ok: true});
    assert.equal(store.hasActiveJobs(), false);

    const failed = store.create('s1', 'tool_b', {});
    store.fail(failed.jobId, {code: 'ERR', message: 'boom'});
    assert.equal(store.hasActiveJobs(), false);

    const cancelled = store.create('s1', 'tool_c', {});
    store.cancel(cancelled.jobId, {code: 'JOB_CANCELLED', message: 'cancel'});
    assert.equal(store.hasActiveJobs(), false);
  });
});

describe('SessionContext read-only idle exemption probes', () => {
  it('hasPausedDebugger() does not lazily enable CDP Debugger and reflects paused state', async () => {
    const session = new SessionContext();
    let cdpSessionCreations = 0;
    const listeners = new Map<string, Array<(payload: unknown) => void>>();
    const page = createFakePage({
      onNewCdpSession: () => {
        cdpSessionCreations++;
      },
      cdpOn: (event, listener) => {
        const list = listeners.get(event) ?? [];
        list.push(listener);
        listeners.set(event, list);
      },
    });
    const bp = session.getOrCreateBrowserPage(page as never);

    // Must not lazily create a CDP session
    assert.equal(session.hasPausedDebugger(), false);
    assert.equal(cdpSessionCreations, 0);

    // Enable debugger and simulate Debugger.paused / Debugger.resumed
    await bp.ensureDebugger();
    assert.equal(cdpSessionCreations, 1);
    assert.equal(session.hasPausedDebugger(), false);

    for (const cb of listeners.get('Debugger.paused') ?? []) {
      cb({
        callFrames: [],
        reason: 'other',
      });
    }
    assert.equal(session.hasPausedDebugger(), true);

    for (const cb of listeners.get('Debugger.resumed') ?? []) {
      cb({});
    }
    assert.equal(session.hasPausedDebugger(), false);
  });

  it('hasActiveScreenRecording() returns true only when a non-stopping recorder exists', () => {
    const session = new SessionContext();
    const bp = session.getOrCreateBrowserPage(createFakePage() as never);

    assert.equal(session.hasActiveScreenRecording(), false);

    const recorder: PageScreenRecorderState = {
      recorder: {stop: async () => undefined},
      filePath: '/tmp/rec.mp4',
      startedAt: Date.now(),
      maxDurationMs: 60_000,
    };
    bp.setPageScreenRecorderState(recorder);
    assert.equal(session.hasActiveScreenRecording(), true);

    recorder.stopping = Promise.resolve({} as never);
    assert.equal(session.hasActiveScreenRecording(), false);

    bp.setPageScreenRecorderState(null);
    assert.equal(session.hasActiveScreenRecording(), false);
  });

  it('IdleTimeoutController extends across all 4 busy exemption categories and fires once all clear', async t => {
    t.mock.timers.enable({apis: ['setTimeout']});
    const session = new SessionContext();
    const jobStore = new JobStore();
    const wsHub = new WsHub();
    const listeners = new Map<string, Array<(payload: unknown) => void>>();
    const bp = session.getOrCreateBrowserPage(
      createFakePage({
        cdpOn: (event, listener) => {
          const list = listeners.get(event) ?? [];
          list.push(listener);
          listeners.set(event, list);
        },
      }) as never,
    );

    let idleCount = 0;
    const ctrl = new IdleTimeoutController({
      timeoutMs: 1000,
      isBusy: () => {
        const activity = session.activityCoordinator.getState();
        return (
          activity.activeTools > 0 ||
          activity.browserOperation !== undefined ||
          jobStore.hasActiveJobs() ||
          wsHub.hasActiveSubscribers() ||
          session.hasPausedDebugger() ||
          session.hasActiveScreenRecording()
        );
      },
      onIdle: () => {
        idleCount++;
      },
    });
    t.after(() => ctrl.dispose());
    ctrl.start();

    // Exemption 1: active job
    const job = jobStore.create('s1', 'long_tool', {});
    t.mock.timers.tick(1000);
    assert.equal(idleCount, 0);
    jobStore.complete(job.jobId, 'done');

    // Exemption 2: active IPC subscriber
    const ws: MinimalWebSocket = {readyState: 1, send: () => undefined};
    wsHub.subscribe(ws, 'tool.invoke');
    t.mock.timers.tick(1000);
    assert.equal(idleCount, 0);
    wsHub.handleDisconnect(ws);

    // Exemption 3: paused debugger
    await bp.ensureDebugger();
    for (const cb of listeners.get('Debugger.paused') ?? []) {
      cb({callFrames: [], reason: 'other'});
    }
    t.mock.timers.tick(1000);
    assert.equal(idleCount, 0);
    for (const cb of listeners.get('Debugger.resumed') ?? []) {
      cb({});
    }

    // Exemption 4: active screen recording
    bp.setPageScreenRecorderState({
      recorder: {stop: async () => undefined},
      filePath: '/tmp/rec.mp4',
      startedAt: Date.now(),
      maxDurationMs: 60_000,
    });
    t.mock.timers.tick(1000);
    assert.equal(idleCount, 0);
    bp.setPageScreenRecorderState(null);

    // All clear: fires after next full cycle
    t.mock.timers.tick(1000);
    assert.equal(idleCount, 1);
  });
});
