/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * 表单控件同源模块：控件分类、布尔别名归一化、填充执行与回读共用同一探针，
 * 保证「怎么填」与「怎么读回」对同一元素给出一致的判定。
 */

import type {Locator} from 'patchright';

import {withTimeout} from '../../utils/withTimeout.js';

export type ControlKind = 'text' | 'select' | 'toggle' | 'contenteditable';

export interface ControlSnapshot {
  kind: ControlKind;
  /** 当前值；toggle 为 `'true'` / `'false'`。 */
  value: string;
  /** 等价实际值（如 select 的 option label 与 value 都算匹配）。 */
  alternates?: string[];
  /** `maxlength`（仅大于 0 时有意义）。 */
  maxLength?: number;
  type?: string;
  name?: string;
  id?: string;
  autocomplete?: string;
  /** ARIA toggle 的 role（checkbox / switch / radio）。 */
  role?: string;
}

const TRUE_ALIASES = new Set(['true', '1', 'yes', 'on', 'checked']);
const FALSE_ALIASES = new Set(['false', '0', 'no', 'off', 'unchecked']);

/** 唯一的布尔别名归一化；无法识别时返回 undefined。 */
export function parseToggleBoolean(value: string): boolean | undefined {
  const normalized = value.trim().toLowerCase();
  if (TRUE_ALIASES.has(normalized)) return true;
  if (FALSE_ALIASES.has(normalized)) return false;
  return undefined;
}

/**
 * 控件探针：会被序列化后在页面隔离 world 中执行，因此不得引用外部作用域。
 */
export function probeFormControl(el: Element): ControlSnapshot {
  const tag = el.tagName ? el.tagName.toUpperCase() : '';
  if (tag === 'SELECT') {
    const select = el as HTMLSelectElement;
    const option = select.selectedOptions ? select.selectedOptions[0] : null;
    const alternates: string[] = [];
    if (option) {
      if (option.label) alternates.push(option.label);
      const text = (option.textContent ?? '').trim();
      if (text) alternates.push(text);
    }
    return {kind: 'select', value: select.value ?? '', alternates};
  }
  if (tag === 'INPUT') {
    const input = el as HTMLInputElement;
    const type = (input.type ?? '').toLowerCase();
    const meta = {
      type,
      name: input.name ?? '',
      id: input.id ?? '',
      autocomplete: input.autocomplete ?? '',
    };
    if (type === 'checkbox' || type === 'radio') {
      return {kind: 'toggle', value: String(Boolean(input.checked)), ...meta};
    }
    const maxLength = input.maxLength > 0 ? input.maxLength : undefined;
    return {
      kind: 'text',
      value: input.value ?? '',
      ...(maxLength !== undefined ? {maxLength} : {}),
      ...meta,
    };
  }
  if (tag === 'TEXTAREA') {
    const textarea = el as HTMLTextAreaElement;
    const maxLength = textarea.maxLength > 0 ? textarea.maxLength : undefined;
    return {
      kind: 'text',
      value: textarea.value ?? '',
      ...(maxLength !== undefined ? {maxLength} : {}),
      type: 'textarea',
      name: textarea.name ?? '',
      id: textarea.id ?? '',
      autocomplete: textarea.autocomplete ?? '',
    };
  }
  const role =
    typeof el.getAttribute === 'function'
      ? (el.getAttribute('role') ?? '').toLowerCase()
      : '';
  if (role === 'checkbox' || role === 'switch' || role === 'radio') {
    return {
      kind: 'toggle',
      value: String(el.getAttribute('aria-checked') === 'true'),
      role,
    };
  }
  return {kind: 'contenteditable', value: el.textContent ?? ''};
}

const SENSITIVE_HINT = /pass(word|wd|phrase)?|secret|token|otp|cvv/i;

