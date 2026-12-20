/**
 * @license
 * Copyright 2026 JSReverser-MCP
 * SPDX-License-Identifier: Apache-2.0
 */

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

function createPage(request: ReturnType<typeof createRequest>): NetworkPageServices {
  return {
    id: 'page-1',
    getNetworkRequests: () => [request as never],
    getNetworkRequestById: () => request as never,
    getNetworkRequestStableId: () => 101,
    clearNetworkRequests: () => undefined,
    getRequestInitiator: () => undefined,
    getWebSocketConnections: () => [],
    getWebSocketConnectionById: () => {
      throw new Error('unused');
    },
    getWebSocketStableId: () => 0,
  };
}

describe('listNetworkRequests single-page contract', () => {
  const networkModule = new NetworkModule();

  it('lists requests from the acting page', async () => {
    const request = createRequest('https://example.test/api');
    const result = await networkModule.listRequests(createPage(request), {});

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

    await networkModule.listRequests(page, {includePreservedRequests: true});
    assert.equal(includePreserved, true);
  });
});
