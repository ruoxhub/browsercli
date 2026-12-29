/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {decode} from '@toon-format/toon';

import {
  formatToolResponse,
  formatToolResponseAsMarkdown,
  formatToolResponseAsToon,
  isOutputFormat,
  renderStructuredAsToon,
} from '../../../src/cli/formatResponse.js';
import {getToonEncode} from '../../../src/third_party/toon.js';

describe('formatResponse (md / json / toon)', () => {
  it('validates output formats accurately', () => {
    assert.equal(isOutputFormat('md'), true);
    assert.equal(isOutputFormat('json'), true);
    assert.equal(isOutputFormat('toon'), true);
    assert.equal(isOutputFormat('xml'), false);
    assert.equal(isOutputFormat(undefined), false);
  });

  it('loads @toon-format/toon encoder lazily via getToonEncode', async () => {
    const encode = await getToonEncode();
    const out = encode({name: 'Ada', count: 3});
    assert.deepEqual(decode(out), {name: 'Ada', count: 3});
  });

  it('renders structured tabular payload using TOON without JSON fencing', async () => {
    const result = {
      structuredContent: {
        success: true,
        message: 'Listed 2 requests',
        network: {
          total: 2,
          requests: [
            {
              reqid: 1,
              method: 'GET',
              url: 'https://example.com/a',
              status: 200,
            },
            {
              reqid: 2,
              method: 'POST',
              url: 'https://example.com/b',
              status: 201,
            },
          ],
        },
      },
    };

    const toon = await formatToolResponse(
      'list_network_requests',
      result,
      'toon',
    );
    assert.match(toon, /^# list_network_requests/m);
    assert.match(toon, /Listed 2 requests/);
    assert.doesNotMatch(toon, /```json/);
    assert.match(toon, /requests\[2\]\{reqid,method,url,status\}:/);
    assert.match(toon, /1,GET,"https:\/\/example\.com\/a",200/);
    assert.match(toon, /2,POST,"https:\/\/example\.com\/b",201/);

    const md = formatToolResponseAsMarkdown('list_network_requests', result);
    assert.match(md, /```json/);
    assert.ok(toon.length < md.length);
  });

  it('renders snapshot (filePath / textOutline / structured object) and consoleErrors in TOON', async () => {
    const withOutline = await formatToolResponseAsToon('click', {
      structuredContent: {
        success: true,
        message: 'Clicked button',
        snapshot: {
          snapshotId: 'snap-1',
          nodeCount: 2,
          textOutline: 'uid=1_0 root\n  uid=1_1 button "Submit"',
        },
        consoleErrors: ['ReferenceError: x', 'TypeError: y'],
        data: {ok: true, retries: 0},
      },
    });
    assert.match(withOutline, /# click/);
    assert.match(withOutline, /## Snapshot\n```text\nuid=1_0 root/);
    assert.match(withOutline, /## Console Errors/);
    assert.match(withOutline, /ReferenceError: x/);
    assert.match(withOutline, /ok: true/);
    assert.match(withOutline, /retries: 0/);

    const withFile = await formatToolResponseAsToon('take_snapshot', {
      structuredContent: {
        success: true,
        snapshot: {snapshotId: 'snap-2', nodeCount: 10, filePath: '/tmp/a.txt'},
      },
    });
    assert.match(
      withFile,
      /- Snapshot: `snap-2` \(10 nodes\) -> `\/tmp\/a\.txt`/,
    );

    const withTreeSnapshot = await formatToolResponseAsToon('take_snapshot', {
      structuredContent: {
        success: true,
        snapshot: {uid: '1_0', role: 'RootWebArea', name: 'Demo'},
      },
    });
    assert.match(withTreeSnapshot, /## Snapshot/);
    assert.match(withTreeSnapshot, /role: RootWebArea/);
  });

  it('handles raw strings, arrays, primitives, and custom encoder injection', async () => {
    assert.equal(
      await formatToolResponseAsToon('echo', 'plain text'),
      'plain text',
    );
    assert.equal(await formatToolResponseAsToon('num', 42), '42');
    assert.equal(await formatToolResponseAsToon('nil', null), '');

    const arrOut = await formatToolResponseAsToon('list_items', [
      {id: 1, tag: 'a'},
      {id: 2, tag: 'b'},
    ]);
    assert.deepEqual(decode(arrOut), [
      {id: 1, tag: 'a'},
      {id: 2, tag: 'b'},
    ]);

    const injected = renderStructuredAsToon(
      'custom',
      {structuredContent: {data: {k: 'v'}}},
      val => `CUSTOM(${JSON.stringify(val)})`,
    );
    assert.equal(injected, '# custom\n\nCUSTOM({"k":"v"})');
  });

  it('defaults to toon and supports explicit md and json output via formatToolResponse', async () => {
    const payload = {structuredContent: {success: true, data: {x: 1}}};
    const defaultOut = await formatToolResponse('eval', payload);
    assert.match(defaultOut, /x: 1/);
    assert.doesNotMatch(defaultOut, /```json/);

    const jsonOut = await formatToolResponse('eval', payload, 'json');
    assert.deepEqual(JSON.parse(jsonOut), payload);

    const mdOut = await formatToolResponse('eval', payload, 'md');
    assert.match(mdOut, /```json/);
  });
});

describe('observation and read-back warnings rendering', () => {
  const result = {
    structuredContent: {
      success: true,
      message: 'Successfully clicked on element: #fire',
      tooltype: 'click',
      observation: {
        waitedMs: 1500,
        settled: false,
        requests: [
          {
            id: 1,
            method: 'GET',
            url: 'https://example.com/api/sign',
            resourceType: 'xhr',
            status: 200,
          },
          {
            id: 2,
            method: 'GET',
            url: 'https://example.com/api/slow',
            resourceType: 'fetch',
          },
        ],
        pending: [
          {
            id: 2,
            method: 'GET',
            url: 'https://example.com/api/slow',
            resourceType: 'fetch',
          },
        ],
        failed: [],
        pageErrors: ['TypeError: boom'],
        snapshot: {
          status: 'delta',
          baseRevision: 1,
          added: 1,
          removed: 0,
          changed: 0,
          entries: [],
          lines: ['status=delta revision=2 base=1 +1 -0 ~0'],
        },
      },
      warnings: [
        {
          code: 'value_truncated',
          target: '#short',
          expected: 'abcdefgh',
          actual: 'abcd',
        },
      ],
      data: {selector: '#fire'},
    },
  };

  it('renders observation and warnings as concise text sections in markdown', () => {
    const md = formatToolResponseAsMarkdown('click', result);
    assert.match(md, /## Observation\n```text\nobservation: waitedMs=1500/);
    assert.match(
      md,
      /GET https:\/\/example\.com\/api\/slow \(fetch\) \(pending\)/,
    );
    assert.match(md, /pageerror: TypeError: boom/);
    assert.match(md, /status=delta revision=2 base=1/);
    assert.match(md, /## Warnings\n- warning: value_truncated target=#short/);
  });

  it('renders the same sections in TOON output', async () => {
    const toon = await formatToolResponseAsToon('click', result);
    assert.match(toon, /## Observation/);
    assert.match(toon, /## Warnings/);
    assert.match(toon, /value_truncated/);
  });
});

describe('formatResponse terminal output sanitization', () => {
  const FORBIDDEN_TERMINAL_RE =
    // eslint-disable-next-line no-control-regex
    /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202A-\u202E\u2066-\u2069]/;

  const isWellFormed = (s: string): boolean =>
    (s as string & {isWellFormed(): boolean}).isWellFormed();

  const adversarialPayload = {
    structuredContent: {
      success: true,
      message:
        '\x1b[31mFAKE\x1b[0m \x1b]52;c;YWJj\x07 \x1b]0;title\x1b\\ \u202Ertl\u2066 \uD800ok',
      snapshot: {
        snapshotId: 's1',
        nodeCount: 1,
        textOutline:
          'uid=1_0 root "\x1bP+q544e\x1b\\\x1b_Ga=T\x1b\\\x1b^pm\x1b\\safe\x1b"',
      },
      consoleErrors: ['\x9b31mC1err\x9b0m \x00\x07\x7f\x85\uDC00'],
      data: {
        title: '\x9d0;osc8\x9c\x90dcs\x9c\x9fapc\x9c\x9epm\x9cHello\tWorld',
        lone: 'a\uD800b',
      },
    },
  };

  it('sanitizes TOON output across message, snapshot, consoleErrors, and data', async () => {
    const out = await formatToolResponse(
      'evaluate_script',
      adversarialPayload,
      'toon',
    );
    assert.equal(isWellFormed(out), true);
    assert.equal(FORBIDDEN_TERMINAL_RE.test(out), false);
    assert.equal(out.includes('\x1b'), false);
    assert.match(out, /FAKE/);
    assert.match(out, /safe/);
    assert.match(out, /C1err/);
    assert.match(out, /Hello/);

    const rawStr = renderStructuredAsToon(
      'echo',
      '\x1b[31mraw\x1b[0m\u202E\uD800',
      String,
    );
    assert.equal(rawStr, 'raw\uFFFD');
  });

  it('sanitizes Markdown output including raw string responses', async () => {
    const out = await formatToolResponse(
      'evaluate_script',
      adversarialPayload,
      'md',
    );
    assert.equal(isWellFormed(out), true);
    assert.equal(FORBIDDEN_TERMINAL_RE.test(out), false);
    assert.equal(out.includes('\x1b'), false);
    assert.match(out, /FAKE/);
    assert.match(out, /safe/);
    assert.match(out, /C1err/);

    const rawStr = formatToolResponseAsMarkdown(
      'echo',
      '\x1b]52;c;YWJj\x07hi\u202E\uD800',
    );
    assert.equal(rawStr, 'hi\uFFFD');
  });

  it('keeps JSON output terminal-safe and losslessly round-trippable after surrogate normalization', async () => {
    const input = {
      structuredContent: {
        success: true,
        data: {
          csi: '\x1b[31mred\x1b[0m',
          delC1: 'a\x7fb\x80c\x9bd\x9fe',
          bidi: 'x\u202Ey',
          surrogate: 'bad\uD800end\uDC00',
        },
      },
    };
    const json = await formatToolResponse('evaluate_script', input, 'json');
    assert.equal(isWellFormed(json), true);
    // eslint-disable-next-line no-control-regex
    assert.equal(/[\x1b\x7f-\x9f]/.test(json), false);
    assert.deepEqual(JSON.parse(json), {
      structuredContent: {
        success: true,
        data: {
          csi: '\x1b[31mred\x1b[0m',
          delC1: 'a\x7fb\x80c\x9bd\x9fe',
          bidi: 'x\u202Ey',
          surrogate: 'bad\uFFFDend\uFFFD',
        },
      },
    });
  });
});
