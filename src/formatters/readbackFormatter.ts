/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * 回读 warning 格式化器（ADR-0010）：
 * 将 `fill` / `fill_form` / `select` 的 warnings 负载渲染为简洁文本行。
 */

import type {ReadbackWarning} from '../modules/snapshot/readback.js';

/** 回读 warning 的简洁文本行（ADR-0010：与 structuredContent 同源）。 */
export function formatReadbackWarningLines(
  warnings: readonly ReadbackWarning[],
): string[] {
  return warnings.map(warning => {
    const parts = [`warning: ${warning.code}`];
    if (warning.uid) parts.push(`uid=${warning.uid}`);
    else parts.push(`target=${warning.target}`);
    parts.push(`expected=${JSON.stringify(warning.expected)}`);
    parts.push(`actual=${JSON.stringify(warning.actual)}`);
    return parts.join(' ');
  });
}
