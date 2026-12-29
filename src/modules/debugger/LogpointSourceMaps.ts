/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */
import {open} from 'node:fs/promises';
import {isAbsolute} from 'node:path';

import type {Page} from '../../third_party/index.js';
import {
  lookupGeneratedPositions,
  MAX_GENERATED_POSITIONS,
  type OriginalPosition,
  parseSourceMap,
  resolveSourcePath,
  type SourceMapV3,
} from '../webStatic/sourceMap.js';

import type {LogpointOptions} from './LogpointManager.js';
import type {ScriptInfo} from './ScriptManager.js';

// ponytail: keep only matches from a bounded batch. For larger bundles use
// a streaming JSON reader before increasing the per-file budget.
const MAP_BYTES = 20 * 1024 * 1024;
const BATCH_BYTES = 100 * 1024 * 1024;

export interface LogpointTarget {
  url: string;
  scriptId?: string;
  lineNumber: number;
  columnNumber: number;
}

export interface Resolution {
  options: LogpointOptions;
  targets: LogpointTarget[];
  error?: string;
  sourceMapped?: boolean;
}

function checkSize(size: number, limit: number): void {
  if (size > limit)
    throw new Error('Source map exceeds 20 MiB per file or 100 MiB per batch');
}

async function readMap(
  page: Page,
  script: ScriptInfo,
  file: string | undefined,
  limit: number,
  timeout: number,
): Promise<string> {
  if (file !== undefined) {
    if (!isAbsolute(file))
      throw new Error('Local source map requires an absolute file path');
    const handle = await open(file, 'r');
    try {
      const stat = await handle.stat();
      if (!stat.isFile())
        throw new Error('Local source map must be a regular file');
      checkSize(stat.size, limit);
      const buffer = Buffer.alloc(stat.size);
      const {bytesRead} = await handle.read(buffer, 0, buffer.length, 0);
      if (bytesRead !== buffer.length)
        throw new Error('Source map changed while reading');
      return buffer.toString('utf8');
    } finally {
      await handle.close();
    }
  }
  const ref = script.sourceMapURL;
  if (ref.startsWith('data:')) {
    const comma = ref.indexOf(',');
    if (comma === -1) throw new Error('Invalid inline source map');
    const payload = ref.slice(comma + 1);
    checkSize(payload.length, limit * 3);
    return ref.slice(0, comma).endsWith(';base64')
      ? Buffer.from(payload, 'base64').toString('utf8')
      : decodeURIComponent(payload);
  }
  const url = new URL(ref, script.url);
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.origin !== new URL(script.url).origin ||
    url.origin !== new URL(page.url()).origin ||
    url.username ||
    url.password
  ) {
    throw new Error('Only same-origin HTTP(S) source maps are supported');
  }
  // Keep the request in the inspected browser. A script's sourceURL is page-controlled.
  return await page.evaluate(
    async ({href, limit, timeout}) => {
      const response = await fetch(href, {
        mode: 'same-origin',
        redirect: 'error',
        cache: 'no-store',
        credentials: 'omit',
        signal: AbortSignal.timeout(timeout),
      });
      if (!response.ok || !response.body)
        throw new Error('Source map HTTP ' + response.status);
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let size = 0;
      let text = '';
      while (true) {
        const {value, done} = await reader.read();
        if (done) return text + decoder.decode();
        size += value.byteLength;
        if (size > limit) {
          await reader.cancel();
          throw new Error('Source map exceeds byte limit');
        }
        text += decoder.decode(value, {stream: true});
      }
    },
    {href: url.href, limit, timeout},
  );
}

function matches(path: string, request: string): boolean {
  return (
    path === request ||
    path.endsWith(request.startsWith('/') ? request : '/' + request)
  );
}

function choose(paths: string[], request: string): string | undefined {
  if (paths.includes(request)) return request;
  const candidates = [...new Set(paths.filter(path => matches(path, request)))];
  if (candidates.length > 1)
    throw new Error('Ambiguous path: ' + candidates.join(', '));
  return candidates[0];
}

type Candidates = Map<Resolution, Map<string, LogpointTarget[]>>;

