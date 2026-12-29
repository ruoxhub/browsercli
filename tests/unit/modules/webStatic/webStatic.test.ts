/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {describe, it} from 'node:test';

import {
  analyzeBundle,
  exportScripts,
  traceModuleImports,
  traceSourceLocation,
  verifyAgainstManifest,
  type ScriptManifest,
} from '../../../../src/modules/webStatic/operations.js';
import {scanScriptContent} from '../../../../src/modules/webStatic/scanner.js';
import {
  loadLocalScriptSources,
  sanitizeScriptName,
  sha256Hex,
  sourcesFromCollectedFiles,
} from '../../../../src/modules/webStatic/scriptSources.js';
import {
  decodeMappings,
  lookupOriginalPosition,
  lookupGeneratedPositions,
  parseSourceMap,
} from '../../../../src/modules/webStatic/sourceMap.js';

const BASE64_CHARS =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function encodeVlq(value: number): string {
  let vlq = value < 0 ? (-value << 1) | 1 : value << 1;
  let out = '';
  do {
    let digit = vlq & 31;
    vlq >>>= 5;
    if (vlq > 0) digit |= 32;
    out += BASE64_CHARS[digit];
  } while (vlq > 0);
  return out;
}

function encodeSegment(...values: number[]): string {
  return values.map(encodeVlq).join('');
}

describe('webStatic scanner', () => {
  it('extracts imports, sourceMappingURL, endpoints and fingerprints', () => {
    const content = [
      "import {a} from './dep.js';",
      "export * from './re.js';",
      "// import './commented.js';",
      "const url = '/api/v1/items?limit=10';",
      "const full = 'https://example.com/api/login';",
      "const asset = '/static/logo.png';",
      "const dyn = import('./lazy.js');",
      'window.__webpack_require__ = function () {};',
      'console.log(a, url, full, asset, dyn);',
      '//# sourceMappingURL=app.js.map',
    ].join('\n');
    const result = scanScriptContent(content, 'app.js');
    assert.strictEqual(result.imports.length, 3);
    assert.deepStrictEqual(
      result.imports.map(item => `${item.kind}:${item.specifier}`),
      ['import:./dep.js', 'export-from:./re.js', 'dynamic-import:./lazy.js'],
    );
    assert.strictEqual(result.sourceMappingUrl, 'app.js.map');
    assert.deepStrictEqual(result.endpoints.map(item => item.value).sort(), [
      '/api/v1/items?limit=10',
      'https://example.com/api/login',
    ]);
    assert.ok(result.fingerprints.some(item => item.name === 'webpack'));
    assert.strictEqual(result.extraction.confidence, 'medium');
  });

  it('caps endpoint candidates and flags truncation', () => {
    const lines = Array.from(
      {length: 10},
      (_, i) => `const p${i} = '/api/r${i}';`,
    );
    const result = scanScriptContent(lines.join('\n'), 'x.js', {
      maxEndpoints: 3,
    });
    assert.strictEqual(result.endpoints.length, 3);
    assert.strictEqual(result.counts.endpoints, 10);
    assert.strictEqual(result.extraction.truncatedEndpoints, true);
  });
});

describe('webStatic source map', () => {
  const map = {
    version: 3,
    file: 'app.js',
    sourceRoot: 'src',
    sources: ['main.ts', 'util.ts'],
    sourcesContent: ['const a = 1;', 'export const b = 2;'],
    names: ['a'],
    mappings:
      [encodeSegment(0, 0, 0, 0, 0), encodeSegment(10, 0, 1, 4)].join(',') +
      ';' +
      encodeSegment(0, 1, 0, 0),
  };

  it('parses and decodes mappings', () => {
    const parsed = parseSourceMap(JSON.stringify(map));
    assert.strictEqual(parsed.valid, true);
    const mappings = decodeMappings(parsed.map!);
    assert.strictEqual(mappings.length, 3);
    const hit = lookupOriginalPosition(mappings, 1, 12);
    assert.strictEqual(hit?.source, 'main.ts');
    assert.strictEqual(hit?.originalLine, 2);
    assert.strictEqual(hit?.originalColumn, 4);
    assert.strictEqual(lookupOriginalPosition(mappings, 1, -1), undefined);
    assert.strictEqual(lookupOriginalPosition(mappings, 9, 0), undefined);
  });

  it('finds all matching generated locations and rejects corrupt positions', () => {
    const positions = [
      {sourceIndex: 0, originalLine: 2, originalColumn: 4},
      {sourceIndex: 0, originalLine: 2, originalColumn: 5},
      {sourceIndex: 1, originalLine: 2, originalColumn: 4},
    ];
    const duplicate = {...map, mappings: map.mappings + ';ADAA'};
    assert.deepEqual(lookupGeneratedPositions(duplicate, positions), [
      [
        {generatedLine: 1, generatedColumn: 10},
        {generatedLine: 3, generatedColumn: 0},
      ],
      [],
      [{generatedLine: 2, generatedColumn: 0}],
    ]);
    for (const mappings of ['AAAA;!', 'AC', 'ADAA', 'AAAAAA', 'ggggggggA']) {
      assert.throws(() =>
        lookupGeneratedPositions({...map, mappings}, positions),
      );
    }
  });

  it('rejects invalid source maps', () => {
    assert.strictEqual(parseSourceMap('not json').valid, false);
    assert.strictEqual(parseSourceMap('{"version":2}').valid, false);
    assert.strictEqual(
      parseSourceMap('{"version":3,"sources":[],"mappings":""}').valid,
      true,
    );
  });
});

