/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */
import type {HTTPRequest} from '../../third_party/index.js';

/** CDP uses mixed case header names, Patchright lowercases them. */
export function isPreflight(
  method: string,
  headers: Record<string, string>,
): boolean {
  return (
    method === 'OPTIONS' &&
    Object.keys(headers).some(
      name => name.toLowerCase() === 'access-control-request-method',
    )
  );
}

export function resourceType(
  request: Pick<HTTPRequest, 'method' | 'resourceType' | 'headers'>,
): string {
  const type = request.resourceType();
  if (type !== 'other') return type;
  const headers = request.headers();
  if (isPreflight(request.method(), headers)) return 'preflight';
  if (
    /^prefetch\b/i.test(headers['sec-purpose'] ?? headers['Sec-Purpose'] ?? '')
  )
    return 'prefetch';
  return type;
}
