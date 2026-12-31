/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import type {Options} from 'yargs';

import type {OptionKind} from './cliCommands.js';

export interface ToolControlFlagDescriptor {
  readonly flag: string;
  readonly camelKey: string;
  readonly aliases?: readonly string[];
  readonly kind: OptionKind;
  readonly yargsOption?: Options;
}
export const TOOL_CONTROL_FLAG_TABLE: readonly ToolControlFlagDescriptor[] = [
  {
    flag: 'output-format',
    camelKey: 'outputFormat',
    kind: 'value',
    yargsOption: {choices: ['toon', 'md', 'json'], describe: '输出格式'},
  },
  {
    flag: 'json',
    camelKey: 'json',
    kind: 'boolean',
    yargsOption: {describe: '等价于 --output-format json'},
  },
  {
    flag: 'toon',
    camelKey: 'toon',
    kind: 'boolean',
    yargsOption: {describe: '等价于 --output-format toon'},
  },
  {
    flag: 'data',
    camelKey: 'data',
    kind: 'value',
    yargsOption: {describe: '直接以 JSON 对象传参'},
  },
  {
    flag: 'file',
    camelKey: 'file',
    kind: 'value',
    yargsOption: {describe: '从文件加载参数'},
  },
  {
    flag: 'stdin',
    camelKey: 'stdin',
    kind: 'boolean',
    yargsOption: {describe: '从标准输入读取 JSON 参数'},
  },
  {
    flag: 'watch',
    camelKey: 'watch',
    kind: 'boolean',
    yargsOption: {describe: '实时流式打印执行期间事件'},
  },
];
export const GLOBAL_CLI_OPTIONS: ReadonlyMap<string, OptionKind> = new Map([
  ['s', 'value'],
  ['session', 'value'],
  ['help', 'boolean'],
  ['h', 'boolean'],
  ['version', 'boolean'],
  ...TOOL_CONTROL_FLAG_TABLE.flatMap(
    d =>
      [
        [d.camelKey, d.kind],
        [d.flag, d.kind],
      ] as Array<[string, OptionKind]>,
  ),
]);
export const TOOL_CONTROL_FLAG_NAMES: ReadonlySet<string> = new Set([
  '_',
  '$0',
  's',
  'session',
  'help',
  'h',
  'version',
  ...TOOL_CONTROL_FLAG_TABLE.flatMap(d => [
    d.flag,
    d.camelKey,
    ...(d.aliases ?? []),
  ]),
]);
export function addToolControlOptions<
  T extends {option: (name: string, options: Options) => T},
>(y: T): T {
  for (const d of TOOL_CONTROL_FLAG_TABLE)
    y.option(
      d.flag,
      d.yargsOption ?? {type: d.kind === 'boolean' ? 'boolean' : 'string'},
    );
  return y;
}
export interface ToolControlFlags {
  file?: string;
  data?: string;
  stdin?: boolean;
  watch?: boolean;
  json?: boolean;
  toon?: boolean;
  outputFormat?: string;
}
export function extractControlFlags(
  argv: Record<string, unknown>,
): ToolControlFlags {
  const result: ToolControlFlags = {};
  for (const d of TOOL_CONTROL_FLAG_TABLE) {
    const value = argv[d.camelKey] ?? argv[d.flag];
    if (d.kind === 'boolean')
      (result as Record<string, unknown>)[d.camelKey] = value === true;
    else if (typeof value === 'string')
      (result as Record<string, unknown>)[d.camelKey] = value;
  }
  return result;
}
