/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  createFakeBrowserPage,
  createFakeResponse,
} from '../../helpers/fakeBrowserFixtures.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import {globalInteractionRecorder} from '../../../../src/modules/recorder/InteractionRecorder.js';
import {recordStart, recordStop} from '../../../../src/tools/recorder.js';

function captureResponse() {
  return createFakeResponse();
}

test('recordStart and recordStop cycle captures evidence correctly', async () => {
  let exposedFn: ((payload: unknown) => Promise<void>) | null = null;

  const mockPage = createFakeBrowserPage({
    exposeFunction: async (
      _name: string,
      fn: (payload: unknown) => Promise<void>,
    ) => {
      exposedFn = fn;
    },
    evaluate: async (_fn: unknown) => {
      // noop
    },
  });

  // 1. Start recording
  const startOut = captureResponse();
  await recordStart.handler(
    {page: {rawPage: mockPage} as never, params: {}},
    startOut.response as any,
    {} as never,
  );

  assert.equal(startOut.structuredContent?.success, true);
  const recId = startOut.structuredContent?.recordingId;
  assert.ok(recId);
  assert.equal(globalInteractionRecorder.isActive(), true);

  // 2. Simulate page event calling exposed bridge
  assert.ok(exposedFn);
  await (exposedFn as (payload: unknown) => Promise<void>)({
    id: 'step_1',
    type: 'click',
    target: {tagName: 'button', name: 'Submit'},
    timestamp: Date.now(),
  });

  // 3. Stop recording
  const stopOut = captureResponse();
  await recordStop.handler(
    {page: {rawPage: mockPage} as never, params: {}},
    stopOut.response as any,
    {} as never,
  );

  assert.equal(stopOut.structuredContent?.success, true);
  const evidence = stopOut.structuredContent?.evidence as any;
  assert.ok(evidence);
  assert.equal(evidence.recordingId, recId);
  assert.equal(evidence.interactions.length, 1);
  assert.equal(evidence.interactions[0].target.name, 'Submit');
  assert.equal(globalInteractionRecorder.isActive(), false);
});
