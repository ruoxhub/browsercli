/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */
import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {resolveClickPoint} from '../../../../src/modules/browser/clickPoint.js';

interface MockFrameOptions {
  scrollFails?: boolean;
  noElement?: boolean;
  rects?: Array<{
    left: number;
    top: number;
    right?: number;
    bottom?: number;
    width: number;
    height: number;
  }>;
  boundingRect?: {x: number; y: number; width: number; height: number};
  contains?: (other: unknown) => boolean;
  elementFromPoint?: (x: number, y: number, self: unknown) => unknown;
  /** 模拟子 frame：页内 window.self !== window.top，boundingBox 给出顶层坐标。 */
  nested?: {boundingBox: {x: number; y: number} | null};
}

function makeMockFrame(options?: MockFrameOptions) {
  let scrolled = false;
  let disposed = 0;
  const mockEl = {
    getClientRects: () => options?.rects ?? [],
    getBoundingClientRect: () => {
      const r = options?.boundingRect ?? {x: 10, y: 20, width: 100, height: 40};
      return {
        left: r.x,
        top: r.y,
        right: r.x + r.width,
        bottom: r.y + r.height,
        width: r.width,
        height: r.height,
      };
    },
    contains: (other: unknown) => options?.contains?.(other) ?? false,
  };

  return {
    getScrolled: () => scrolled,
    page: () => ({
      evaluate: async () => 1,
    }),
    locator: (_selector: string) => ({
      scrollIntoViewIfNeeded: async () => {
        if (options?.scrollFails) throw new Error('scroll failed');
        scrolled = true;
      },
      elementHandle: async () => {
        if (options?.noElement) return null;
        return {
          evaluate: async (fn: any, args: any) => {
            const prevWin = (globalThis as any).window;
            const prevDoc = (globalThis as any).document;
            (globalThis as any).window = {
              innerWidth: 800,
              innerHeight: 600,
              ...(options?.nested ? {self: 'frame', top: 'top'} : {}),
            };
            (globalThis as any).document = {
              elementFromPoint: (x: number, y: number) => {
                if (options?.elementFromPoint) {
                  return options.elementFromPoint(x, y, mockEl);
                }
                return mockEl;
              },
            };
            try {
              return fn(mockEl, args);
            } finally {
              (globalThis as any).window = prevWin;
              (globalThis as any).document = prevDoc;
            }
          },
          boundingBox: async () => options?.nested?.boundingBox ?? null,
          dispose: async () => {
            disposed += 1;
          },
        };
      },
    }),
    getDisposed: () => disposed,
  };
}

