/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */
/**
 * 点击落点解析：面向任意 Locator（uid 与 selector 共用），在元素所在文档内取几何。
 *
 * 1. locator.scrollIntoViewIfNeeded() — 确保滚入视口，防止被截断误触
 * 2. locator.elementHandle()          — 原生支持所有定位器（CSS/role/text/xpath）
 * 3. getClientRects()                 — 按视口内可见面积降序，取首个命中点未被遮挡的 rect
 * 4. getBoundingClientRect()          — client rects 为空时降级整体包围盒，零面积视为无效落点
 * 5. 子 frame 内的元素                 — 从目标所在 frame 逐层向上：用承载 iframe 的内容盒
 *                                        （视觉包围盒 / 布局尺寸，已计入 transform scale 与 zoom）
 *                                        把本层落点换算到上一层文档坐标，并在该文档确认换算点
 *                                        命中这个 iframe；到顶层即为派发坐标
 * 6. 所有候选点都被遮挡，或任一层无法确认命中 — 返回 obscured，调用方不得派发输入
 * 7. 拿不到句柄或几何                 — 返回 jsClick（交给 Playwright 的可操作性检查）
 *
 * 句柄（含逐层取到的 frameElement 句柄）在 finally 中必定 dispose。视口尺寸在页内取
 * window.innerWidth/innerHeight，与 CDP Input.dispatchMouseEvent 的 CSS 像素坐标系一致。
 */

import {logger} from '../../utils/logger.js';

export type ClickSource = 'clientRects' | 'boundingRect';

export type ClickResolution =
  | {
      kind: 'point';
      x: number;
      y: number;
      source: ClickSource;
      quadCount: number;
    }
  | {
      kind: 'obscured';
      quadCount: number;
      /** obscured：命中了别的元素；unconfirmed：无法换算或确认落点。 */
      reason: 'obscured' | 'unconfirmed';
    }
  | {kind: 'jsClick'};

/** 逐层确认所需的最小 Frame 形状（Playwright Frame 天然满足）。 */
export interface ClickPointFrame {
  parentFrame(): ClickPointFrame | null;
  frameElement(): Promise<ClickPointHandle>;
}

/** 落点解析所需的最小 ElementHandle 形状。 */
export interface ClickPointHandle {
  evaluate<A>(fn: (el: Element, arg: A) => unknown, arg?: A): Promise<unknown>;
  ownerFrame?(): Promise<ClickPointFrame | null>;
  dispose(): Promise<void>;
}

/** 嵌套 frame 的层数上限，超过即按无法确认处理。 */
const MAX_FRAME_DEPTH = 16;

/** 落点解析所需的最小 Locator 形状（Playwright Locator 天然满足）。 */
export interface ClickPointLocator {
  scrollIntoViewIfNeeded?(options?: {timeout?: number}): Promise<unknown>;
  elementHandle(options?: {timeout?: number}): Promise<unknown>;
}

type PageGeometry =
  | {
      status: 'point';
      x: number;
      y: number;
      source: ClickSource;
      count: number;
      /** 元素在子 frame 中；x/y 为 frame 内坐标。 */
      nested: boolean;
      viewportWidth: number;
      viewportHeight: number;
    }
  | {status: 'obscured'; count: number}
  | null;

/**
 * 页内几何探针：会被序列化后在元素所在 frame 中执行，因此不得引用外部作用域。
 * 遮挡判定与最终落点使用同一坐标（clamp 之后的点），避免「判定点」与「派发点」不一致。
 */
