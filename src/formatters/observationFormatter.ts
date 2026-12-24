/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Observation 格式化器（ADR-0010）：
 * 将 `--observe` 的 observation 负载渲染为简洁文本行，与 structuredContent 同源。
 */

import type {ObservationPayload} from '../modules/observation/actionObservation.js';

/** observation 的简洁文本行（ADR-0010：与 structuredContent 同源）。 */
export function formatObservationLines(
  observation: ObservationPayload,
): string[] {
  const lines: string[] = [
    `observation: waitedMs=${observation.waitedMs} settled=${observation.settled} requests=${observation.requests.length} pending=${observation.pending.length} failed=${observation.failed.length} pageErrors=${observation.pageErrors.length}`,
  ];
  const pendingIds = new Set(observation.pending.map(req => req.id ?? req.url));
  const listedIds = new Set(
    observation.requests.map(req => req.id ?? `${req.method} ${req.url}`),
  );
  for (const req of observation.requests) {
    const status = req.status !== undefined ? ` [${req.status}]` : '';
    const error = req.error !== undefined ? ` !${req.error}` : '';
    const pending = pendingIds.has(req.id ?? req.url) ? ' (pending)' : '';
    lines.push(
      `  ${req.method} ${req.url}${status} (${req.resourceType})${error}${pending}`,
    );
  }
  for (const req of observation.failed) {
    const key = req.id ?? `${req.method} ${req.url}`;
    if (listedIds.has(key)) continue;
    lines.push(
      `  ${req.method} ${req.url}${req.status !== undefined ? ` [${req.status}]` : ''} (${req.resourceType}) !${req.error ?? 'failed'}`,
    );
  }
  for (const err of observation.pageErrors) {
    lines.push(`  pageerror: ${err}`);
  }
  if (observation.snapshot) {
    lines.push(...observation.snapshot.lines);
  }
  return lines;
}
