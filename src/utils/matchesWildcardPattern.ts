/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

export function matchesWildcardPattern(
  value: string,
  pattern: string,
): boolean {
  const segments = pattern.split('*').filter(s => s.length > 0);
  let offset = 0;
  for (const segment of segments) {
    const nextIndex = value.indexOf(segment, offset);
    if (nextIndex === -1) return false;
    offset = nextIndex + segment.length;
  }
  return true;
}
