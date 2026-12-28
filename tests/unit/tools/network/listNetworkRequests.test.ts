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

function createRequest(url: string) {
  return {
    url: () => url,
    method: () => 'GET',
    postData: () => null,
    resourceType: () => 'xhr',
    headers: () => ({}),
  };
}

function createPage(
  request: ReturnType<typeof createRequest>,
): NetworkPageServices {
  return createFakeNetworkPageServices({
    getNetworkRequests: () => [request as never],
    getNetworkRequestById: () => request as never,
    getNetworkRequestStableId: () => 101,
  });
}

describe('listNetworkRequests single-page contract', () => {
  it('lists requests from the acting page', async () => {
    const request = createRequest('https://example.test/api');
    const networkModule = new NetworkModule(createPage(request));
    const result = await networkModule.listRequests({});

    assert.equal(result.success, true);
    assert.equal(result.data.pageIdx, 0);
    assert.equal(result.data.targetPageIdx, 0);
    assert.equal(result.data.requests[0]?.reqid, 101);
    assert.equal(result.data.requests[0]?.url, 'https://example.test/api');
  });

  it('passes includePreserved to the acting page', async () => {
    let includePreserved: boolean | undefined;
    const request = createRequest('https://example.test/api');
    const page = createPage(request);
    page.getNetworkRequests = value => {
      includePreserved = value;
      return [request as never];
    };
    const networkModule = new NetworkModule(page);

    await networkModule.listRequests({includePreservedRequests: true});
    assert.equal(includePreserved, true);
  });
});
