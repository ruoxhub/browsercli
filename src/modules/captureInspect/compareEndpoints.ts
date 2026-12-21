/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import type {ApiSurfaceGroup} from './apiSurface.js';

export interface MatchedEndpoint {
  staticEndpoint: string;
  method: string;
  origin: string;
  template: string;
  count: number;
}

export interface ObservedEndpointGroup {
  method: string;
  origin: string;
  template: string;
  count: number;
}

export interface EndpointComparison {
  matched: MatchedEndpoint[];
  staticOnly: string[];
  observedOnly: ObservedEndpointGroup[];
  summary: {
    staticCount: number;
    observedGroupCount: number;
    matchedCount: number;
    staticOnlyCount: number;
    observedOnlyCount: number;
  };
}

interface NormalizedStatic {
  raw: string;
  origin?: string;
  pathname: string;
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function templateToRegex(template: string): RegExp {
  const pattern = template
    .split('/')
    .map(segment =>
      segment
        .split(/(\{[a-z]+\})/g)
        .map(token =>
          /^\{[a-z]+\}$/.test(token) ? '[^/]+' : escapeRegex(token),
        )
        .join(''),
    )
    .join('/');
  return new RegExp(`^${pattern}$`);
}

function normalizeStaticEndpoint(raw: string): NormalizedStatic | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      return {raw, origin: parsed.origin, pathname: parsed.pathname || '/'};
    } catch {
      return null;
    }
  }
  const pathOnly = trimmed.split(/[?#]/)[0];
  if (!pathOnly.startsWith('/')) return null;
  return {raw, pathname: pathOnly};
}

/**
 * 将静态 JS 中抽取的端点候选与采集（HAR/.saz）派生的 API surface 分组对拍。
 * 绝对 URL 需 origin + path 同时匹配；仅路径则按模板正则匹配任意 origin。
 */
export function compareStaticAndObserved(
  staticEndpoints: string[],
  groups: ApiSurfaceGroup[],
): EndpointComparison {
  const normalized: NormalizedStatic[] = [];
  const seen = new Set<string>();
  for (const raw of staticEndpoints) {
    const item = normalizeStaticEndpoint(raw);
    if (!item) continue;
    const dedupeKey = `${item.origin ?? ''}\u0000${item.pathname}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    normalized.push(item);
  }
  const matchers = groups.map(group => ({
    group,
    regex: templateToRegex(group.template),
  }));
  const matched: MatchedEndpoint[] = [];
  const staticOnly: string[] = [];
  const matchedGroups = new Set<ApiSurfaceGroup>();

  for (const item of normalized) {
    let matchedAny = false;
    for (const matcher of matchers) {
      if (item.origin && matcher.group.origin !== item.origin) continue;
      if (!matcher.regex.test(item.pathname)) continue;
      matchedAny = true;
      matchedGroups.add(matcher.group);
      matched.push({
        staticEndpoint: item.raw,
        method: matcher.group.method,
        origin: matcher.group.origin,
        template: matcher.group.template,
        count: matcher.group.count,
      });
    }
    if (!matchedAny) staticOnly.push(item.raw);
  }

  const observedOnly: ObservedEndpointGroup[] = groups
    .filter(group => !matchedGroups.has(group))
    .map(group => ({
      method: group.method,
      origin: group.origin,
      template: group.template,
      count: group.count,
    }));

  return {
    matched,
    staticOnly,
    observedOnly,
    summary: {
      staticCount: normalized.length,
      observedGroupCount: groups.length,
      matchedCount: matched.length,
      staticOnlyCount: staticOnly.length,
      observedOnlyCount: observedOnly.length,
    },
  };
}