describe('webStatic script sources and operations', () => {
  it('loads local files recursively, hashes and exports manifest', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'webstatic-'));
    try {
      await writeFile(path.join(dir, 'app.js'), "import './dep.js';", 'utf-8');
      await writeFile(path.join(dir, 'dep.js'), 'export const x = 1;', 'utf-8');
      await writeFile(path.join(dir, 'notes.txt'), 'ignored', 'utf-8');

      const loaded = await loadLocalScriptSources([dir]);
      assert.strictEqual(loaded.sources.length, 2);
      assert.strictEqual(
        loaded.totalBytes,
        loaded.sources.reduce((s, f) => s + f.bytes, 0),
      );

      const exported = await exportScripts(loaded, {
        outputDir: path.join(dir, 'out'),
      });
      assert.strictEqual(exported.scripts.length, 2);
      assert.strictEqual(
        exported.scripts.find(item => item.name === 'app.js')?.sha256,
        sha256Hex("import './dep.js';"),
      );

      const manifest: ScriptManifest = JSON.parse(
        (await import('node:fs/promises')).readFile
          ? await (
              await import('node:fs/promises')
            ).readFile(exported.manifestPath, 'utf-8')
          : '{}',
      );
      assert.strictEqual(manifest.version, 1);
      assert.strictEqual(
        verifyAgainstManifest(
          manifest,
          path.join(dir, 'app.js'),
          sha256Hex("import './dep.js';"),
          Buffer.byteLength("import './dep.js';"),
        ).matched,
        true,
      );
      assert.strictEqual(
        verifyAgainstManifest(manifest, path.join(dir, 'app.js'), 'deadbeef', 1)
          .matched,
        false,
      );
    } finally {
      await rm(dir, {recursive: true, force: true});
    }
  });

  it('maps collected files into sources and sanitizes names', () => {
    const result = sourcesFromCollectedFiles([
      {url: 'https://x.test/js/app.js?v=1', content: 'a'},
      {url: 'https://x.test/js/app.js?v=2', content: 'b'},
    ]);
    assert.strictEqual(result.sources.length, 2);
    assert.strictEqual(result.sources[0].url, 'https://x.test/js/app.js?v=1');
    assert.strictEqual(
      sanitizeScriptName('https://x.test/js/app.js?v=1'),
      'app.js',
    );
    assert.notStrictEqual(result.sources[0].name, result.sources[1].name);
  });

  it('analyzes bundle and aggregates fingerprints/endpoints', () => {
    const loaded = sourcesFromCollectedFiles([
      {
        url: 'https://x.test/a.js',
        content: "import './b.js'; const api='/api/a'; /* jquery.min.js */",
      },
      {
        url: 'https://x.test/b.js',
        content: "jQuery.fn.jquery='3'; const api='/api/b';",
      },
    ]);
    const result = analyzeBundle(loaded);
    assert.strictEqual(result.summary.fileCount, 2);
    assert.strictEqual(result.summary.importCount, 1);
    assert.deepStrictEqual(result.summary.endpoints.sort(), [
      '/api/a',
      '/api/b',
    ]);
    const jquery = result.summary.fingerprints.find(
      item => item.name === 'jquery',
    );
    assert.ok(jquery);
    assert.strictEqual(jquery?.files.length, 1);
  });

  it('traces module imports and verifies manifest identity', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'webstatic-trace-'));
    try {
      await writeFile(
        path.join(dir, 'a.js'),
        "import './b.js';\nimport 'react';",
        'utf-8',
      );
      await writeFile(
        path.join(dir, 'b.js'),
        "export * from './c.js';",
        'utf-8',
      );
      await writeFile(path.join(dir, 'c.js'), 'export const c = 1;', 'utf-8');
      const loaded = await loadLocalScriptSources([dir]);
      const exported = await exportScripts(loaded, {
        outputDir: path.join(dir, 'out'),
      });

      const result = await traceModuleImports(path.join(dir, 'a.js'), {
        manifestPath: exported.manifestPath,
        depth: 3,
      });
      assert.strictEqual(result.nodes.length, 3);
      assert.strictEqual(result.nodes[0].manifestVerification?.matched, true);
      assert.ok(
        result.unresolvedImports.some(item => item.specifier === 'react'),
      );
    } finally {
      await rm(dir, {recursive: true, force: true});
    }
  });

  it('maps a script position via a local source map', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'webstatic-map-'));
    try {
      const scriptPath = path.join(dir, 'app.js');
      await writeFile(scriptPath, 'const a=1;\nconst b=2;\n', 'utf-8');
      const mapPath = path.join(dir, 'app.js.map');
      const map = {
        version: 3,
        sources: ['main.ts'],
        sourcesContent: ['export const a = 1;'],
        mappings: encodeSegment(0, 0, 0, 0),
      };
      await writeFile(mapPath, JSON.stringify(map), 'utf-8');

      const result = await traceSourceLocation({
        file: scriptPath,
        sourceMap: mapPath,
        line: 1,
        column: 0,
      });
      assert.strictEqual(result.mapped, true);
      assert.strictEqual(result.original?.source, 'main.ts');
      assert.strictEqual(result.original?.line, 1);
      assert.strictEqual(result.inlineSource, 'export const a = 1;');

      await assert.rejects(
        traceSourceLocation({
          file: scriptPath,
          sourceMap: path.join(dir, 'missing.map'),
          line: 1,
          column: 0,
        }),
      );
    } finally {
      await rm(dir, {recursive: true, force: true});
    }
  });
});