function collectTargets(
  map: SourceMapV3,
  script: ScriptInfo,
  candidates: Candidates,
  limit: number,
): number {
  const queries: Array<OriginalPosition & {plan: Resolution; path: string}> =
    [];
  map.sources.forEach((source, sourceIndex) => {
    if (typeof source !== 'string') return;
    const path = resolveSourcePath(map, source).replace(/^\.\//, '');
    for (const plan of candidates.keys()) {
      if (!matches(path, plan.options.url)) continue;
      if (queries.length >= limit)
        throw new Error('Too many source map matches');
      queries.push({
        plan,
        path,
        sourceIndex,
        originalLine: plan.options.lineNumber,
        originalColumn: (plan.options.columnNumber ?? 1) - 1,
      });
    }
  });
  if (!queries.length) return 0;
  const hits = lookupGeneratedPositions(map, queries, limit);
  const count = hits.reduce(
    (sum, entries) => sum + Math.max(entries.length, 1),
    0,
  );
  if (count > limit) throw new Error('Too many source map matches');
  queries.forEach(({plan, path}, index) => {
    const paths = candidates.get(plan);
    const targets = paths.get(path) ?? [];
    paths.set(path, targets);
    for (const hit of hits[index]) {
      targets.push({
        url: script.url,
        scriptId: script.scriptId,
        lineNumber: hit.generatedLine - 1 + script.startLine,
        columnNumber:
          hit.generatedColumn +
          (hit.generatedLine === 1 ? script.startColumn : 0),
      });
    }
  });
  return count;
}

export async function resolveLogpointTargets(
  page: Page,
  scripts: ScriptInfo[],
  options: LogpointOptions[],
  sourceMaps: Record<string, string>,
): Promise<Resolution[]> {
  const urls = scripts.map(script => script.url);
  const candidates: Candidates = new Map();
  const plans = options.map(item => {
    const plan: Resolution = {options: item, targets: []};
    try {
      const url = choose(urls, item.url);
      if (url === item.url) {
        plan.options = {...item, url};
        plan.targets.push({
          url,
          lineNumber: item.lineNumber - 1,
          columnNumber: (item.columnNumber ?? 1) - 1,
        });
      } else candidates.set(plan, new Map());
    } catch (error) {
      plan.error = error.message;
    }
    return plan;
  });
  if (!candidates.size) return plans;
  let positions = MAX_GENERATED_POSITIONS;
  let remaining = BATCH_BYTES;
  const deadline = Date.now() + 5000;
  let failure: string;
  for (const script of scripts) {
    const file = Object.hasOwn(sourceMaps, script.url)
      ? sourceMaps[script.url]
      : undefined;
    if (!file && !script.sourceMapURL) continue;
    const timeout = deadline - Date.now();
    if (timeout <= 0 || remaining <= 0 || positions <= 0) {
      for (const plan of candidates.keys())
        plan.error = 'Source map lookup exceeded batch budget';
      return plans;
    }
    try {
      const limit = Math.min(remaining, MAP_BYTES);
      const raw = await readMap(page, script, file, limit, timeout);
      const bytes = Buffer.byteLength(raw);
      remaining -= bytes;
      checkSize(bytes, limit);
      const parsed = parseSourceMap(raw);
      if (!parsed.valid) throw new Error(parsed.error);
      positions -= collectTargets(parsed.map, script, candidates, positions);
    } catch (error) {
      failure ??= script.url + ': ' + error.message;
    }
  }
  for (const [plan, paths] of candidates) {
    const item = plan.options;
    try {
      const path = choose([...paths.keys()], item.url);
      const generated = choose(urls, item.url);
      if (generated && path)
        throw new Error('Ambiguous path: ' + generated + ', ' + path);
      if (path) {
        plan.sourceMapped = true;
        plan.options = {...item, url: path};
        plan.targets = paths.get(path);
        if (!plan.targets.length)
          plan.error =
            'No mapped position on this source line at or after the requested column';
      } else if (generated || URL.canParse(item.url)) {
        if (generated) plan.options = {...item, url: generated};
        plan.targets.push({
          url: plan.options.url,
          lineNumber: item.lineNumber - 1,
          columnNumber: (item.columnNumber ?? 1) - 1,
        });
      } else {
        plan.error =
          failure ??
          'No loaded script or declared source map matches this path';
      }
    } catch (error) {
      plan.error = error.message;
    }
  }
  return plans;
}
