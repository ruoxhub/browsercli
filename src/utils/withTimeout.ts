/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {createToolError, ErrorCodes} from './errors.js';

export async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  message: string,
  signal?: AbortSignal,
): Promise<T> {
  let handle: NodeJS.Timeout | undefined;
  let onAbort: () => void;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        onAbort = () => reject(signal.reason);
        if (signal?.aborted) return onAbort();
        signal?.addEventListener('abort', onAbort, {once: true});
        handle = setTimeout(
          () => reject(createToolError(ErrorCodes.TIMEOUT, message)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (handle) clearTimeout(handle);
    signal?.removeEventListener('abort', onAbort);
  }
}
