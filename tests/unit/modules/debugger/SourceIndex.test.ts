/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {afterEach, beforeEach, describe, it} from 'node:test';

import {CodeCache} from '../../../../src/modules/collector/CodeCache.js';
import {
  SourceIndex,
  type CachedScriptPort,
  type LiveScriptMatch,
  type LiveScriptPort,
} from '../../../../src/modules/debugger/SourceIndex.js';
import {ErrorCodes, ToolError} from '../../../../src/utils/errors.js';

function createFakeLivePort(options: {
  scripts?: Record<string, {url: string; source: string}>;
  matches?: LiveScriptMatch[];
  throwOnSearch?: Error;
}): LiveScriptPort & {
  sourcePathCalls: Array<{scriptId: string; filePath?: string}>;
} {
  const scripts = options.scripts ?? {};
  const sourcePathCalls: Array<{scriptId: string; filePath?: string}> = [];

  return {
    sourcePathCalls,
    isEnabled: () => true,
    searchInScripts: async (query, opts) => {
      if (options.throwOnSearch) throw options.throwOnSearch;
      if (options.matches) return {matches: options.matches};
      const flags = opts?.caseSensitive ? 'g' : 'gi';
      const pattern = new RegExp(
        opts?.isRegex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
        flags,
      );
      const matches: LiveScriptMatch[] = [];
      for (const [scriptId, info] of Object.entries(scripts)) {
        const lines = info.source.split('\n');
        for (let i = 0; i < lines.length; i++) {
          const line = lines[i]!;
          for (const m of line.matchAll(pattern)) {
            matches.push({
              scriptId,
              url: info.url,
              lineNumber: i,
              column: m.index ?? 0,
              lineContent: line,
            });
          }
        }
      }
      return {matches};
    },
    getScriptById: scriptId => {
      const info = scripts[scriptId];
      return info ? {scriptId, url: info.url} : undefined;
    },
    getScriptSource: async scriptId => scripts[scriptId]?.source ?? '',
    getScriptSourcePath: async (scriptId, filePath) => {
      sourcePathCalls.push({scriptId, filePath});
      return filePath ?? `/tmp/browsercli-scripts/${scriptId}.js`;
    },
  };
}

