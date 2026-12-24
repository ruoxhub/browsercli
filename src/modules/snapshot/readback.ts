/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * 回读判定（spec #29 增量 4）：
 * `fill` / `fill_form` / `select` 动作后的纯函数判定，不依赖 page 对象。
 *
 * 判定顺序：导航 → 元素脱离 → 一致（无 warning）→ `maxlength` 截断 → 其他改写。
 * 敏感字段（password 等）的 expected/actual 只暴露长度。
 */

export type ReadbackWarningCode =
  | 'value_truncated'
  | 'value_rewritten'
  | 'element_detached'
  | 'navigated';

export interface ReadbackWarning {
  code: ReadbackWarningCode;
  /** 定位到的 uid；使用 selector 定位时为 null（保持字段始终存在）。 */
  uid: string | null;
  /** 目标描述：`uid=1_4` 或选择器文本。 */
  target: string;
  /** 期望值；敏感字段为字符长度。 */
  expected: string | number;
  /** 回读到的实际值；敏感字段为字符长度，无法读取时为 null。 */
  actual: string | number | null;
}

const READBACK_WARNING_CODES = new Set<string>([
  'value_truncated',
  'value_rewritten',
  'element_detached',
  'navigated',
]);

/** structuredContent.warnings 条目的形状守卫（替代盲 cast）。 */
export function isReadbackWarning(value: unknown): value is ReadbackWarning {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const candidate = value as Partial<ReadbackWarning>;
  return (
    typeof candidate.code === 'string' &&
    READBACK_WARNING_CODES.has(candidate.code) &&
    typeof candidate.target === 'string'
  );
}

/** 在隔离 world 中回读到的控件状态（由 `probeReadbackValue` 产出）。 */
export interface ReadbackProbe {
  kind: 'text' | 'select' | 'toggle' | 'contenteditable';
  value: string;
  /** 等价实际值（如 select 的 option label 与 value 都算匹配）。 */
  alternates?: string[];
  /** `maxlength`（仅大于 0 时有意义）。 */
  maxLength?: number;
  type?: string;
  name?: string;
  id?: string;
  autocomplete?: string;
}

/**
 * 回读探针：会被序列化后在页面隔离 world 中执行，因此不得引用外部作用域。
 */
