/**
 * @license
 * Copyright 2026 JSReverser-MCP
 * SPDX-License-Identifier: Apache-2.0
 */

import {createFakeNetworkPageServices} from '../../helpers/fakeBrowserFixtures.js';
import assert from 'node:assert';
import {describe, it} from 'node:test';

import {NetworkModule} from '../../../../src/modules/network/NetworkModule.js';
import type {NetworkPageServices} from '../../../../src/modules/network/NetworkTypes.js';

function createPage(onClear: () => void): NetworkPageServices {
  return createFakeNetworkPageServices({clearNetworkRequests: onClear});
}

describe('clearNetworkRequests single-page contract', () => {
  it('clears only the acting page', async () => {
    let cleared = 0;
    const networkModule = new NetworkModule(
      createPage(() => {
        cleared++;
      }),
    );
    const result = networkModule.clearRequests({});

    assert.equal(result.success, true);
    assert.equal(cleared, 1);
  });
});
