/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */
import assert from 'node:assert';
import {describe, it} from 'node:test';

import {
  sanitizeNetworkHeaders,
  SENSITIVE_NETWORK_HEADERS,
} from '../../../../src/modules/network/NetworkModule.js';

describe('sanitizeNetworkHeaders', () => {
  it('redacts sensitive headers by default while keeping non-sensitive headers intact', () => {
    const raw = {
      accept: 'application/json',
      cookie: 'session=abc123; other=xyz',
      Authorization: 'Bearer secret-token',
      'Set-Cookie': 'sid=1; HttpOnly',
      'Proxy-Authorization': 'Basic dXNlcjpwYXNz',
      'x-sign': 'deadbeef',
      'x-crawler-source': 'upstream',
    };

    const sanitized = sanitizeNetworkHeaders(raw);
    assert.strictEqual(sanitized.accept, 'application/json');
    assert.strictEqual(sanitized['x-sign'], 'deadbeef');
    assert.strictEqual(sanitized['x-crawler-source'], 'upstream');
    assert.strictEqual(
      sanitized.cookie,
      `[redacted (${raw.cookie.length} chars); pass --includeSecrets to inspect]`,
    );
    assert.strictEqual(
      sanitized.Authorization,
      `[redacted (${raw.Authorization.length} chars); pass --includeSecrets to inspect]`,
    );
    assert.strictEqual(
      sanitized['Set-Cookie'],
      `[redacted (${raw['Set-Cookie'].length} chars); pass --includeSecrets to inspect]`,
    );
    assert.strictEqual(
      sanitized['Proxy-Authorization'],
      `[redacted (${raw['Proxy-Authorization'].length} chars); pass --includeSecrets to inspect]`,
    );
  });

  it('returns raw values when includeSecrets is true without mutating input', () => {
    const raw = {cookie: 'sid=1', authorization: 'Bearer tok'};
    const result = sanitizeNetworkHeaders(raw, true);
    assert.deepStrictEqual(result, raw);
    assert.notStrictEqual(result, raw);
  });

  it('leaves empty sensitive header values untouched and exports the expected header set', () => {
    assert.deepStrictEqual(sanitizeNetworkHeaders({cookie: ''}), {cookie: ''});
    assert.deepStrictEqual([...SENSITIVE_NETWORK_HEADERS].sort(), [
      'authorization',
      'cookie',
      'proxy-authorization',
      'set-cookie',
    ]);
  });
});
