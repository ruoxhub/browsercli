/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import type {CDPSession} from '../../third_party/index.js';
import {logger} from '../../utils/logger.js';

import type {DebuggerPausedEvent, PausedState} from './types.js';

export class ExecutionController {
  private pausedState: PausedState | null = null;
  private pausedResolvers: Array<(state: PausedState) => void> = [];
  private resumedListener: (() => void) | null = null;

  constructor(private getCDPSession: () => CDPSession) {}

  attachListeners(session: CDPSession): void {
    this.resumedListener = () => {
      this.pausedState = null;
    };
    session.on('Debugger.resumed', this.resumedListener);
  }

  detachListeners(session: CDPSession): void {
    if (this.resumedListener) {
      session.off('Debugger.resumed', this.resumedListener);
      this.resumedListener = null;
    }
  }

  clearState(): void {
    this.pausedState = null;
    this.pausedResolvers = [];
  }

  async pause(): Promise<void> {
    await this.getCDPSession().send('Debugger.pause');
  }

  async resume(): Promise<void> {
    await this.getCDPSession().send('Debugger.resume');
    this.pausedState = null;
  }

  private async step(
    method: 'Debugger.stepInto' | 'Debugger.stepOver' | 'Debugger.stepOut',
  ): Promise<void> {
    // Clear stale pre-step pausedState before sending CDP step so callers wait for the post-step pause event (S4),
    // while preserving any new Debugger.paused delivered before send() resolves.
    const prev = this.pausedState;
    this.pausedState = null;
    try {
      await this.getCDPSession().send(method);
    } catch (err) {
      if (this.pausedState === null) this.pausedState = prev;
      throw err;
    }
  }

  stepInto(): Promise<void> {
    return this.step('Debugger.stepInto');
  }
  stepOver(): Promise<void> {
    return this.step('Debugger.stepOver');
  }
  stepOut(): Promise<void> {
    return this.step('Debugger.stepOut');
  }
  getPausedState(): PausedState | null {
    return this.pausedState;
  }
  isPaused(): boolean {
    return this.pausedState !== null;
  }

  async waitForPaused(timeout = 30000): Promise<PausedState> {
    if (this.pausedState) return this.pausedState;
    return new Promise((resolve, reject) => {
      const resolver = (state: PausedState): void => {
        clearTimeout(timer);
        resolve(state);
      };
      const timer = setTimeout(() => {
        const idx = this.pausedResolvers.indexOf(resolver);
        if (idx > -1) this.pausedResolvers.splice(idx, 1);
        reject(new Error('Timeout waiting for paused event'));
      }, timeout);
      this.pausedResolvers.push(resolver);
    });
  }

  async evaluateOnCallFrame(params: {
    callFrameId: string;
    expression: string;
    returnByValue?: boolean;
    generatePreview?: boolean;
  }) {
    if (!this.pausedState) throw new Error('Not in paused state');
    const res = await this.getCDPSession().send(
      'Debugger.evaluateOnCallFrame',
      {
        callFrameId: params.callFrameId,
        expression: params.expression,
        returnByValue: params.returnByValue !== false,
        generatePreview: params.generatePreview ?? true,
      },
    );
    const r = res.result;
    return {
      result: {
        type: r.type,
        ...(r.subtype !== undefined && {subtype: r.subtype}),
        ...(r.className !== undefined && {className: r.className}),
        ...(r.value !== undefined && {value: r.value}),
        ...(r.description !== undefined && {description: r.description}),
        ...(r.objectId !== undefined && {objectId: r.objectId}),
      },
      exceptionDetails: res.exceptionDetails
        ? {
            text: res.exceptionDetails.text,
            exception: res.exceptionDetails.exception
              ? {
                  type: res.exceptionDetails.exception.type,
                  value: res.exceptionDetails.exception.value,
                  description: res.exceptionDetails.exception.description,
                }
              : undefined,
          }
        : undefined,
    };
  }

  setPausedState(params: DebuggerPausedEvent): PausedState {
    this.pausedState = {
      callFrames: params.callFrames,
      reason: params.reason,
      data: params.data,
      hitBreakpoints: params.hitBreakpoints,
      timestamp: Date.now(),
    };
    logger.info('Execution paused', {
      reason: params.reason,
      location: params.callFrames[0]?.location,
      hitBreakpoints: params.hitBreakpoints,
    });
    for (const resolver of this.pausedResolvers) resolver(this.pausedState);
    this.pausedResolvers = [];
    return this.pausedState;
  }
}
