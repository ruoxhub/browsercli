/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */
import type {Locator, Page} from 'patchright';

import {withTimeout} from '../../utils/withTimeout.js';
import {withCdpSession} from '../browser/cdpUtils.js';

// Patchright exposes PNG and JPEG only. Use Chrome's native WebP encoder.
export async function captureWebp(
  page: Page,
  options: {
    locator?: Locator;
    fullPage?: boolean;
    quality?: number;
    omitBackground?: boolean;
    timeout: number;
  },
): Promise<Buffer> {
  const {locator, fullPage, quality, omitBackground, timeout} = options;
  const deadline = Date.now() + timeout;
  const timeoutError = '执行截图 超时 (' + timeout + 'ms)';
  const remaining = () => Math.max(1, deadline - Date.now());
  if (locator) await locator.scrollIntoViewIfNeeded({timeout});
  return withCdpSession(page, async client => {
    let clip;
    if (locator || fullPage) {
      const {cssContentSize, cssVisualViewport} = await withTimeout(
        client.send('Page.getLayoutMetrics'),
        remaining(),
        timeoutError,
      );
      if (locator) {
        const box = await locator.boundingBox({timeout: remaining()});
        if (!box || box.width <= 0 || box.height <= 0)
          throw new Error('Element has no visible bounding box.');
        clip = {
          ...box,
          x: box.x + cssVisualViewport.pageX,
          y: box.y + cssVisualViewport.pageY,
          scale: 1,
        };
      } else {
        clip = {...cssContentSize, scale: 1};
      }
    }
    try {
      if (omitBackground)
        await withTimeout(
          client.send('Emulation.setDefaultBackgroundColorOverride', {
            color: {r: 0, g: 0, b: 0, a: 0},
          }),
          remaining(),
          timeoutError,
        );
      const {data} = await withTimeout(
        client.send('Page.captureScreenshot', {
          format: 'webp',
          quality,
          clip,
          captureBeyondViewport: Boolean(clip),
        }),
        remaining(),
        timeoutError,
      );
      return Buffer.from(data, 'base64');
    } finally {
      if (omitBackground)
        await client.send('Emulation.setDefaultBackgroundColorOverride');
    }
  });
}
