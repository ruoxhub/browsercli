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
 * 5. 所有候选点都被遮挡或无法确认命中目标 — 返回 obscured，调用方不得派发输入
 * 6. 拿不到句柄或几何                 — 返回 jsClick（交给 Playwright 的可操作性检查）
 *
 * 句柄在 finally 中必定 dispose。视口尺寸在页内取 window.innerWidth/innerHeight，
 * 与 CDP Input.dispatchMouseEvent 的 CSS 像素坐标系一致；子 frame 内的元素用
 * handle.boundingBox() 把 frame 内坐标换算到顶层视口。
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
  | {kind: 'obscured'; quadCount: number}
  | {kind: 'jsClick'};

interface BoxLike {
  x: number;
  y: number;
}

/** 落点解析所需的最小 ElementHandle 形状。 */
export interface ClickPointHandle {
  evaluate(fn: (el: Element) => unknown): Promise<unknown>;
  boundingBox?(): Promise<BoxLike | null>;
  dispose(): Promise<void>;
}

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
      originX: number;
      originY: number;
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
      const origin = el.getBoundingClientRect();
      return {
        status: 'point',
        x,
        y,
        source,
        count: source === 'clientRects' ? clientRects.length : 0,
        nested: window.self !== window.top,
        originX: origin.left,
        originY: origin.top,
      };
    }
  }
  return {
    status: 'obscured',
    count: source === 'clientRects' ? clientRects.length : 0,
  };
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
      return {kind: 'obscured', quadCount: geom.count};
    }
    let {x, y} = geom;
    if (geom.nested && typeof handle.boundingBox === 'function') {
      // boundingBox 以顶层视口为坐标系，差值即 frame 内坐标到顶层的偏移
      const box = await handle.boundingBox();
      if (!box) return {kind: 'jsClick'};
      x += box.x - geom.originX;
      y += box.y - geom.originY;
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
