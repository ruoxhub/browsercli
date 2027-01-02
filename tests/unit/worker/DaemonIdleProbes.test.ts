/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import type {PageScreenRecorderState} from '../../../src/modules/browser/CdpScreenRecording.js';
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
});
