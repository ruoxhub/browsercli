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
import {deflateRawSync} from 'node:zlib';

import {
  buildApiSurface,
  summarizeCapture,
  templatizePath,
} from '../../../../src/modules/captureInspect/apiSurface.js';
import {
  compareStaticAndObserved,
  templateToRegex,
} from '../../../../src/modules/captureInspect/compareEndpoints.js';
import {parseHar} from '../../../../src/modules/captureInspect/har.js';
import {parseSaz} from '../../../../src/modules/captureInspect/saz.js';
import {
  readZipEntries,
  ZipFormatError,
} from '../../../../src/modules/captureInspect/zip.js';
import {compareStaticAndObservedEndpointsTool} from '../../../../src/tools/capture_inspect.js';

function makeHar(entries: unknown[]): unknown {
  return {
    log: {
      version: '1.2',
      creator: {name: 'test', version: '1.0'},
      entries,
    },
  };
}

function entry(
  method: string,
  url: string,
  status: number,
  mimeType = 'application/json',
  extra: Record<string, unknown> = {},
) {
  return {
    startedDateTime: '2026-01-01T00:00:00Z',
    time: 12,
    request: {
      method,
      url,
      httpVersion: 'HTTP/1.1',
      headers: [{name: 'Accept', value: '*/*'}],
      queryString: [],
    },
    response: {
      status,
      statusText: 'OK',
      headers: [{name: 'content-type', value: mimeType}],
      content: {mimeType, size: 100, text: '{"ok":true}'},
    },
    ...extra,
  };
}

function makeZip(
  entries: Array<{name: string; data: Buffer; deflate?: boolean}>,
): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const stored = entry.deflate ? deflateRawSync(entry.data) : entry.data;
    const method = entry.deflate ? 8 : 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(0, 14); // crc32 not verified by reader
    local.writeUInt32LE(stored.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    const localRecord = Buffer.concat([local, nameBuf, stored]);
    localParts.push(localRecord);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(0, 16);
    central.writeUInt32LE(stored.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    centralParts.push(Buffer.concat([central, nameBuf]));
    offset += localRecord.length;
  }
  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, centralBuf, eocd]);
}

describe('HAR parsing and api surface', () => {
  const har = parseHar(
    makeHar([
      entry('GET', 'https://api.example.test/api/users/123?page=2', 200),
      entry('GET', 'https://api.example.test/api/users/456?page=1', 404),
      entry('POST', 'https://api.example.test/api/orders', 201),
      entry(
        'GET',
        'https://cdn.example.test/static/app.js',
        200,
        'application/javascript',
      ),
    ]),
  );

  it('parses HAR entries with metadata and warnings', () => {
    assert.equal(har.format, 'har');
    assert.equal(har.recordCount, 4);
    assert.equal(har.warnings.length, 0);
    assert.equal(har.records[0].request.method, 'GET');
    assert.equal(har.records[0].response.status, 200);
    assert.equal(har.records[2].resourceType, undefined);
  });

  it('skips malformed entries with warnings', () => {
    const parsed = parseHar(
      makeHar([{request: {}}, entry('GET', 'https://a.test/x', 200)]),
    );
    assert.equal(parsed.recordCount, 1);
    assert.equal(parsed.warnings.length, 1);
    assert.throws(() => parseHar({}), /log/);
  });

  it('includes bodies only when requested', () => {
    const withBodies = parseHar(
      makeHar([entry('GET', 'https://a.test/x', 200)]),
      {includeBodies: true, maxBodyChars: 4},
    );
    assert.match(withBodies.records[0].response.bodyText ?? '', /truncated/);
    const withoutBodies = parseHar(
      makeHar([entry('GET', 'https://a.test/x', 200)]),
    );
    assert.equal(withoutBodies.records[0].response.bodyText, undefined);
  });

  it('templatizes identifiers in paths', () => {
    assert.equal(templatizePath('/api/users/123'), '/api/users/{id}');
    assert.equal(
      templatizePath('/api/items/123e4567-e89b-12d3-a456-426614174000'),
      '/api/items/{uuid}',
    );
    assert.equal(templatizePath('/api/deadbeef1234'), '/api/{hex}');
    assert.equal(templatizePath('/api/users'), '/api/users');
  });

  it('groups api surface by method/origin/template and paginates', () => {
    const surface = buildApiSurface(har, {
      offset: 0,
      limit: 10,
      includeQueryParameterNames: true,
    });
    assert.equal(surface.totalGroups, 3);
    const users = surface.groups.find(g => g.template === '/api/users/{id}');
    assert.ok(users);
    assert.equal(users.count, 2);
    assert.deepEqual(users.statuses, [200, 404]);
    assert.deepEqual(users.queryParameterNames, ['page']);

    const page = buildApiSurface(har, {offset: 1, limit: 2});
    assert.equal(page.groups.length, 2);
    assert.equal(page.groups[0].origin <= page.groups[1].origin, true);
  });

  it('summarizes capture and excludes negative/unknown response sizes', () => {
    const summary = summarizeCapture(har);
    assert.equal(summary.recordCount, 4);
    assert.equal(summary.methods['GET'], 3);
    assert.equal(summary.methods['POST'], 1);
    assert.equal(summary.statusClasses['2xx'], 3);
    assert.equal(summary.statusClasses['4xx'], 1);
    assert.equal(summary.totalResponseBytes, 400);
    assert.equal(summary.unknownResponseSizeCount, 0);
    assert.equal(summary.origins[0].origin, 'https://api.example.test');

    const withUnknownSize = parseHar({
      log: {
        version: '1.2',
        pages: [{id: 'page_1'}, {id: 'page_2'}],
        entries: [
          entry('GET', 'https://a.test/known', 200),
          {
            request: {method: 'GET', url: 'https://a.test/unknown-neg'},
            response: {status: 200, content: {size: -1}},
          },
          {
            request: {method: 'GET', url: 'https://a.test/unknown-missing'},
            response: {status: 204, content: {}},
          },
        ],
      },
    });
    assert.equal(withUnknownSize.metadata?.pageCount, 2);
    const unknownSummary = summarizeCapture(withUnknownSize);
    assert.equal(unknownSummary.totalResponseBytes, 100);
    assert.equal(unknownSummary.unknownResponseSizeCount, 2);
  });
});