/** 判断字段是否为敏感输入（password 类型或名称/自动填充提示命中敏感词）。 */
export function isSensitiveField(fields: {
  type?: string;
  name?: string;
  id?: string;
  autocomplete?: string;
}): boolean {
  if ((fields.type ?? '').toLowerCase() === 'password') {
    return true;
  }
  const hint = [fields.name, fields.id, fields.autocomplete]
    .filter(Boolean)
    .join(' ');
  return hint.length > 0 && SENSITIVE_HINT.test(hint);
}

/** 运行控件探针所需的最小形状（回读与填充共用）。 */
export interface ControlProbeTarget {
  first?(): ControlProbeTarget;
  /** 与 Playwright `Locator.evaluate` 同形；第三参数显式要求隔离 world。 */
  evaluate?(
    fn: (el: Element) => unknown,
    options?: {timeout?: number},
    isolatedContext?: boolean,
  ): Promise<unknown>;
}

/** 填充所需的最小 Locator 形状（便于单测注入伪定位器）。 */
export interface FormControlLocator extends ControlProbeTarget {
  count?(): Promise<number>;
  selectOption?(value: string, options?: {timeout?: number}): Promise<unknown>;
  setChecked?(checked: boolean, options?: {timeout?: number}): Promise<unknown>;
  fill(value: string, options?: {timeout?: number}): Promise<unknown>;
}

export interface FillControlResult {
  found: boolean;
  kind: ControlKind;
  isSelect: boolean;
  isToggle: boolean;
  /** 动作前探针判定的敏感字段标记（回读 warning 只暴露长度）。 */
  sensitive: boolean;
}

const DEFAULT_FILL_TIMEOUT_MS = 10_000;

/** 在隔离 world 中运行控件探针；读不到时返回 undefined。 */
export async function readControlSnapshot(
  locator: ControlProbeTarget,
): Promise<ControlSnapshot | undefined> {
  const target =
    typeof locator.first === 'function' ? locator.first() : locator;
  if (typeof target.evaluate !== 'function') return undefined;
  const raw = await target.evaluate(probeFormControl, undefined, true);
  if (!raw || typeof raw !== 'object') return undefined;
  const snapshot = raw as ControlSnapshot;
  return typeof snapshot.value === 'string' ? snapshot : undefined;
}

/**
 * 按控件分类填充：select → selectOption，toggle + 布尔别名 → setChecked，
 * 其余 → fill。动作前的同一次探针同时给出敏感字段标记。
 */
export async function fillControl(
  locator: Locator | FormControlLocator,
  value: string,
  options: {timeoutMs?: number} = {},
): Promise<FillControlResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_FILL_TIMEOUT_MS;
  const target = locator as FormControlLocator;
  const bounded = <T>(operation: Promise<T>, label: string) =>
    withTimeout(operation, timeoutMs, `${label} 超时 (${timeoutMs}ms)`);

  const count =
    typeof target.count === 'function'
      ? await bounded(target.count(), '查找表单元素')
      : 1;
  if (count === 0) {
    return {
      found: false,
      kind: 'text',
      isSelect: false,
      isToggle: false,
      sensitive: false,
    };
  }

  let snapshot: ControlSnapshot | undefined;
  try {
    snapshot = await bounded(readControlSnapshot(target), '检测表单元素类型');
  } catch {
    snapshot = undefined;
  }
  const kind = snapshot?.kind ?? 'text';
  const desiredChecked =
    kind === 'toggle' ? parseToggleBoolean(value) : undefined;

  let operation: Promise<unknown>;
  if (kind === 'select' && typeof target.selectOption === 'function') {
    operation = target.selectOption(value, {timeout: timeoutMs});
  } else if (
    desiredChecked !== undefined &&
    typeof target.setChecked === 'function'
  ) {
    operation = target.setChecked(desiredChecked, {timeout: timeoutMs});
  } else {
    operation = target.fill(value, {timeout: timeoutMs});
  }
  await bounded(operation, '填充表单元素');

  return {
    found: true,
    kind,
    isSelect: kind === 'select',
    isToggle: kind === 'toggle',
    sensitive: snapshot ? isSensitiveField(snapshot) : false,
  };
}
