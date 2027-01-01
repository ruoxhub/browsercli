/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */
import {randomUUID} from 'node:crypto';

import type {BrowserContext, Page} from 'patchright';

import {withTimeout} from '../../utils/withTimeout.js';

import {withCdpSession} from './cdpUtils.js';

export interface CreatedPage {
  page: Page;
  backgroundMode?: 'native' | 'restored' | 'restoreFailed' | 'firstPage';
}

export function readPageFocus(page: Page) {
  return page.evaluate(() => ({
    hasFocus: document.hasFocus(),
    visibilityState: document.visibilityState,
  }));
}

async function probeFocus(page: Page, withoutEmulation = false) {
  try {
    if (!withoutEmulation)
      return await withTimeout(readPageFocus(page), 500, 'focus probe');
    // Patchright 默认模拟焦点，多页同时聚焦时短暂读取真实状态，不切换标签页。
    return await withCdpSession(page, async client => {
      await client.send('Emulation.setFocusEmulationEnabled', {enabled: false});
      try {
        return await withTimeout(readPageFocus(page), 500, 'focus probe');
      } finally {
        await client.send('Emulation.setFocusEmulationEnabled', {
          enabled: true,
        });
      }
    });
  } catch {
    return undefined;
  }
}

export async function findForegroundPage(
  pages: Page[],
): Promise<Page | undefined> {
  if (pages.length < 2) return pages[0];
  const states = await Promise.all(pages.map(page => probeFocus(page)));
  const focused = () =>
    pages.filter((page, i) => !page.isClosed() && states[i]?.hasFocus);
  if (focused().length > 1) {
    await Promise.all(
      pages.map(async (page, i) => {
        if (states[i]?.hasFocus)
          states[i] = (await probeFocus(page, true)) ?? states[i];
      }),
    );
  }
  const candidates = focused();
  if (candidates.length === 1) return candidates[0];
  const visible = pages.filter(
    (page, i) => !page.isClosed() && states[i]?.visibilityState === 'visible',
  );
  return visible.length === 1
    ? visible[0]
    : pages.find(page => !page.isClosed());
}

async function nativeBackgroundPage(
  context: BrowserContext,
): Promise<Page | undefined> {
  const existing = context.pages()[0];
  const browser = context.browser?.();
  // An empty isolated context has no page from which to obtain its CDP id.
  if (!existing || !browser?.newBrowserCDPSession) return;
  const root = await browser.newBrowserCDPSession().catch(() => undefined);
  if (!root) return;
  try {
    const info = await withCdpSession(existing, client =>
      client.send('Target.getTargetInfo'),
    ).catch(() => undefined);
    const browserContextId = info?.targetInfo.browserContextId;
    if (!browserContextId) return;
    // Correlate even if another tab is opened while Target.createTarget is pending.
    const url = 'about:blank#' + randomUUID();
    const created = await root
      .send('Target.createTarget', {url, background: true, browserContextId})
      .catch(() => undefined);
    if (!created) return;
    const matches = (page: Page) => page.url() === url;
    try {
      return (
        context.pages().find(matches) ??
        (await context.waitForEvent('page', {
          predicate: matches,
          timeout: 3000,
        }))
      );
    } catch (error) {
      // Never create a duplicate after successful target creation.
      await root
        .send('Target.closeTarget', {targetId: created.targetId})
        .catch(() => undefined);
      throw error;
    }
  } finally {
    await root.detach().catch(() => undefined);
  }
}

export async function createBackgroundPage(
  context: BrowserContext,
  pages: Page[],
  lastForeground?: Page,
): Promise<CreatedPage> {
  if (!pages.length)
    return {page: await context.newPage(), backgroundMode: 'firstPage'};
  const native = await nativeBackgroundPage(context);
  if (native) return {page: native, backgroundMode: 'native'};
  const states = await Promise.all(pages.map(page => probeFocus(page)));
  // Focus emulation may report multiple focused pages. Prefer the last known foreground tab.
  const candidates = pages.filter(
    (_, i) => states[i]?.visibilityState === 'visible' && states[i]?.hasFocus,
  );
  const previous =
    candidates.length === 1
      ? candidates[0]
      : lastForeground && pages.includes(lastForeground)
        ? lastForeground
        : (candidates[0] ?? pages[0]);
  const page = await context.newPage();
  try {
    await previous!.bringToFront();
    return {page, backgroundMode: 'restored'};
  } catch {
    return {page, backgroundMode: 'restoreFailed'};
  }
}
