/**
 * @license
 * Copyright 2026 JSReverser-MCP
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert';
import {describe, it} from 'node:test';

import {NetworkModule} from '../../../../src/modules/network/NetworkModule.js';
import type {NetworkPageServices} from '../../../../src/modules/network/NetworkTypes.js';

function createPage(onClear: () => void): NetworkPageServices {
  return {
    id: 'page-1',
    getNetworkRequests: () => [],
    getNetworkRequestById: () => {
      throw new Error('unused');
    },
    getNetworkRequestStableId: () => 0,
    clearNetworkRequests: onClear,
    getRequestInitiator: () => undefined,
    getWebSocketConnections: () => [],
    getWebSocketConnectionById: () => {
      throw new Error('unused');
    },
    getWebSocketStableId: () => 0,
  };
}

describe('clearNetworkRequests single-page contract', () => {
  it('clears only the acting page', async () => {
    const networkModule = new NetworkModule();
    let cleared = 0;
    const result = await networkModule.clearRequests(
      createPage(() => {
        cleared++;
      }),
      {},
    );

    assert.equal(result.success, true);
    assert.equal(cleared, 1);
  });
});
