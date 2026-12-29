/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * CLI 终端输出消毒原语（L0 纯函数）：
 * - 所有输入先执行孤立 UTF-16 代理项规范化（`toWellFormed` 等价能力）；
 * - 非 JSON 终端文本剥离 ECMA-48 CSI/OSC/DCS/APC/PM（含 7-bit 与 8-bit C1）、
 *   残缺 ESC、C0/DEL/C1 控制字节（保留 `\t`/`\n`/`\r`）及 Unicode BiDi 双向控制字符；
 * - JSON 文本仅将 DEL 与 C1 控制字符（`\x7f-\x9f`）转义为 `\u00xx`，确保严格 RFC 8259
 *   合法性且 `JSON.parse()` 无损往返还原。
 */

/**
 * ECMA-48 控制序列匹配（7-bit 与 8-bit C1）：
 * - CSI: ESC `[` / 0x9B + param bytes + intermediate bytes + final byte
 * - OSC: ESC `]` / 0x9D + payload + BEL / 7-bit ST / 8-bit ST
 * - DCS / PM / APC: ESC `P`/`^`/`_` / 0x90/0x9E/0x9F + payload + 7-bit ST / 8-bit ST
 */
const ECMA48_CONTROL_SEQUENCE_RE = new RegExp(
  [
    '(?:\\x1b\\[|\\x9b)[\\x30-\\x3f]*[\\x20-\\x2f]*[\\x40-\\x7e]',
    '(?:\\x1b\\]|\\x9d)[^\\x07\\x1b\\x9c]*(?:\\x07|\\x1b\\\\|\\x9c)',
    '(?:\\x1b[P^_]|[\\x90\\x9e\\x9f])[^\\x1b\\x9c]*(?:\\x1b\\\\|\\x9c)',
  ].join('|'),
  'g',
);

/**
 * 残余 C0（保留 `\t` 0x09、`\n` 0x0A、`\r` 0x0D，含未闭合 `\x1b`）、
 * DEL（0x7F）、8-bit C1（0x80-0x9F）以及 Unicode BiDi 双向控制字符。
 */
const RESIDUAL_CONTROL_AND_BIDI_RE =
  // eslint-disable-next-line no-control-regex
  /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202A-\u202E\u2066-\u2069]/g;

/**
 * JSON 字符串中需要额外转义为 `\u00xx` 的 DEL 与 C1 控制字符。
 */
const JSON_DEL_AND_C1_RE = /[\x7f-\x9f]/g;

/**
 * 将字符串中的孤立 UTF-16 代理项替换为 U+FFFD，保留合法代理对。
 */
export function toWellFormedString(text: string): string {
  const candidate = text as string & {toWellFormed?: () => string};
  if (typeof candidate.toWellFormed === 'function') {
    return candidate.toWellFormed();
  }
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += text[i] + text[i + 1];
        i++;
      } else {
        out += '\uFFFD';
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += '\uFFFD';
    } else {
      out += text[i];
    }
  }
  return out;
}

/**
 * 消毒面向终端的非 JSON 文本（TOON / Markdown / 错误消息 / 流式事件）。
 */
export function sanitizeTerminalText(text: string): string {
  return toWellFormedString(text)
    .replace(ECMA48_CONTROL_SEQUENCE_RE, '')
    .replace(RESIDUAL_CONTROL_AND_BIDI_RE, '');
}

/**
 * 对已序列化的 JSON 字符串执行 Unicode 合法化并转义 DEL 与 C1 控制字符（`\x7f-\x9f`）。
 */
export function sanitizeJsonText(jsonText: string): string {
  return toWellFormedString(jsonText).replace(
    JSON_DEL_AND_C1_RE,
    ch => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
}

export function normalizeWellFormedValue(
  value: unknown,
  seen = new WeakSet<object>(),
): unknown {
  if (typeof value === 'string') {
    return toWellFormedString(value);
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (seen.has(value)) {
    return value;
  }
  seen.add(value);
  try {
    if (typeof (value as {toJSON?: unknown}).toJSON === 'function') {
      return normalizeWellFormedValue(
        (value as {toJSON: () => unknown}).toJSON(),
        seen,
      );
    }
    if (Array.isArray(value)) {
      return value.map(item => normalizeWellFormedValue(item, seen));
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[toWellFormedString(k)] = normalizeWellFormedValue(v, seen);
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

/**
 * 序列化任意 JS 值为终端安全的严格 RFC 8259 JSON：
 * 1. 先对所有字符串键与值做孤立 UTF-16 代理项归一；
 * 2. 经 `JSON.stringify` 序列化后将 DEL 与 C1（`\x7f-\x9f`）转义为 `\u00xx`。
 */
export function stringifySafeJson(value: unknown, space?: number): string {
  const normalized = normalizeWellFormedValue(value);
  const serialized = JSON.stringify(normalized, null, space);
  return serialized === undefined ? '' : sanitizeJsonText(serialized);
}