describe('SAZ parsing', () => {
  function buildSaz(): Buffer {
    const reqText =
      'GET /api/items?limit=10 HTTP/1.1\r\nHost: shop.example.test\r\nUser-Agent: test\r\n\r\n';
    const resText =
      'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{"items":[]}';
    return makeZip([
      {name: 'raw/001_c.txt', data: Buffer.from(reqText, 'utf8')},
      {
        name: 'raw/001_s.txt',
        data: Buffer.from(resText, 'utf8'),
        deflate: true,
      },
      {
        name: 'raw/002_c.txt',
        data: Buffer.from(
          'POST https://api.example.test/login HTTP/1.1\r\nHost: api.example.test\r\n\r\nuser=a',
          'utf8',
        ),
      },
      {
        name: 'raw/002_s.txt',
        data: Buffer.from(
          'HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\n\r\n{}',
          'utf8',
        ),
      },
    ]);
  }

  it('reads zip entries (stored and deflated)', () => {
    const entries = readZipEntries(buildSaz());
    assert.equal(entries.length, 4);
    const server = entries.find(e => e.name === 'raw/001_s.txt');
    assert.ok(server);
    assert.match(server.data.toString('utf8'), /200 OK/);
  });

  it('parses sessions into records with urls and headers', () => {
    const parsed = parseSaz(buildSaz());
    assert.equal(parsed.format, 'saz');
    assert.equal(parsed.recordCount, 2);
    assert.equal(parsed.warnings.length, 0);
    assert.equal(parsed.records[0].request.method, 'GET');
    assert.equal(
      parsed.records[0].request.url,
      'http://shop.example.test/api/items?limit=10',
    );
    assert.equal(parsed.records[0].response.status, 200);
    assert.equal(parsed.records[0].response.mimeType, 'application/json');
    assert.equal(parsed.records[1].request.method, 'POST');
    assert.equal(
      parsed.records[1].request.url,
      'https://api.example.test/login',
    );
    assert.equal(parsed.records[1].response.status, 401);
    assert.equal(parsed.records[1].request.bodySize, 6);
    assert.equal(parsed.records[1].request.postDataText, undefined);
  });

  it('includes saz bodies when requested and warns on empty archives', () => {
    const withBodies = parseSaz(buildSaz(), {includeBodies: true});
    assert.equal(withBodies.records[0].response.bodyText, '{"items":[]}');
    const empty = parseSaz(
      makeZip([{name: 'readme.txt', data: Buffer.from('x')}]),
    );
    assert.equal(empty.recordCount, 0);
    assert.ok(empty.warnings.length > 0);
  });

  it('continues past response-only and malformed sessions instead of aborting parseSaz', () => {
    const saz = makeZip([
      {
        name: 'raw/001_s.txt',
        data: Buffer.from('HTTP/1.1 200 OK\r\n\r\norphan', 'utf8'),
      },
      {
        name: 'raw/002_c.txt',
        data: Buffer.from('MALFORMED REQUEST LINE\r\n\r\n', 'utf8'),
      },
      {
        name: 'raw/003_c.txt',
        data: Buffer.from(
          'GET /ok HTTP/1.1\r\nHost: good.example.test\r\n\r\n',
          'utf8',
        ),
      },
      {
        name: 'raw/003_s.txt',
        data: Buffer.from('HTTP/1.1 200 OK\r\n\r\nok', 'utf8'),
      },
    ]);
    const parsed = parseSaz(saz);
    assert.equal(parsed.recordCount, 1);
    assert.equal(parsed.warnings.length, 2);
    assert.equal(parsed.records[0].request.url, 'http://good.example.test/ok');
  });

  it('enforces zip entry count, per-entry size, total size, and lied uncompressedSize limits', () => {
    const multi = makeZip([
      {name: 'a.txt', data: Buffer.alloc(100, 0x41), deflate: true},
      {name: 'b.txt', data: Buffer.alloc(100, 0x42), deflate: true},
    ]);
    assert.throws(() => readZipEntries(multi, {maxEntries: 1}), ZipFormatError);
    assert.throws(
      () => readZipEntries(multi, {maxEntryBytes: 50}),
      ZipFormatError,
    );
    assert.throws(
      () => readZipEntries(multi, {maxTotalBytes: 150}),
      ZipFormatError,
    );

    // Craft a zip entry whose central directory lies about uncompressedSize (claims 10 bytes, inflates to 10 KiB)
    const realPayload = Buffer.alloc(10 * 1024, 0x61);
    const bomb = makeZip([
      {name: 'bomb.txt', data: realPayload, deflate: true},
    ]);
    // Patch central directory uncompressedSize (offset = centralOffset + 24) to 10
    const eocdPos = bomb.length - 22;
    const centralPos = bomb.readUInt32LE(eocdPos + 16);
    bomb.writeUInt32LE(10, centralPos + 24);
    assert.throws(() => readZipEntries(bomb), ZipFormatError);
  });
});

