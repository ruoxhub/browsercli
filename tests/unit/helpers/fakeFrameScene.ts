/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * 同源 iframe 场景假件：父文档（顶层）内一个 iframe，子文档内一个按钮。
 * 父子两层各有自己的 window/document/getComputedStyle，evaluate 时切换全局，
 * 让页内探针按真实浏览器的坐标系执行：子文档用 frame 内坐标，父文档用顶层坐标。
 * iframe 缩放以 transform-origin 0 0 建模（zoom 用 visualScale 表达，transform 为 none）。
 */

export interface SceneRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface FrameSceneOptions {
  /** iframe 在顶层视口中的左上角（缩放后的视觉位置）。 */
  frameOrigin?: {left: number; top: number};
  /** iframe 布局尺寸（子文档视口，CSS 像素）。 */
  frameSize?: {width: number; height: number};
  /** 子文档坐标到顶层坐标的缩放（transform scale 或 zoom）。 */
  visualScale?: number;
  /** iframe 的计算 transform；缺省按 visualScale 生成 matrix。 */
  transform?: string;
  /** 子文档内按钮（frame 内坐标）。 */
  button?: SceneRect;
  /** 父文档内覆盖层（顶层坐标）。 */
  overlays?: SceneRect[];
  /** 不提供 ownerFrame()（无法逐层确认）。 */
  noOwnerFrame?: boolean;
}

function toDomRect(r: SceneRect) {
  return {
    left: r.left,
    top: r.top,
    right: r.left + r.width,
    bottom: r.top + r.height,
    width: r.width,
    height: r.height,
    x: r.left,
    y: r.top,
  };
}

function inside(r: SceneRect, x: number, y: number) {
  return (
    x >= r.left && x < r.left + r.width && y >= r.top && y < r.top + r.height
  );
}

type PageFn = (node: unknown, arg?: unknown) => unknown;

interface Realm {
  window: Record<string, unknown>;
  document: Record<string, unknown>;
  getComputedStyle: (node: unknown) => Record<string, string>;
}

function runIn(realm: Realm, fn: PageFn, node: unknown, arg: unknown) {
  const g = globalThis as Record<string, unknown>;
  const prev = {
    window: g.window,
    document: g.document,
    getComputedStyle: g.getComputedStyle,
  };
  g.window = realm.window;
  g.document = realm.document;
  g.getComputedStyle = realm.getComputedStyle;
  try {
    return fn(node, arg);
  } finally {
    g.window = prev.window;
    g.document = prev.document;
    g.getComputedStyle = prev.getComputedStyle;
  }
}

export function frameScene(options: FrameSceneOptions = {}) {
  const origin = options.frameOrigin ?? {left: 100, top: 100};
  const size = options.frameSize ?? {width: 400, height: 240};
  const scale = options.visualScale ?? 1;
  const button = options.button ?? {
    left: 200,
    top: 100,
    width: 100,
    height: 40,
  };
  const overlays = options.overlays ?? [];
  const frameVisual: SceneRect = {
    left: origin.left,
    top: origin.top,
    width: size.width * scale,
    height: size.height * scale,
  };
  const transform =
    options.transform ??
    (scale === 1 ? 'none' : `matrix(${scale}, 0, 0, ${scale}, 0, 0)`);

  const counters = {targetDisposed: 0, frameElementDisposed: 0};

  const parentHtml = {id: 'parent-html'};
  const childHtml = {id: 'child-html'};
  const parentBody = {id: 'parent-body', parentElement: null};
  const parentDocument: Record<string, unknown> = {
    elementFromPoint: (x: number, y: number) => {
      for (const r of overlays) if (inside(r, x, y)) return {id: 'ov'};
      if (inside(frameVisual, x, y)) return iframeEl;
      if (x < 0 || y < 0 || x >= 800 || y >= 600) return null;
      return parentHtml;
    },
  };
  const iframeEl = {
    id: 'fr',
    parentElement: parentBody,
    // 布局尺寸不受 transform/zoom 影响；视觉尺寸见 getBoundingClientRect
    offsetWidth: size.width,
    offsetHeight: size.height,
    clientWidth: size.width,
    clientHeight: size.height,
    clientLeft: 0,
    clientTop: 0,
    getBoundingClientRect: () => toDomRect(frameVisual),
    getRootNode: () => parentDocument,
  };
  const parentRealm: Realm = {
    window: {innerWidth: 800, innerHeight: 600},
    document: parentDocument,
    getComputedStyle: node => ({
      transform: node === iframeEl ? transform : 'none',
      rotate: 'none',
      paddingLeft: '0px',
      paddingRight: '0px',
      paddingTop: '0px',
      paddingBottom: '0px',
    }),
  };
  (parentRealm.window as Record<string, unknown>).self = parentRealm.window;
  (parentRealm.window as Record<string, unknown>).top = parentRealm.window;

  const childDocument: Record<string, unknown> = {
    elementFromPoint: (x: number, y: number) => {
      if (x < 0 || y < 0 || x >= size.width || y >= size.height) return null;
      return inside(button, x, y) ? btnEl : childHtml;
    },
  };
  const btnEl = {
    id: 'fbtn',
    getClientRects: () => [toDomRect(button)],
    getBoundingClientRect: () => toDomRect(button),
    contains: (n: unknown) => n === btnEl,
    getRootNode: () => childDocument,
  };
  const childRealm: Realm = {
    window: {
      innerWidth: size.width,
      innerHeight: size.height,
      self: 'child',
      top: parentRealm.window,
    },
    document: childDocument,
    getComputedStyle: () => ({transform: 'none', rotate: 'none'}),
  };

  const frameElementHandle = {
    evaluate: async (fn: PageFn, arg?: unknown) =>
      runIn(parentRealm, fn, iframeEl, arg),
    dispose: async () => {
      counters.frameElementDisposed += 1;
    },
  };
  const topFrame = {parentFrame: () => null};
  const childFrame = {
    parentFrame: () => topFrame,
    frameElement: async () => frameElementHandle,
  };
  const targetHandle = {
    evaluate: async (fn: PageFn, arg?: unknown) =>
      runIn(childRealm, fn, btnEl, arg),
    dispose: async () => {
      counters.targetDisposed += 1;
    },
    ...(options.noOwnerFrame ? {} : {ownerFrame: async () => childFrame}),
  };

  let clicked = false;
  const locator = {
    scrollIntoViewIfNeeded: async () => undefined,
    elementHandle: async () => targetHandle,
    click: async () => {
      clicked = true;
    },
  };

  return {
    locator,
    counters,
    getClicked: () => clicked,
    /** 按钮中心在顶层视口中的真实坐标。 */
    expectedCenter: {
      x: frameVisual.left + (button.left + button.width / 2) * scale,
      y: frameVisual.top + (button.top + button.height / 2) * scale,
    },
  };
}

/** 验收方复现页面对应的场景（顶层坐标）。 */
export const FRAME_SCENES = {
  plain: {},
  covered: {overlays: [{left: 280, top: 180, width: 160, height: 80}]},
  coveredAll: {overlays: [{left: 90, top: 90, width: 420, height: 260}]},
  coveredCentre: {overlays: [{left: 330, top: 190, width: 40, height: 60}]},
  scaleHalf: {visualScale: 0.5},
  scaleUp: {visualScale: 1.5},
  // zoom:0.5 把 iframe 自身位置也缩放到 (50, 50)，且计算 transform 为 none
  zoomHalf: {
    visualScale: 0.5,
    frameOrigin: {left: 50, top: 50},
    transform: 'none',
  },
} satisfies Record<string, FrameSceneOptions>;