function probeClickGeometry(el: Element): PageGeometry {
  const vpW = window.innerWidth;
  const vpH = window.innerHeight;
  const clampVal = (val: number, max: number) => {
    if (max <= 0) return Math.max(0, val);
    return Math.max(0, Math.min(max - 1, val));
  };
  const visibleArea = (r: DOMRect) => {
    const w =
      (vpW > 0 ? Math.min(vpW, r.right) : r.right) - Math.max(0, r.left);
    const h =
      (vpH > 0 ? Math.min(vpH, r.bottom) : r.bottom) - Math.max(0, r.top);
    return w > 0 && h > 0 ? w * h : 0;
  };

  const clientRects = Array.from(el.getClientRects()).filter(
    r => r.width > 0 && r.height > 0,
  );
  let source: ClickSource = 'clientRects';
  let rects = clientRects;
  if (rects.length === 0) {
    const box = el.getBoundingClientRect();
    if (!(box.width > 0 && box.height > 0)) return null;
    source = 'boundingRect';
    rects = [box];
  }

  // Shadow DOM 内的元素要在其所属 root 上命中测试，否则 document 只会返回宿主。
  const rootNode = (
    typeof el.getRootNode === 'function' ? el.getRootNode() : null
  ) as Partial<DocumentOrShadowRoot> | null;
  const hitRoot =
    rootNode && typeof rootNode.elementFromPoint === 'function'
      ? (rootNode as DocumentOrShadowRoot)
      : document;

  const scored = rects.map(r => ({rect: r, area: visibleArea(r)}));
  scored.sort((a, b) => b.area - a.area);
  for (const {rect} of scored) {
    const x = clampVal(rect.left + rect.width / 2, vpW);
    const y = clampVal(rect.top + rect.height / 2, vpH);
    const topEl = hitRoot.elementFromPoint(x, y);
    // 命中 null（点不在可命中区域）同样视为无法确认目标
    const hitsTarget =
      topEl !== null &&
      (el === topEl || Boolean(el.contains && el.contains(topEl as Node)));
    if (hitsTarget) {
      return {
        status: 'point',
        x,
        y,
        source,
        count: source === 'clientRects' ? clientRects.length : 0,
        nested: window.self !== window.top,
        viewportWidth: vpW,
        viewportHeight: vpH,
      };
    }
  }
  return {
    status: 'obscured',
    count: source === 'clientRects' ? clientRects.length : 0,
  };
}

type FrameHop =
  | {
      status: 'hit';
      x: number;
      y: number;
      viewportWidth: number;
      viewportHeight: number;
    }
  | {status: 'obscured' | 'unconfirmed'};

/**
 * 逐层命中探针：在承载下一层 frame 的 iframe 元素所在文档中执行，不得引用外部作用域。
 * 把子文档视口坐标按 iframe 内容盒换算为本文档坐标：视觉包围盒 / 布局尺寸即本层的
 * transform scale 与 zoom 合计比例，内容盒起点再扣除边框与内边距。
 * 旋转或斜切无法用「缩放 + 平移」换算，按无法确认处理；换算点没有命中该 iframe 时，
 * 落在 iframe 范围内按遮挡处理，否则按无法确认处理。
 */
function probeFrameHop(
  frameEl: Element,
  child: {x: number; y: number; viewportWidth: number; viewportHeight: number},
): FrameHop {
  let node: Element | null = frameEl;
  while (node) {
    const style = getComputedStyle(node);
    const transform = style.transform;
    if (transform && transform !== 'none') {
      const m = /^matrix\(([^)]*)\)$/.exec(transform);
      if (!m) return {status: 'unconfirmed'};
      const parts = m[1].split(',').map(Number);
      if (parts[1] !== 0 || parts[2] !== 0) return {status: 'unconfirmed'};
    }
    if (style.rotate && style.rotate !== 'none') return {status: 'unconfirmed'};
    const rootHost =
      typeof node.getRootNode === 'function'
        ? ((node.getRootNode() as Partial<ShadowRoot>).host ?? null)
        : null;
    node = node.parentElement ?? rootHost;
  }

  const frame = frameEl as HTMLElement;
  const rect = frame.getBoundingClientRect();
  const style = getComputedStyle(frame);
  const padLeft = parseFloat(style.paddingLeft) || 0;
  const padRight = parseFloat(style.paddingRight) || 0;
  const padTop = parseFloat(style.paddingTop) || 0;
  const padBottom = parseFloat(style.paddingBottom) || 0;
  const layoutWidth = frame.offsetWidth;
  const layoutHeight = frame.offsetHeight;
  const contentWidth = frame.clientWidth - padLeft - padRight;
  const contentHeight = frame.clientHeight - padTop - padBottom;
  if (
    !(layoutWidth > 0 && layoutHeight > 0) ||
    !(contentWidth > 0 && contentHeight > 0) ||
    !(child.viewportWidth > 0 && child.viewportHeight > 0)
  ) {
    return {status: 'unconfirmed'};
  }
  const kx = rect.width / layoutWidth;
  const ky = rect.height / layoutHeight;
  const sx = (contentWidth * kx) / child.viewportWidth;
  const sy = (contentHeight * ky) / child.viewportHeight;
  const x = rect.left + (frame.clientLeft + padLeft) * kx + child.x * sx;
  const y = rect.top + (frame.clientTop + padTop) * ky + child.y * sy;
  if (![x, y, sx, sy].every(Number.isFinite)) return {status: 'unconfirmed'};

  const rootNode = (
    typeof frameEl.getRootNode === 'function' ? frameEl.getRootNode() : null
  ) as Partial<DocumentOrShadowRoot> | null;
  const hitRoot =
    rootNode && typeof rootNode.elementFromPoint === 'function'
      ? (rootNode as DocumentOrShadowRoot)
      : document;
  if (hitRoot.elementFromPoint(x, y) !== frameEl) {
    const inFrame =
      x >= rect.left &&
      x < rect.left + rect.width &&
      y >= rect.top &&
      y < rect.top + rect.height;
    return {status: inFrame ? 'obscured' : 'unconfirmed'};
  }
  return {
    status: 'hit',
    x,
    y,
    viewportWidth: window.innerWidth,
    viewportHeight: window.innerHeight,
  };
}

