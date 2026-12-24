/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {Locator} from 'patchright';

import {
  createToolError,
  ErrorCodes,
  ToolError,
  type ToolErrorCode,
} from '../../utils/errors.js';
import type {ContextPage} from '../ToolDefinition.js';

export const NO_ACTIVE_PAGE_MESSAGE = '当前没有活动的页面';

export type ElementFailureKind = 'transient' | 'permanent';

export interface ClassifiedElementError {
  kind: ElementFailureKind;
  code: ToolErrorCode;
  message: string;
  suggestion?: string;
  candidatesCount?: number;
}

/** 读取错误对象的 name，非对象或缺失时返回空串。 */
function readErrorName(error: unknown): string {
  if (error instanceof Error) {
    return error.name;
  }
  if (typeof error === 'object' && error !== null && 'name' in error) {
    return String((error as {name: unknown}).name);
  }
  return '';
}

/**
 * 分类 Playwright / Patchright 抛出的元素定位与动作错误。
 *
 * ⚠️ 重要设计契约（方向与直觉可能相反）：
 * 1. 0 匹配 / 超时 (TimeoutError) → `transient`（可重试）。
 *    页面元素渲染是异步的，DOM 此时未就绪不代表选择器有误，可自动重试或等待。
 * 2. 多匹配 (strict mode violation) → `permanent`（不可重试，ELEMENT_LOCATOR_AMBIGUOUS）。
 *    在不改变选择器或不加 `>> nth=N` 的情况下重复尝试必定再次命中相同歧义，必须立即报错迫使调用方修正选择器。
 * 3. 语法解析失败 → `permanent`（不可重试，VALIDATION）。
 * 4. 兜底错误 → `permanent` (RUNTIME)。
 */
export function classifyElementError(error: unknown): ClassifiedElementError {
  const errorName = readErrorName(error);
  const rawMessage = error instanceof Error ? error.message : String(error);

  // 0. uid 解析错误（快照管理器抛出，保留候选数量上下文）
  if (error instanceof ToolError) {
    if (error.code === ErrorCodes.UID_AMBIGUOUS) {
      const candidates = error.context?.candidatesCount;
      return {
        kind: 'permanent',
        code: ErrorCodes.UID_AMBIGUOUS,
        message: error.message,
        suggestion: '重新运行 take_snapshot 获取唯一 uid 后再操作',
        ...(typeof candidates === 'number'
          ? {candidatesCount: candidates}
          : {}),
      };
    }
    if (error.code === ErrorCodes.UID_STALE) {
      return {
        kind: 'permanent',
        code: ErrorCodes.UID_STALE,
        message: error.message,
        suggestion: 'uid 已失效（导航或元素消失），请重新运行 take_snapshot',
      };
    }
  }

  // 1. 超时 / 0 匹配：优先比对稳定类名 Error.name === 'TimeoutError'，正则兜底
  if (
    errorName === 'TimeoutError' ||
    /Timeout \d+ms exceeded/i.test(rawMessage)
  ) {
    return {
      kind: 'transient',
      code: ErrorCodes.TIMEOUT,
      message: rawMessage,
      suggestion: '元素可能尚未渲染；可重试或先 wait_for_element',
    };
  }

  // 2. Strict 模式歧义（多匹配）
  const strictMatch = rawMessage.match(/resolved to (\d+) elements/i);
  if (/strict mode violation/i.test(rawMessage) || strictMatch) {
    const candidatesCount = strictMatch
      ? parseInt(strictMatch[1], 10)
      : undefined;
    return {
      kind: 'permanent',
      code: ErrorCodes.ELEMENT_LOCATOR_AMBIGUOUS,
      message: rawMessage,
      suggestion: '用 >> nth=N 消歧或收紧定位器条件',
      candidatesCount,
    };
  }

  // 3. 选择器语法错误（注意：不宽泛匹配 "is not a"，避免误判 Node is not an HTMLInputElement）
  if (
    /while parsing|Unexpected token|is not a valid selector|InvalidSelectorError/i.test(
      rawMessage,
    )
  ) {
    return {
      kind: 'permanent',
      code: ErrorCodes.VALIDATION,
      message: rawMessage,
      suggestion: '定位器语法错误，请检查 CSS/role=/text=/xpath= 语法',
    };
  }

  // 4. 兜底
  return {
    kind: 'permanent',
    code: ErrorCodes.RUNTIME,
    message: rawMessage,
  };
}

/**
 * 将底层元素错误转换为标准统一的 ToolError
 */
export function toElementError(
  error: unknown,
  context: {
    toolName: string;
    selector?: string;
    uid?: string;
    target?: string;
    [key: string]: unknown;
  },
): ToolError {
  if (error instanceof ToolError) {
    return error;
  }

  const classification = classifyElementError(error);
  const errorContext: Record<string, unknown> = {
    ...context,
    originalError: classification.message,
  };

  if (classification.suggestion) {
    errorContext.suggestion = classification.suggestion;
  }
  if (classification.candidatesCount !== undefined) {
    errorContext.candidatesCount = classification.candidatesCount;
  }

  return createToolError(
    classification.code,
    classification.message,
    errorContext,
    classification.kind === 'transient',
  );
}

export interface ResolveTargetOptions {
  uid?: string;
  selector?: string;
  toolName?: string;
}

/**
 * 解析交互目标定位器（支持 uid 与 selector 双模）。
 */
export async function resolveTargetLocator(
  context: ContextPage,
  options: ResolveTargetOptions,
): Promise<{locator: Locator; targetDescription: string}> {
  const {uid, selector, toolName = 'element_action'} = options;

  if (uid) {
    return {
      locator: await context.getLocatorByUid(uid),
      targetDescription: `uid=${uid}`,
    };
  }

  if (selector) {
    const frame = context.getSelectedFrameOrNull();
    if (!frame) {
      throw createToolError(
        ErrorCodes.FRAME_REQUIRED,
        '当前没有活动的 Frame，无法解析选择器。',
        {toolName, selector},
      );
    }
    return {locator: frame.locator(selector), targetDescription: selector};
  }

  throw createToolError(
    ErrorCodes.VALIDATION,
    'uid 与 selector 至少需要提供一项。',
    {toolName},
  );
}