export function probeReadbackValue(el: Element): ReadbackProbe {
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
    return {
      kind: 'select',
      value: select.value ?? '',
      alternates,
    };
  }
  if (tag === 'INPUT') {
    const input = el as HTMLInputElement;
    const type = (input.type ?? '').toLowerCase();
    if (type === 'checkbox' || type === 'radio') {
      return {
        kind: 'toggle',
        value: String(Boolean(input.checked)),
        type,
        name: input.name ?? '',
        id: input.id ?? '',
        autocomplete: input.autocomplete ?? '',
      };
    }
    const maxLength = input.maxLength > 0 ? input.maxLength : undefined;
    return {
      kind: 'text',
      value: input.value ?? '',
      ...(maxLength !== undefined ? {maxLength} : {}),
      type,
      name: input.name ?? '',
      id: input.id ?? '',
      autocomplete: input.autocomplete ?? '',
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
  return {
    kind: 'contenteditable',
    value: el.textContent ?? '',
  };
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

export interface ReadbackDecisionInput {
  uid?: string;
  /** 目标描述（`uid=1_4` 或选择器）。 */
  target: string;
  expected: string;
  /** 回读结果；`undefined` 表示回读不可用（不产生 warning）。 */
  probe?: ReadbackProbe | null;
  /** 元素已脱离 DOM。 */
  detached?: boolean;
  /** 动作窗口内发生了主 frame 导航。 */
  navigated?: boolean;
  /** 动作前已知的敏感字段标记（回读探针不可用时仍能脱敏）。 */
  sensitive?: boolean;
}

function redact(value: string, sensitive: boolean): string | number {
  return sensitive ? value.length : value;
}

/**
 * 回读判定：返回 undefined 表示值与期望一致（无需 warning）。
 */
export function decideReadbackWarning(
  input: ReadbackDecisionInput,
): ReadbackWarning | undefined {
  const {target, expected, probe, navigated, detached} = input;
  const sensitive =
    input.sensitive ?? (probe ? isSensitiveField(probe) : false);
  const base = {
    uid: input.uid ?? null,
    target,
  };
  const redactedExpected = redact(expected, sensitive);

  if (navigated) {
    return {
      ...base,
      code: 'navigated',
      expected: redactedExpected,
      actual: null,
    };
  }

  if (detached) {
    return {
      ...base,
      code: 'element_detached',
      expected: redactedExpected,
      actual: null,
    };
  }

  if (!probe) {
    // 回读不可用（探针缺失或页面拒绝读取）：不下结论，避免误报
    return undefined;
  }

  const alternates = probe.alternates ?? [];
  if (probe.value === expected || alternates.includes(expected)) {
    return undefined;
  }

  const maxLength = probe.maxLength;
  const truncated =
    maxLength !== undefined &&
    maxLength > 0 &&
    expected.length > maxLength &&
    probe.value === expected.slice(0, maxLength);

  return {
    ...base,
    code: truncated ? 'value_truncated' : 'value_rewritten',
    expected: redactedExpected,
    actual: redact(probe.value, sensitive),
  };
}

/** 回读所需的最小 Locator 接口（便于单测注入伪定位器）。 */
export interface ReadbackLocator {
  count?(): Promise<number>;
  first?(): ReadbackLocator;
  /**
   * 与 Playwright `Locator.evaluate` 同形：第三参数 `isolatedContext` 必须为 true，
   * 回读探针只在隔离 world 中执行，页面 JS 无法观测（spec #29 用户故事 32）。
   */
  evaluate?(
    fn: (el: Element) => unknown,
    options?: {timeout?: number},
    isolatedContext?: boolean,
  ): Promise<unknown>;
}

/** 在隔离 world 中求值：显式传 `isolatedContext: true`，不依赖框架默认值。 */
async function evaluateIsolated(
  target: ReadbackLocator,
  fn: (el: Element) => unknown,
): Promise<unknown> {
  if (typeof target.evaluate !== 'function') return undefined;
  return await target.evaluate(fn, undefined, true);
}

export type ReadbackOutcome =
  | {status: 'ok'; probe: ReadbackProbe}
  | {status: 'detached'}
  | {status: 'unknown'};

const DETACHED_ERROR =
  /detached|not attached|not found|no element|element is not/i;

/**
 * 在隔离 world 中回读已填充控件的当前值。
 * - `count() === 0` 或求值报「元素不存在」→ `detached`
 * - 其余不可读情形 → `unknown`（不产生 warning）
 */
export async function readBackLocator(
  locator: ReadbackLocator,
): Promise<ReadbackOutcome> {
  try {
    if (typeof locator.count === 'function') {
      const count = await locator.count();
      if (count <= 0) return {status: 'detached'};
    }
    const target =
      typeof locator.first === 'function' ? locator.first() : locator;
    if (typeof target.evaluate !== 'function') return {status: 'unknown'};
    const raw = await evaluateIsolated(target, probeReadbackValue);
    if (!raw || typeof raw !== 'object') return {status: 'unknown'};
    const probe = raw as ReadbackProbe;
    if (typeof probe.value !== 'string') return {status: 'unknown'};
    return {status: 'ok', probe};
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (DETACHED_ERROR.test(message)) return {status: 'detached'};
    return {status: 'unknown'};
  }
}

/** 字段敏感元数据探针（同样在隔离 world 中执行）。 */
export function probeFieldMeta(el: Element): {
  type?: string;
  name?: string;
  id?: string;
  autocomplete?: string;
} {
  const tag = el.tagName ? el.tagName.toUpperCase() : '';
  if (tag === 'INPUT') {
    const input = el as HTMLInputElement;
    return {
      type: (input.type ?? '').toLowerCase(),
      name: input.name ?? '',
      id: input.id ?? '',
      autocomplete: input.autocomplete ?? '',
    };
  }
  if (tag === 'TEXTAREA') {
    const textarea = el as HTMLTextAreaElement;
    return {
      type: 'textarea',
      name: textarea.name ?? '',
      id: textarea.id ?? '',
      autocomplete: textarea.autocomplete ?? '',
    };
  }
  return {};
}

/** 动作前读取字段敏感元数据（隔离 world，只读）；失败时按非敏感处理。 */
export async function probeLocatorSensitivity(
  locator: ReadbackLocator,
): Promise<boolean> {
  try {
    const target =
      typeof locator.first === 'function' ? locator.first() : locator;
    if (typeof target.evaluate !== 'function') return false;
    const raw = await evaluateIsolated(target, probeFieldMeta);
    if (!raw || typeof raw !== 'object') return false;
    return isSensitiveField(raw as Record<string, string | undefined>);
  } catch {
    return false;
  }
}

/**
 * 回读一个已填充目标并判定 warning（无 warning 返回 undefined）。
 */
export async function checkReadback(params: {
  locator: ReadbackLocator;
  uid?: string;
  target: string;
  expected: string;
  navigated?: boolean;
  sensitive?: boolean;
}): Promise<ReadbackWarning | undefined> {
  if (params.navigated) {
    // 导航后旧元素已随文档销毁：直接给 navigated，不再回读
    return decideReadbackWarning({
      ...(params.uid !== undefined ? {uid: params.uid} : {}),
      target: params.target,
      expected: params.expected,
      ...(params.sensitive !== undefined ? {sensitive: params.sensitive} : {}),
      navigated: true,
    });
  }
  const outcome = await readBackLocator(params.locator);
  return decideReadbackWarning({
    ...(params.uid !== undefined ? {uid: params.uid} : {}),
    target: params.target,
    expected: params.expected,
    ...(params.sensitive !== undefined ? {sensitive: params.sensitive} : {}),
    ...(params.navigated ? {navigated: true} : {}),
    ...(outcome.status === 'ok'
      ? {probe: outcome.probe}
      : outcome.status === 'detached'
        ? {detached: true}
        : {}),
  });
}
