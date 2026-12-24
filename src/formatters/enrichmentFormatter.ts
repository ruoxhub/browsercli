/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * 响应增强段格式化器（ADR-0010）：
 * 将 `--observe` 的 observation 与 `fill`/`fill_form`/`select` 的 warnings 负载
 * 渲染为 CLI 文本段（`## Observation` / `## Warnings`），供 md 与 TOON 输出共用。
 *
 * 这里只做渲染；数据形状判定（type guard）留在 modules 层与数据定义同处。
 */

import {isObservationPayload} from '../modules/observation/actionObservation.js';
import {isReadbackWarning} from '../modules/snapshot/readback.js';

import {formatObservationLines} from './observationFormatter.js';
import {formatReadbackWarningLines} from './readbackFormatter.js';

/**
 * 渲染 structuredContent 中的 observation / warnings 文本段。
 * 无对应内容时返回空数组（调用方直接展开即可）。
 */
export function renderEnrichmentSections(
  structured: Record<string, unknown>,
): string[] {
  const lines: string[] = [];
  if (isObservationPayload(structured.observation)) {
    lines.push(
      '',
      '## Observation',
      '```text',
      ...formatObservationLines(structured.observation),
      '```',
    );
  }
  const warnings = Array.isArray(structured.warnings)
    ? structured.warnings.filter(isReadbackWarning)
    : [];
  if (warnings.length > 0) {
    lines.push(
      '',
      '## Warnings',
      ...formatReadbackWarningLines(warnings).map(line => `- ${line}`),
    );
  }
  return lines;
}
