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

import {
  type ControlProbeTarget,
  type ControlSnapshot,
  isSensitiveField,
  parseToggleBoolean,
  readControlSnapshot,
} from '../dom/formControl.js';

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

export interface ReadbackDecisionInput {
  uid?: string;
  /** 目标描述（`uid=1_4` 或选择器）。 */
  target: string;
  expected: string;
  /** 回读结果；`undefined` 表示回读不可用（不产生 warning）。 */
  probe?: ControlSnapshot | null;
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
  // toggle 的期望值可用布尔别名（yes/on/1…），按同一归一化比对
  const desiredChecked =
    probe.kind === 'toggle' ? parseToggleBoolean(expected) : undefined;
  if (desiredChecked !== undefined && probe.value === String(desiredChecked)) {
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
export interface ReadbackLocator extends ControlProbeTarget {
  count?(): Promise<number>;
}

export type ReadbackOutcome =
  | {status: 'ok'; probe: ControlSnapshot}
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
    const probe = await readControlSnapshot(locator);
    return probe ? {status: 'ok', probe} : {status: 'unknown'};
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (DETACHED_ERROR.test(message)) return {status: 'detached'};
    return {status: 'unknown'};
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
