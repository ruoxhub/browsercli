/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {
  executeMultiScriptSearch,
  filterAndDedupeSourceMatches,
  findOccurrenceInScript,
  InvalidSearchRegexError,
  trimMatchesToSizeBudget,
} from '../../../../src/modules/debugger/SourceSearchService.js';

describe('SourceSearchService', () => {
  describe('findOccurrenceInScript', () => {
    it('finds literal matches with line/column math and nth occurrence', () => {
      const code = 'const a = sign(1);\n  const b = SIGN(2);\nreturn sign(3);';

      const first = findOccurrenceInScript(code, {
        query: 'sign',
        caseSensitive: false,
        occurrence: 1,
        contextChars: 5,
      });
      assert.ok(first);
      assert.equal(first.lineNumber, 1);
      assert.equal(first.columnNumber, 10);
      assert.equal(first.charOffset, 10);
      assert.equal(first.context.match, 'sign');

      const second = findOccurrenceInScript(code, {
        query: 'sign',
        caseSensitive: false,
        occurrence: 2,
      });
      assert.ok(second);
      assert.equal(second.lineNumber, 2);
      assert.equal(second.columnNumber, 12);
      assert.equal(second.context.match, 'SIGN');

      const sensitiveSecond = findOccurrenceInScript(code, {
        query: 'sign',
        caseSensitive: true,
        occurrence: 2,
      });
      assert.ok(sensitiveSecond);
      assert.equal(sensitiveSecond.lineNumber, 3);
      assert.equal(sensitiveSecond.columnNumber, 7);

      const missing = findOccurrenceInScript(code, {
        query: 'sign',
        caseSensitive: false,
        occurrence: 4,
      });
      assert.equal(missing, null);
    });

    it('supports regex search, zero-length guard, and invalid regex errors', () => {
      const code = 'fn_1(); fn_22();';
      const match = findOccurrenceInScript(code, {
        query: 'fn_\\d+',
        isRegex: true,
        occurrence: 2,
      });
      assert.ok(match);
      assert.equal(match.context.match, 'fn_22');
      assert.equal(match.columnNumber, 8);

      // Zero-length regex must advance without infinite loop
      const zeroLen = findOccurrenceInScript('abc', {
        query: '^|(?=b)',
        isRegex: true,
        occurrence: 2,
      });
      assert.ok(zeroLen);
      assert.equal(zeroLen.charOffset, 1);

      assert.throws(
        () =>
          findOccurrenceInScript(code, {
            query: '[unclosed',
            isRegex: true,
          }),
        InvalidSearchRegexError,
      );
    });
  });

  describe('executeMultiScriptSearch', () => {
    const sample = [
      {
        scriptId: '1',
        url: 'https://a.test/app.js',
        lineNumber: 0,
        lineContent: 'x',
      },
    ];

    it('dispatches live, cache, and auto with fallback', async () => {
      const liveRes = await executeMultiScriptSearch('live', {
        live: async () => sample,
        cache: async () => [],
      });
      assert.equal(liveRes.searchSource, 'live');
      assert.equal(liveRes.matches.length, 1);

      const cacheRes = await executeMultiScriptSearch('cache', {
        live: async () => [],
        cache: async () => sample,
      });
      assert.equal(cacheRes.searchSource, 'cache');
      assert.equal(cacheRes.matches.length, 1);

      const fallbackRes = await executeMultiScriptSearch('auto', {
        live: async () => {
          throw new Error('CDP offline');
        },
        cache: async () => sample,
      });
      assert.equal(fallbackRes.searchSource, 'cache (fallback)');
      assert.equal(fallbackRes.matches.length, 1);
    });
  });

  describe('filterAndDedupeSourceMatches', () => {
    it('filters non-http URLs, applies urlFilter and excludeMinified, and dedupes positions', () => {
      const longLine = 'x'.repeat(10_001);
      const raw = [
        {
          scriptId: 'ext',
          url: 'chrome-extension://id/bg.js',
          lineNumber: 1,
          lineContent: 'token',
        },
        {
          scriptId: 's1',
          url: 'https://app.test/main.js',
          lineNumber: 5,
          lineContent: 'token',
        },
        {
          scriptId: 's1',
          url: 'https://app.test/main.js',
          lineNumber: 5,
          lineContent: 'token dup',
        },
        {
          scriptId: 's2',
          url: 'https://app.test/vendor.min.js',
          lineNumber: 0,
          lineContent: longLine,
        },
        {
          scriptId: 's3',
          url: 'https://cdn.other/lib.js',
          lineNumber: 2,
          lineContent: 'token',
        },
      ];

      const res = filterAndDedupeSourceMatches(raw, {
        urlFilter: 'app.test',
        excludeMinified: true,
      });
      assert.equal(res.hadHttpMatches, true);
      assert.equal(res.skippedMinified, 1);
      assert.deepEqual(
        res.matches.map(m => `${m.scriptId}:${m.lineNumber}`),
        ['s1:5'],
      );

      const noHttp = filterAndDedupeSourceMatches([raw[0]]);
      assert.equal(noHttp.hadHttpMatches, false);
      assert.equal(noHttp.matches.length, 0);
    });
  });

  describe('trimMatchesToSizeBudget', () => {
    it('leaves small arrays intact and halves oversized arrays until within budget', () => {
      const small = ['a', 'b'];
      const unchanged = trimMatchesToSizeBudget(
        small,
        items => ({items}),
        1024,
      );
      assert.equal(unchanged.truncatedBySize, false);
      assert.deepEqual(unchanged.matches, small);

      const large = Array.from({length: 20}, (_, i) => ({
        id: i,
        payload: 'x'.repeat(100),
      }));
      const trimmed = trimMatchesToSizeBudget(large, items => ({items}), 450);
      assert.equal(trimmed.truncatedBySize, true);
      assert.ok(trimmed.matches.length < large.length);
      assert.ok(trimmed.matches.length >= 1);
    });
  });
});
