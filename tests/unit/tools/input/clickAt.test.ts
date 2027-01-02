/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */
import assert from 'node:assert/strict';
import {describe, it} from 'node:test';

import {clickAt} from '../../../../src/tools/input.js';
import {ToolError} from '../../../../src/utils/errors.js';
import {FRAME_SCENES, frameScene} from '../../helpers/fakeFrameScene.js';

function makeResponse() {
  let structuredContent: Record<string, unknown> | undefined;
  return {
    response: {
      setStructuredContent: (content: unknown) => {
        structuredContent = content as Record<string, unknown>;
      },
    },
    getContent: () => structuredContent,
  };
}

function makeCdpClient() {
  const calls: Array<{method: string; params?: Record<string, unknown>}> = [];
  return {
    calls,
    client: {
      send: async (method: string, params?: Record<string, unknown>) => {
        calls.push({method, params});
        return {};
      },
      detach: async () => undefined,
    },
  };
}

interface Rect {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

interface LocatorOptions {
  noElement?: boolean;
  rects?: Rect[];
  /** 返回命中元素；缺省命中目标本身。 */
  elementFromPoint?: (x: number, y: number, self: unknown) => unknown;
  evaluateError?: Error;
}

function makeLocator(options: LocatorOptions = {}) {
  let clicked = false;
  let disposed = 0;
  const mockEl = {
    getClientRects: () =>
      options.rects ?? [
        {left: 0, top: 0, right: 100, bottom: 50, width: 100, height: 50},
      ],
    getBoundingClientRect: () => ({
      left: 0,
      top: 0,
      right: 100,
      bottom: 50,
      width: 100,
      height: 50,
    }),
    contains: () => false,
    getRootNode: () => (globalThis as any).document,
  };
  const handle = {
    evaluate: async (fn: any, args: any) => {
      if (options.evaluateError) throw options.evaluateError;
      const prevWin = (globalThis as any).window;
      const prevDoc = (globalThis as any).document;
      (globalThis as any).window = {innerWidth: 800, innerHeight: 600};
      (globalThis as any).document = {
        elementFromPoint: (x: number, y: number) =>
          options.elementFromPoint
            ? options.elementFromPoint(x, y, mockEl)
            : mockEl,
      };
      try {
        return fn(mockEl, args);
      } finally {
        (globalThis as any).window = prevWin;
        (globalThis as any).document = prevDoc;
      }
    },
    dispose: async () => {
      disposed += 1;
    },
  };
  const locator = {
    scrollIntoViewIfNeeded: async () => undefined,
    elementHandle: async () => (options.noElement ? null : handle),
    // 旧 uid 降级路径读取的整体包围盒；统一落点后不应再被使用。
    boundingBox: async () => ({x: 0, y: 0, width: 100, height: 50}),
    click: async () => {
      clicked = true;
    },
  };
  return {
    locator,
    getClicked: () => clicked,
    getDisposed: () => disposed,
  };
}

function makePage(
  client: unknown,
  target: ReturnType<typeof makeLocator>,
  withUid = false,
) {
  const rawPage = {
    context: () => ({newCDPSession: async () => client}),
    evaluate: async () => 1,
  };
  const frame = {
    page: () => rawPage,
    locator: () => target.locator,
  };
  return {
    rawPage,
    getSelectedFrameOrNull: () => frame,
    ...(withUid ? {getLocatorByUid: async () => target.locator} : {}),
  };
}

describe('click_at', () => {
  it('clicks at the resolved client rect center for any locator', async () => {
    const {calls, client} = makeCdpClient();
    const {response, getContent} = makeResponse();
    const target = makeLocator();

    await clickAt.handler(
      {
        page: makePage(client, target),
        params: {selector: 'role=button[name="提交"]'},
      } as never,
      response as never,
      {} as never,
    );

    const pressed = calls.find(call => call.params?.type === 'mousePressed');
    assert.equal(pressed?.params?.x, 50);
    assert.equal(pressed?.params?.y, 25);
    assert.equal(
      (getContent()?.data as Record<string, unknown>)?.source,
      'clientRects',
    );
  });

  it('falls back to locator.click() and reports jsClick when element handle is null', async () => {
    const {calls, client} = makeCdpClient();
    const {response, getContent} = makeResponse();
    const target = makeLocator({noElement: true});

    await clickAt.handler(
      {
        page: makePage(client, target),
        params: {selector: '#missing'},
      } as never,
      response as never,
      {} as never,
    );

    assert.equal(target.getClicked(), true);
    assert.equal(calls.length, 0);
    assert.equal(
      (getContent()?.data as Record<string, unknown>)?.source,
      'jsClick',
    );
  });

  it('uid path shares the selector geometry: skips an obscured first rect', async () => {
    const {calls, client} = makeCdpClient();
    const {response, getContent} = makeResponse();
    const target = makeLocator({
      rects: [
        {left: 10, top: 10, right: 50, bottom: 50, width: 40, height: 40},
        {left: 60, top: 10, right: 90, bottom: 40, width: 30, height: 30},
      ],
      elementFromPoint: (x, y, self) =>
        x === 30 && y === 30 ? {id: 'overlay'} : self,
    });

    await clickAt.handler(
      {
        page: makePage(client, target, true),
        params: {uid: '1_4'},
      } as never,
      response as never,
      {} as never,
    );

    const pressed = calls.find(call => call.params?.type === 'mousePressed');
    assert.equal(pressed?.params?.x, 75);
    assert.equal(pressed?.params?.y, 25);
    const data = getContent()?.data as Record<string, unknown>;
    assert.equal(data.source, 'clientRects');
    assert.equal(data.uid, '1_4');
    assert.equal(data.quadCount, 2);
  });

  it('refuses to dispatch when every candidate point is obscured', async () => {
    for (const params of [{selector: '#btn'}, {uid: '1_4'}]) {
      const {calls, client} = makeCdpClient();
      const {response, getContent} = makeResponse();
      const target = makeLocator({
        rects: [
          {left: 10, top: 10, right: 50, bottom: 50, width: 40, height: 40},
          {left: 60, top: 10, right: 90, bottom: 40, width: 30, height: 30},
        ],
        elementFromPoint: () => ({id: 'full-overlay'}),
      });

      await assert.rejects(
        clickAt.handler(
          {page: makePage(client, target, true), params} as never,
          response as never,
          {} as never,
        ),
        (error: unknown) =>
          error instanceof ToolError &&
          error.code === 'ELEMENT_OBSCURED' &&
          /遮挡/.test(error.message) &&
          error.retryable === true,
      );
      assert.deepEqual(calls, [], 'no mouse event may reach an obscured point');
      assert.equal(target.getClicked(), false, 'no locator.click fallback');
      assert.equal(getContent(), undefined);
      assert.equal(target.getDisposed(), 1);
    }
  });

  it('disposes the element handle on success, fallback and failure paths', async () => {
    const cases: Array<{options: LocatorOptions; rejects: boolean}> = [
      {options: {}, rejects: false},
      {options: {rects: []}, rejects: false},
      {options: {evaluateError: new Error('boom')}, rejects: false},
      {options: {elementFromPoint: () => ({id: 'overlay'})}, rejects: true},
    ];
    for (const {options, rejects} of cases) {
      const {client} = makeCdpClient();
      const {response} = makeResponse();
      const target = makeLocator(options);
      const run = clickAt.handler(
        {page: makePage(client, target), params: {selector: '#btn'}} as never,
        response as never,
        {} as never,
      );
      if (rejects) {
        await assert.rejects(run);
      } else {
        await run;
      }
      assert.equal(target.getDisposed(), 1, JSON.stringify(options));
    }
  });
});

describe('click_at (same-origin iframe targets)', () => {
  function run(scene: ReturnType<typeof frameScene>) {
    const {calls, client} = makeCdpClient();
    const {response, getContent} = makeResponse();
    const rawPage = {context: () => ({newCDPSession: async () => client})};
    const frame = {page: () => rawPage, locator: () => scene.locator};
    const promise = clickAt.handler(
      {
        page: {rawPage, getSelectedFrameOrNull: () => frame},
        params: {
          selector: 'iframe#fr >> internal:control=enter-frame >> #fbtn',
        },
      } as never,
      response as never,
      {} as never,
    );
    return {promise, calls, getContent};
  }

  for (const name of ['covered', 'coveredAll', 'coveredCentre'] as const) {
    it(`rejects with ELEMENT_OBSCURED and sends no mouse event (${name})`, async () => {
      const scene = frameScene(FRAME_SCENES[name]);
      const {promise, calls, getContent} = run(scene);
      await assert.rejects(
        promise,
        (error: unknown) =>
          error instanceof ToolError &&
          error.code === 'ELEMENT_OBSCURED' &&
          error.retryable === true,
      );
      assert.deepEqual(calls, []);
      assert.equal(scene.getClicked(), false);
      assert.equal(getContent(), undefined);
    });
  }

  it('rejects a rotated iframe as unconfirmed and sends no mouse event', async () => {
    const scene = frameScene({transform: 'matrix(0, 1, -1, 0, 0, 0)'});
    const {promise, calls} = run(scene);
    await assert.rejects(
      promise,
      (error: unknown) =>
        error instanceof ToolError &&
        error.code === 'ELEMENT_OBSCURED' &&
        error.context?.reason === 'unconfirmed' &&
        /无法确认/.test(error.message),
    );
    assert.deepEqual(calls, []);
    assert.equal(scene.getClicked(), false);
  });

  for (const name of ['plain', 'scaleHalf', 'scaleUp', 'zoomHalf'] as const) {
    it(`presses and releases once at the scaled target centre (${name})`, async () => {
      const scene = frameScene(FRAME_SCENES[name]);
      const {promise, calls} = run(scene);
      await promise;
      assert.deepEqual(
        calls.map(c => [c.params?.type, c.params?.x, c.params?.y]),
        [
          ['mousePressed', scene.expectedCenter.x, scene.expectedCenter.y],
          ['mouseReleased', scene.expectedCenter.x, scene.expectedCenter.y],
        ],
      );
    });
  }
});
