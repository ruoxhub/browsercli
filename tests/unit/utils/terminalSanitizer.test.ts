/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {
  normalizeWellFormedValue,
  sanitizeJsonText,
  sanitizeTerminalText,
  stringifySafeJson,
  toWellFormedString,
} from '../../../src/utils/terminalSanitizer.js';

const FORBIDDEN_TERMINAL_RE =
  // eslint-disable-next-line no-control-regex
  /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202A-\u202E\u2066-\u2069]/;

function isWellFormed(s: string): boolean {
  return (s as string & {isWellFormed(): boolean}).isWellFormed();
}

describe('terminalSanitizer', () => {
  it('normalizes lone UTF-16 surrogates while preserving valid surrogate pairs and CJK', () => {
    const input = 'ok-\uD800-mid-\uDC00-rev-\uDC00\uD800-😀-中文';
    const out = toWellFormedString(input);
    assert.equal(isWellFormed(out), true);
    assert.equal(out, 'ok-\uFFFD-mid-\uFFFD-rev-\uFFFD\uFFFD-😀-中文');
  });

  it('strips ECMA-48 CSI, OSC, DCS, APC, PM (7-bit and 8-bit) control sequences', () => {
    const vectors: Array<[string, string, string]> = [
      ['7-bit CSI SGR', '\x1b[31mred\x1b[0m', 'red'],
      ['7-bit CSI private mode', 'a\x1b[?25lb\x1b[2J\x1b[Hc', 'abc'],
      ['8-bit CSI', '\x9b31;1mbold\x9b0m', 'bold'],
      ['OSC BEL clipboard', 'x\x1b]52;c;YWJj\x07y', 'xy'],
      [
        'OSC 7-bit ST hyperlink',
        '\x1b]8;;https://evil.test\x1b\\click\x1b]8;;\x1b\\',
        'click',
      ],
      ['8-bit OSC 8-bit ST', 'a\x9d0;evil title\x9cb', 'ab'],
      ['7-bit DCS', 'a\x1bP+q544e\x1b\\b', 'ab'],
      ['8-bit DCS', 'a\x90+q544e\x9cb', 'ab'],
      ['7-bit APC', 'a\x1b_Ga=T,f=100\x1b\\b', 'ab'],
      ['8-bit APC', 'a\x9fGa=T\x9cb', 'ab'],
      ['7-bit PM', 'a\x1b^private msg\x1b\\b', 'ab'],
      ['8-bit PM', 'a\x9eprivate msg\x9cb', 'ab'],
    ];

    for (const [label, input, expected] of vectors) {
      const out = sanitizeTerminalText(input);
      assert.equal(out, expected, label);
      assert.equal(
        FORBIDDEN_TERMINAL_RE.test(out),
        false,
        `${label}: no forbidden chars`,
      );
      assert.equal(isWellFormed(out), true, `${label}: well-formed`);
    }
  });

  it('strips dangling ESC, C0/DEL/C1 controls, and BiDi overrides while preserving tab/LF/CR', () => {
    const input = [
      'keep\tme\r\n',
      'esc\x1b',
      'unclosed\x1b[31',
      'c0\x00\x07\x08\x0b\x0c\x0e\x1f',
      'del\x7f',
      'c1\x80\x85\x98\x9c',
      'bidi\u202A\u202B\u202C\u202D\u202E\u2066\u2067\u2068\u2069end',
      'lone\uD800\uDC00pair\uD800end',
    ].join('|');

    const out = sanitizeTerminalText(input);
    assert.equal(FORBIDDEN_TERMINAL_RE.test(out), false);
    assert.equal(out.includes('\x1b'), false);
    assert.equal(isWellFormed(out), true);
    assert.ok(out.startsWith('keep\tme\r\n|'));
    assert.ok(out.includes('bidiend'));
    assert.ok(out.includes('lone\uD800\uDC00pair\uFFFDend'));
  });

  it('escapes DEL and C1 in JSON output and round-trips losslessly after surrogate normalization', () => {
    const shared = {val: 'lone\uD800ok'};
    const payload = {
      csi: '\x1b[31mred\x1b[0m',
      delAndC1: 'a\x7fb\x80c\x9bd\x9fe',
      bidi: 'x\u202Ey',
      surrogate: 'hi\uD800there\uDC00!',
      emoji: '😀',
      ['key\uD800']: 'kval',
      ref1: shared,
      ref2: shared,
    };

    const json = stringifySafeJson(payload, 2);
    assert.equal(isWellFormed(json), true);
    // eslint-disable-next-line no-control-regex
    assert.equal(/[\x1b\x7f-\x9f]/.test(json), false);
    assert.ok(json.includes('\\u007f'));
    assert.ok(json.includes('\\u0080'));
    assert.ok(json.includes('\\u009b'));
    assert.ok(json.includes('\\u009f'));

    const parsed = JSON.parse(json) as Record<string, unknown>;
    assert.deepEqual(parsed, {
      csi: '\x1b[31mred\x1b[0m',
      delAndC1: 'a\x7fb\x80c\x9bd\x9fe',
      bidi: 'x\u202Ey',
      surrogate: 'hi\uFFFDthere\uFFFD!',
      emoji: '😀',
      ['key\uFFFD']: 'kval',
      ref1: {val: 'lone\uFFFDok'},
      ref2: {val: 'lone\uFFFDok'},
    });
  });

  it('sanitizeJsonText escapes DEL/C1 and normalizes lone surrogates on raw JSON text', () => {
    const raw = '{"a":"\x7f\x80\x9d\uD800"}';
    const out = sanitizeJsonText(raw);
    assert.equal(out, '{"a":"\\u007f\\u0080\\u009d\uFFFD"}');
    assert.deepEqual(JSON.parse(out), {a: '\x7f\x80\x9d\uFFFD'});
  });

  it('guards against self-recursive toJSON() without overflowing the stack', () => {
    const hostile = {
      value: 'ok\x7f',
      toJSON() {
        return this;
      },
    };
    assert.equal(normalizeWellFormedValue(hostile), hostile);
    const json = stringifySafeJson(hostile);
    assert.equal(isWellFormed(json), true);
    assert.ok(json.includes('\\u007f'));
    assert.deepEqual(JSON.parse(json), {value: 'ok\x7f'});
  });
});