describe('endpoint comparison', () => {
  const har = parseHar(
    makeHar([
      entry('GET', 'https://api.example.test/api/users/123', 200),
      entry('POST', 'https://api.example.test/api/orders', 201),
      entry('GET', 'https://api.example.test/internal/health', 200),
    ]),
  );
  const surface = buildApiSurface(har, {offset: 0, limit: 100});

  it('matches absolute and path-only static endpoints against templates', () => {
    const result = compareStaticAndObserved(
      [
        'https://api.example.test/api/users/999',
        '/api/orders',
        '/api/unknown',
        'https://other.test/api/orders',
      ],
      surface.groups,
    );
    assert.equal(result.summary.staticCount, 4);
    assert.equal(result.matched.length, 2);
    assert.deepEqual(result.matched.map(m => m.template).sort(), [
      '/api/orders',
      '/api/users/{id}',
    ]);
    assert.deepEqual(
      result.observedOnly.map(g => g.template),
      ['/internal/health'],
    );
    assert.equal(result.staticOnly.length, 2);
    // path-only /api/unknown is unmatched; absolute other origin unmatched
    const only = compareStaticAndObserved(
      ['/api/unknown', 'https://other.test/api/orders'],
      surface.groups,
    );
    assert.equal(only.matched.length, 0);
    assert.equal(only.staticOnly.length, 2);
    assert.equal(only.observedOnly.length, 3);
  });

  it('dedupes static endpoint candidates', () => {
    const result = compareStaticAndObserved(
      ['/api/orders?x=1', '/api/orders'],
      surface.groups,
    );
    assert.equal(result.summary.staticCount, 1);
  });

  it('escapes regex metacharacters in segments containing placeholders', () => {
    const dotRegex = templateToRegex('/files/{id}.json');
    assert.equal(dotRegex.test('/files/123.json'), true);
    assert.equal(dotRegex.test('/files/123Xjson'), false);

    const bracketRegex = templateToRegex('/items/[v1-{id}');
    assert.equal(bracketRegex.test('/items/[v1-42'), true);
    assert.equal(bracketRegex.test('/items/v1-42'), false);
  });

  it('surfaces truncation and skipped scripts metadata in compare_static_and_observed_endpoints', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'bcli-capture-'));
    try {
      const harPath = path.join(tmpDir, 'sample.har');
      await writeFile(
        harPath,
        JSON.stringify(
          makeHar([entry('GET', 'https://api.example.test/api/ep-305', 200)]),
        ),
      );
      const manyEndpoints = Array.from(
        {length: 310},
        (_, idx) => `const u${idx} = "/api/ep-${idx}";`,
      ).join('\n');
      const jsA = path.join(tmpDir, 'a.js');
      const jsB = path.join(tmpDir, 'b.js');
      await writeFile(jsA, manyEndpoints);
      await writeFile(jsB, 'const x = "/api/other";');

      let structured: Record<string, unknown> | undefined;
      await compareStaticAndObservedEndpointsTool.handler(
        {
          params: {
            file: harPath,
            format: 'har',
            paths: [jsA, jsB],
            maxFiles: 1,
          },
        } as never,
        {
          setStructuredContent(payload: Record<string, unknown>) {
            structured = payload;
          },
        } as never,
        {} as never,
      );
      assert.ok(structured);
      assert.match(String(structured.message), /不完整/);
      const data = structured.data as {
        staticExtraction?: {
          truncated: boolean;
          truncatedFiles: string[];
          skipped: Array<{path: string; reason: string}>;
          incomplete: boolean;
          warnings: string[];
        };
      };
      assert.ok(data.staticExtraction);
      assert.equal(data.staticExtraction.incomplete, true);
      assert.equal(data.staticExtraction.truncated, true);
      assert.equal(data.staticExtraction.truncatedFiles.length, 1);
      assert.ok(data.staticExtraction.skipped.length >= 1);
      assert.ok(data.staticExtraction.warnings.length >= 2);
    } finally {
      await rm(tmpDir, {recursive: true, force: true});
    }
  });
});