describe('resolveClickPoint', () => {
  it('scrolls into view and picks largest visible rect for any locator', async () => {
    const frame = makeMockFrame({
      rects: [
        {left: 900, top: 900, right: 920, bottom: 920, width: 20, height: 20},
        {left: -10, top: 10, right: 90, bottom: 50, width: 100, height: 40},
      ],
    });

    const result = await resolveClickPoint(
      frame.locator('role=button[name="提交"]') as never,
    );

    assert.equal(frame.getScrolled(), true);
    assert.equal(frame.getDisposed(), 1);
    assert.equal(result.kind, 'point');
    if (result.kind !== 'point') return;
    assert.equal(result.source, 'clientRects');
    assert.equal(result.quadCount, 2);
    assert.equal(result.x, 40);
    assert.equal(result.y, 30);
  });

  it('selects alternative rect when the primary rect is obscured by another element', async () => {
    const frame = makeMockFrame({
      rects: [
        {left: 10, top: 10, right: 50, bottom: 50, width: 40, height: 40},
        {left: 60, top: 10, right: 90, bottom: 40, width: 30, height: 30},
      ],
      elementFromPoint: (x, y, self) => {
        if (x === 30 && y === 30) return {id: 'overlay'};
        return self;
      },
    });

    const result = await resolveClickPoint(frame.locator('#btn') as never);
    assert.equal(result.kind, 'point');
    if (result.kind !== 'point') return;
    assert.equal(result.source, 'clientRects');
    assert.equal(result.quadCount, 2);
    assert.equal(result.x, 75);
    assert.equal(result.y, 25);
  });

  it('reports obscured instead of a point when every candidate is covered', async () => {
    const frame = makeMockFrame({
      rects: [
        {left: 10, top: 10, right: 50, bottom: 50, width: 40, height: 40},
        {left: 60, top: 10, right: 90, bottom: 40, width: 30, height: 30},
      ],
      elementFromPoint: () => ({id: 'full-overlay'}),
    });

    const result = await resolveClickPoint(frame.locator('#btn') as never);
    assert.deepEqual(result, {kind: 'obscured', quadCount: 2});
    assert.equal(frame.getDisposed(), 1);
  });

  it('treats an unconfirmed hit (elementFromPoint null) as obscured', async () => {
    const frame = makeMockFrame({
      rects: [
        {left: 10, top: 10, right: 50, bottom: 50, width: 40, height: 40},
      ],
      elementFromPoint: () => null,
    });

    const result = await resolveClickPoint(frame.locator('#btn') as never);
    assert.deepEqual(result, {kind: 'obscured', quadCount: 1});
  });

  it('accepts a hit on a descendant of the target', async () => {
    const child = {id: 'icon'};
    const frame = makeMockFrame({
      rects: [{left: 0, top: 0, right: 40, bottom: 40, width: 40, height: 40}],
      elementFromPoint: () => child,
      contains: other => other === child,
    });
    const locator = frame.locator('#btn');
    const result = await resolveClickPoint(locator as never);
    assert.equal(result.kind, 'point');
  });

  it('checks occlusion on the bounding rect fallback too', async () => {
    const frame = makeMockFrame({
      rects: [],
      boundingRect: {x: 100, y: 200, width: 50, height: 20},
      elementFromPoint: () => ({id: 'overlay'}),
    });

    const result = await resolveClickPoint(frame.locator('#btn') as never);
    assert.deepEqual(result, {kind: 'obscured', quadCount: 0});
  });

  it('maps a subframe point to top-level viewport coordinates', async () => {
    const frame = makeMockFrame({
      rects: [
        {left: 10, top: 20, right: 50, bottom: 40, width: 40, height: 20},
      ],
      boundingRect: {x: 10, y: 20, width: 40, height: 20},
      nested: {boundingBox: {x: 110, y: 320}},
    });

    const result = await resolveClickPoint(frame.locator('#btn') as never);
    assert.deepEqual(result, {
      kind: 'point',
      x: 130,
      y: 330,
      source: 'clientRects',
      quadCount: 1,
    });
  });

  it('disposes the handle when geometry evaluation throws', async () => {
    const frame = makeMockFrame({rects: []});
    const locator = frame.locator('#btn');
    const original = locator.elementHandle;
    locator.elementHandle = async () => ({
      ...(await original())!,
      evaluate: async () => {
        throw new Error('Execution context was destroyed');
      },
    });

    const result = await resolveClickPoint(locator as never);
    assert.deepEqual(result, {kind: 'jsClick'});
    assert.equal(frame.getDisposed(), 1);
  });

  it('falls back to getBoundingClientRect when client rects are empty', async () => {
    const frame = makeMockFrame({
      rects: [],
      boundingRect: {x: 100, y: 200, width: 50, height: 20},
    });

    const result = await resolveClickPoint(frame.locator('#btn') as never);
    assert.equal(result.kind, 'point');
    if (result.kind !== 'point') return;
    assert.equal(result.source, 'boundingRect');
    assert.equal(result.quadCount, 0);
    assert.equal(result.x, 125);
    assert.equal(result.y, 210);
  });

  it('reports jsClick when locator cannot find element handle', async () => {
    const frame = makeMockFrame({noElement: true});

    const result = await resolveClickPoint(frame.locator('#missing') as never);
    assert.deepEqual(result, {kind: 'jsClick'});
  });

  it('reports jsClick when both rects are zero-area instead of clicking the viewport origin', async () => {
    const frame = makeMockFrame({
      rects: [],
      boundingRect: {x: 0, y: 0, width: 0, height: 0},
    });

    const result = await resolveClickPoint(frame.locator('#hidden') as never);
    assert.deepEqual(result, {kind: 'jsClick'});
  });
});
