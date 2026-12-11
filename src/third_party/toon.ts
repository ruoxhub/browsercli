/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

export type ToonEncode = (val: unknown) => string;

let cachedToonEncode: ToonEncode | undefined;

export async function getToonEncode(): Promise<ToonEncode> {
  if (cachedToonEncode) return cachedToonEncode;
  try {
    const {encode} = await import('@toon-format/toon');
    cachedToonEncode = encode;
    return encode;
  } catch {
    throw new Error(
      'The `@toon-format/toon` package is required to use --output-format toon. ' +
        'Make sure it is installed:\n- npm install @toon-format/toon',
    );
  }
}