describe('SourceIndex', () => {
  describe('single-script exact search', () => {
    it('returns exact 1-based line, 0-based column, charOffset and context for nth literal match', async () => {
      const source = 'const a = 1;\nfunction sign() { return token + TOKEN; }';
      const live = createFakeLivePort({
        scripts: {
          '10': {url: 'https://example.com/sign.js', source},
        },
      });
      const index = new SourceIndex({getLive: async () => live});

      const res = await index.search({
        scriptId: '10',
        query: 'token',
        occurrence: 2,
        contextChars: 8,
        caseSensitive: false,
      });

      assert.equal(res.data.lineNumber, 2);
      assert.equal(
        res.data.columnNumber,
        'function sign() { return token + '.length,
      );
      assert.equal(res.data.sourcePath, '/tmp/browsercli-scripts/10.js');
      const ctx = res.data.context as {match: string; fullContext: string};
      assert.equal(ctx.match, 'TOKEN');
      assert.ok(ctx.fullContext.includes('【TOKEN】'));
      assert.equal(
        res.data.setBreakpointCommand,
        `set_breakpoint(scriptId: "10", lineNumber: 2, columnNumber: ${res.data.columnNumber})`,
      );
    });

    it('handles zero-width regex safely and rejects invalid regex with VALIDATION', async () => {
      const live = createFakeLivePort({
        scripts: {
          '11': {url: 'https://example.com/a.js', source: 'abc'},
        },
      });
      const index = new SourceIndex({getLive: async () => live});

      const ok = await index.search({
        scriptId: '11',
        query: 'a*',
        isRegex: true,
        occurrence: 2,
      });
      assert.equal(ok.data.lineNumber, 1);

      await assert.rejects(
        () =>
          index.search({
            scriptId: '11',
            query: '[invalid',
            isRegex: true,
          }),
        (err: unknown) =>
          err instanceof ToolError && err.code === ErrorCodes.VALIDATION,
      );
    });

    it('throws NOT_FOUND when script source or occurrence is missing', async () => {
      const live = createFakeLivePort({
        scripts: {
          '12': {url: 'https://example.com/a.js', source: 'only once'},
        },
      });
      const index = new SourceIndex({getLive: async () => live});

      await assert.rejects(
        () => index.search({scriptId: 'missing', query: 'once'}),
        (err: unknown) =>
          err instanceof ToolError && err.code === ErrorCodes.NOT_FOUND,
      );

      await assert.rejects(
        () => index.search({scriptId: '12', query: 'once', occurrence: 2}),
        (err: unknown) =>
          err instanceof ToolError && err.code === ErrorCodes.NOT_FOUND,
      );
    });
  });

  describe('multi-script search, fallback, filtering and budget', () => {
    let tmpDir: string;
    let codeCache: CodeCache;

    beforeEach(async () => {
      tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'source-index-test-'));
      codeCache = new CodeCache({cacheDir: tmpDir});
      await codeCache.init();
    });

    afterEach(async () => {
      await fs.rm(tmpDir, {recursive: true, force: true});
    });

    it('converts 0-based live matches to 1-based output and deduplicates by (scriptId, line)', async () => {
      const live = createFakeLivePort({
        matches: [
          {
            scriptId: 's1',
            url: 'chrome-extension://ext/bg.js',
            lineNumber: 0,
            lineContent: 'signToken()',
          },
          {
            scriptId: 's2',
            url: 'https://app.example.com/main.js',
            lineNumber: 0,
            lineContent: 'signToken() + signToken()',
          },
          {
            scriptId: 's2',
            url: 'https://app.example.com/main.js',
            lineNumber: 0,
            lineContent: 'signToken() + signToken()',
          },
          {
            scriptId: 's3',
            url: 'https://app.example.com/min.js',
            lineNumber: 0,
            lineContent: 'x'.repeat(12_000),
          },
        ],
      });
      const index = new SourceIndex({getLive: async () => live});

      const res = await index.search({
        query: 'signToken',
        source: 'live',
        excludeMinified: true,
        urlFilter: 'APP.EXAMPLE.COM',
      });

      const matches = res.data.matches as Array<{
        scriptId: string;
        lineNumber: number;
        sourcePath: string | null;
      }>;
      assert.equal(matches.length, 1);
      assert.equal(matches[0]!.scriptId, 's2');
      assert.equal(matches[0]!.lineNumber, 1);
      assert.equal(matches[0]!.sourcePath, '/tmp/browsercli-scripts/s2.js');
      assert.equal(res.data.skippedMinified, 1);
    });

    it('uses shared CodeCache in cache mode without invoking live debugger and deduplicates memory+disk', async () => {
      const content = 'const a = 1;\nconst secretSign = "v1";\n';
      await codeCache.set('https://example.com/home', {
        files: [
          {
            url: 'https://example.com/sign.js',
            content,
            size: content.length,
            type: 'external',
          },
        ],
        dependencies: {nodes: [], edges: []},
        totalSize: content.length,
        collectTime: Date.now(),
      });

      let liveCalled = false;
      const cachePort: CachedScriptPort = {
        searchCache: (q, opts) => codeCache.searchInCache(q, opts),
      };
      const index = new SourceIndex({
        getLive: async () => {
          liveCalled = true;
          throw new Error('should not invoke live in cache mode');
        },
        cache: cachePort,
      });

      const res = await index.search({
        query: 'secretSign',
        source: 'cache',
      });

      assert.equal(liveCalled, false);
      const matches = res.data.matches as Array<{
        scriptId: string;
        lineNumber: number;
        sourcePath: string | null;
      }>;
      assert.equal(matches.length, 1);
      assert.equal(matches[0]!.lineNumber, 2);
      assert.equal(matches[0]!.sourcePath, null);
    });

    it('falls back to shared cache in auto mode when live debugger fails', async () => {
      const cachePort: CachedScriptPort = {
        searchCache: async () => [
          {
            scriptId: 'https://example.com/cached.js',
            url: 'https://example.com/cached.js',
            lineNumber: 4,
            lineContent: 'return calcSign();',
          },
        ],
      };
      const index = new SourceIndex({
        getLive: async () => {
          throw new Error('debugger disconnected');
        },
        cache: cachePort,
      });

      const res = await index.search({query: 'calcSign', source: 'auto'});
      const matches = res.data.matches as Array<{lineNumber: number}>;
      assert.equal(matches.length, 1);
      assert.equal(matches[0]!.lineNumber, 5);
    });

    it('rejects invalid regex consistently across multi-script live/cache searches', async () => {
      const live = createFakeLivePort({matches: []});
      const index = new SourceIndex({
        getLive: async () => live,
        cache: {searchCache: async () => []},
      });

      await assert.rejects(
        () =>
          index.search({
            query: '[invalid',
            isRegex: true,
            source: 'live',
          }),
        (err: unknown) =>
          err instanceof ToolError && err.code === ErrorCodes.VALIDATION,
      );

      await assert.rejects(
        () =>
          index.search({
            query: '[invalid',
            isRegex: true,
            source: 'cache',
          }),
        (err: unknown) =>
          err instanceof ToolError && err.code === ErrorCodes.VALIDATION,
      );
    });

    it('trims displayed matches when serialized payload exceeds budget', async () => {
      const live = createFakeLivePort({
        matches: Array.from({length: 40}, (_, i) => ({
          scriptId: `s${i}`,
          url: `https://example.com/s${i}.js`,
          lineNumber: i,
          lineContent: 'hit()',
        })),
      });
      live.getScriptSourcePath = async () => 'p'.repeat(200);
      const index = new SourceIndex({getLive: async () => live});

      const res = await index.search({
        query: 'hit',
        source: 'live',
        maxResults: 40,
        maxResponseBytes: 1500,
      });

      assert.equal(res.data.totalMatches, 40);
      assert.ok((res.data.displayedMatches as number) < 40);
      assert.equal(res.data.truncatedBySize, true);
    });
  });

  describe('resolveTextAnchor', () => {
    it('resolves exact 0-based cdpLine, 1-based lineNumber and exact column on single-line minified script', async () => {
      const source =
        'var a=1;function computeToken(x){return x+computeToken(0);}';
      const live = createFakeLivePort({
        scripts: {
          'min-1': {url: 'https://example.com/min.js', source},
        },
      });
      const index = new SourceIndex({getLive: async () => live});

      const first = await index.resolveTextAnchor({
        kind: 'text',
        text: 'computeToken',
        occurrence: 1,
        toolName: 'set_breakpoint_on_text',
      });
      assert.equal(first.cdpLine, 0);
      assert.equal(first.lineNumber, 1);
      assert.equal(first.columnNumber, source.indexOf('computeToken'));
      assert.ok(first.contextPreview?.includes('computeToken'));

      const second = await index.resolveTextAnchor({
        kind: 'text',
        text: 'computeToken',
        occurrence: 2,
        toolName: 'set_breakpoint_on_text',
      });
      assert.equal(second.cdpLine, 0);
      assert.equal(second.lineNumber, 1);
      assert.equal(second.columnNumber, source.lastIndexOf('computeToken'));
    });

    it('resolves function pattern anchor after opening brace/paren on multiline script', async () => {
      const source =
        'const v = 1;\nconst s = 2;\nfunction computeToken(a, b) {\n  return a + b;\n}\n';
      const live = createFakeLivePort({
        scripts: {
          'app-1': {url: 'https://example.com/app.js', source},
        },
      });
      const index = new SourceIndex({getLive: async () => live});

      const anchor = await index.resolveTextAnchor({
        kind: 'patterns',
        target: 'computeToken',
        patterns: ['function computeToken'],
        toolName: 'trace_function',
      });

      assert.equal(anchor.cdpLine, 2);
      assert.equal(anchor.lineNumber, 3);
      assert.equal(anchor.columnNumber, 'function computeToken('.length);
      assert.equal(anchor.url, 'https://example.com/app.js');
    });

    it('throws VALIDATION on out-of-range occurrence and NOT_FOUND for inline scripts without url', async () => {
      const live = createFakeLivePort({
        scripts: {
          'inline-1': {url: '', source: 'secretCall()'},
        },
      });
      const index = new SourceIndex({getLive: async () => live});

      await assert.rejects(
        () =>
          index.resolveTextAnchor({
            kind: 'text',
            text: 'secretCall',
            occurrence: 2,
            toolName: 'set_breakpoint_on_text',
          }),
        (err: unknown) =>
          err instanceof ToolError && err.code === ErrorCodes.VALIDATION,
      );

      await assert.rejects(
        () =>
          index.resolveTextAnchor({
            kind: 'text',
            text: 'secretCall',
            occurrence: 1,
            toolName: 'set_breakpoint_on_text',
          }),
        (err: unknown) =>
          err instanceof ToolError && err.code === ErrorCodes.NOT_FOUND,
      );
    });
  });
});