/**
 * 把 frame 内落点逐层换算到顶层视口，并在每个祖先文档确认换算点命中承载 iframe。
 * 任何一层无法确认都返回失败原因，调用方据此拒绝派发。
 */
async function mapNestedPoint(
  handle: ClickPointHandle,
  geom: Extract<PageGeometry, {status: 'point'}>,
): Promise<{x: number; y: number} | 'obscured' | 'unconfirmed'> {
  let point = {
    x: geom.x,
    y: geom.y,
    viewportWidth: geom.viewportWidth,
    viewportHeight: geom.viewportHeight,
  };
  let frame = (await handle.ownerFrame?.()) ?? null;
  if (!frame?.parentFrame()) return 'unconfirmed';
  for (let depth = 0; frame?.parentFrame(); depth++) {
    if (depth >= MAX_FRAME_DEPTH) return 'unconfirmed';
    const frameEl = await frame.frameElement();
    try {
      const hop = (await frameEl.evaluate(probeFrameHop, point)) as FrameHop;
      if (hop.status !== 'hit') return hop.status;
      point = hop;
    } finally {
      await frameEl.dispose().catch(() => undefined);
    }
    frame = frame.parentFrame();
  }
  return {x: point.x, y: point.y};
}

export async function resolveClickPoint(
  locator: ClickPointLocator,
  options: {timeoutMs?: number; label?: string} = {},
): Promise<ClickResolution> {
  const timeout = options.timeoutMs ?? 3000;
  const label = options.label ?? 'locator';

  // 1. 强制滚动入视口，防止被视口 clamp 截断点偏
  try {
    await locator.scrollIntoViewIfNeeded?.({timeout});
  } catch (error) {
    // 滚动超时或失败不直接打断，继续尝试获取 handle
    logger.debug(
      `resolveClickPoint: scrollIntoViewIfNeeded failed for ${label}`,
      error,
    );
  }

  let handle: ClickPointHandle | null = null;
  try {
    handle = (await locator.elementHandle({
      timeout,
    })) as ClickPointHandle | null;
  } catch (error) {
    logger.debug(`resolveClickPoint: elementHandle failed for ${label}`, error);
    return {kind: 'jsClick'};
  }
  if (!handle) return {kind: 'jsClick'};

  try {
    const geom = (await handle.evaluate(probeClickGeometry)) as PageGeometry;
    if (!geom) return {kind: 'jsClick'};
    if (geom.status === 'obscured') {
      return {kind: 'obscured', quadCount: geom.count, reason: 'obscured'};
    }
    let {x, y} = geom;
    if (geom.nested) {
      const mapped = await mapNestedPoint(handle, geom);
      if (typeof mapped === 'string') {
        return {kind: 'obscured', quadCount: geom.count, reason: mapped};
      }
      ({x, y} = mapped);
    }
    return {
      kind: 'point',
      x,
      y,
      source: geom.source,
      quadCount: geom.count,
    };
  } catch (error) {
    logger.debug(
      `resolveClickPoint: geometry resolution failed for ${label}`,
      error,
    );
    return {kind: 'jsClick'};
  } finally {
    await handle.dispose().catch(() => undefined);
  }
}
