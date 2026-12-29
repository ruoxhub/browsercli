/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {setImmediate as waitForImmediate} from 'node:timers/promises';

import type {CDPSession} from '../../third_party/index.js';
import {logger} from '../../utils/logger.js';
import {matchesWildcardPattern} from '../../utils/matchesWildcardPattern.js';

export interface ScriptInfo {
  scriptId: string;
  executionContextId?: number;
  url: string;
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
  sourceLength?: number;
  sourcePath?: string;
  hash?: string;
  sourceMapURL?: string;
}

interface ScriptParsedEvent {
  scriptId: string;
  executionContextId?: number;
  url: string;
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
  length?: number;
  hash?: string;
  sourceMapURL?: string;
}

interface SearchMatch {
  scriptId: string;
  url: string;
  line: number;
  column: number;
  matchText: string;
  context: string;
  lineNumber: number;
  lineContent: string;
}

const STALE_CACHE_MS = 24 * 60 * 60 * 1000;

export class ScriptManager {
  private scripts = new Map<string, ScriptInfo>();
  private scriptsByUrl = new Map<string, ScriptInfo[]>();
  private scriptParsedListener: ((params: ScriptParsedEvent) => void) | null =
    null;
  private cacheDir: string | null = null;

  constructor(private getCDPSession: () => CDPSession) {
    this.purgeCache();
  }

  private purgeCache(): void {
    const dir = path.join(os.tmpdir(), 'browsercli-scripts');
    if (!fs.existsSync(dir)) return;
    const cutoff = Date.now() - STALE_CACHE_MS;
    try {
      for (const entry of fs.readdirSync(dir)) {
        if (!entry.endsWith('.js')) continue;
        const fp = path.join(dir, entry);
        try {
          if (fs.statSync(fp).mtimeMs <= cutoff) fs.unlinkSync(fp);
        } catch {
          /* ignore */
        }
      }
    } catch {
      /* ignore */
    }
  }

  attachListeners(session: CDPSession): void {
    this.scriptParsedListener = params => {
      const info: ScriptInfo = {
        scriptId: params.scriptId,
        executionContextId: params.executionContextId,
        url: params.url,
        startLine: params.startLine,
        startColumn: params.startColumn,
        endLine: params.endLine,
        endColumn: params.endColumn,
        sourceLength: params.length,
        hash: params.hash,
        sourceMapURL: params.sourceMapURL,
      };
      this.scripts.set(params.scriptId, info);
      if (params.url) {
        const list = this.scriptsByUrl.get(params.url) ?? [];
        list.push(info);
        this.scriptsByUrl.set(params.url, list);
      }
    };
    session.on('Debugger.scriptParsed', this.scriptParsedListener);
  }

  detachListeners(session: CDPSession): void {
    if (this.scriptParsedListener) {
      session.off('Debugger.scriptParsed', this.scriptParsedListener);
      this.scriptParsedListener = null;
    }
  }

  getAllScriptsSync(): ScriptInfo[] {
    return Array.from(this.scripts.values());
  }
  getScriptById(scriptId: string): ScriptInfo | undefined {
    return this.scripts.get(scriptId);
  }
  getScriptsByUrl(url: string): ScriptInfo[] {
    return this.scriptsByUrl.get(url) ?? [];
  }

  getScriptContent(scriptId: string): string | null {
    const sp = this.scripts.get(scriptId)?.sourcePath;
    if (!sp) return null;
    try {
      return fs.readFileSync(sp, 'utf-8');
    } catch {
      return null;
    }
  }

  async getScriptSource(
    scriptId?: string,
    url?: string,
  ): Promise<ScriptInfo | null> {
    if (!scriptId && !url)
      throw new Error('Either scriptId or url parameter must be provided');
    const session = this.getCDPSession();
    const target = scriptId
      ? this.scripts.get(scriptId)
      : Array.from(this.scriptsByUrl.entries()).find(([u]) =>
          matchesWildcardPattern(u, url!),
        )?.[1][0];
    if (!target) return null;
    if (!target.sourcePath || !fs.existsSync(target.sourcePath)) {
      target.sourcePath = undefined;
      if (!(await this.loadScriptSourceInternal(target, session))) {
        (target as unknown as {loadError?: Error}).loadError = new Error(
          `Failed to get script source for ${target.scriptId}`,
        );
        return null;
      }
    }
    return target;
  }

  private async loadScriptSourceInternal(
    script: ScriptInfo,
    session: CDPSession,
  ): Promise<boolean> {
    if (script.sourcePath && fs.existsSync(script.sourcePath)) return true;
    script.sourcePath = undefined;
    try {
      const {scriptSource} = await session.send('Debugger.getScriptSource', {
        scriptId: script.scriptId,
      });
      if (script.url) {
        this.cacheDir ??= path.join(os.tmpdir(), 'browsercli-scripts');
        if (!fs.existsSync(this.cacheDir))
          fs.mkdirSync(this.cacheDir, {recursive: true});
        const fp = path.join(
          this.cacheDir,
          `${crypto.createHash('md5').update(script.url).digest('hex')}.js`,
        );
        fs.writeFileSync(fp, scriptSource, 'utf-8');
        script.sourcePath = fp;
      }
      script.sourceLength = scriptSource.length;
      return true;
    } catch (e) {
      logger.warn(`Failed to get source for script ${script.scriptId}:`, e);
      return false;
    }
  }

  async findScriptsByUrl(urlPattern: string): Promise<ScriptInfo[]> {
    this.getCDPSession();
    const out: ScriptInfo[] = [];
    for (const [url, scripts] of this.scriptsByUrl.entries())
      if (matchesWildcardPattern(url, urlPattern)) out.push(...scripts);
    return out;
  }

  async getScriptSourcePath(
    scriptId: string,
    filePath?: string,
  ): Promise<string | null> {
    const script = await this.getScriptSource(scriptId);
    if (!script?.sourcePath) return null;
    if (!filePath) return script.sourcePath;
    const content = this.getScriptContent(scriptId);
    if (content === null) return null;
    const resolved = path.resolve(filePath);
    try {
      fs.mkdirSync(path.dirname(resolved), {recursive: true});
      fs.writeFileSync(resolved, content, 'utf-8');
      return resolved;
    } catch (e) {
      logger.warn(`Failed to write script ${scriptId} to ${resolved}:`, e);
      return null;
    }
  }

  clear(): void {
    this.scripts.clear();
    this.scriptsByUrl.clear();
  }

  async searchInScripts(
    keyword: string,
    options: {
      isRegex?: boolean;
      caseSensitive?: boolean;
      contextLines?: number;
      maxMatches?: number;
    } = {},
  ) {
    const session = this.getCDPSession();
    const {
      isRegex = false,
      caseSensitive = false,
      contextLines = 3,
      maxMatches = 100,
    } = options;
    let searchRegex: RegExp;
    try {
      const pat = isRegex
        ? keyword
        : keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      searchRegex = new RegExp(pat, caseSensitive ? 'g' : 'gi');
    } catch {
      return {keyword, totalMatches: 0, matches: [] as SearchMatch[]};
    }

    const allScripts = this.getAllScriptsSync().slice(0, 1000);
    const cached = allScripts.filter(s => s.sourcePath),
      uncached = allScripts.filter(s => !s.sourcePath);
    const matches: SearchMatch[] = [];

    for (const [i, s] of cached.entries()) {
      if (matches.length >= maxMatches) break;
      await this.collectMatchesInScript(
        s,
        searchRegex,
        contextLines,
        maxMatches,
        matches,
      );
      if ((i + 1) % 10 === 0) await waitForImmediate();
    }
    if (matches.length < maxMatches && uncached.length > 0) {
      const cdpHits = await this.preFilterViaCDP(
        session,
        uncached,
        keyword,
        isRegex,
        caseSensitive,
      );
      for (const [i, s] of cdpHits.entries()) {
        if (matches.length >= maxMatches) break;
        if (await this.loadScriptSourceInternal(s, session))
          await this.collectMatchesInScript(
            s,
            searchRegex,
            contextLines,
            maxMatches,
            matches,
          );
        if ((i + 1) % 10 === 0) await waitForImmediate();
      }
    }
    return {keyword, totalMatches: matches.length, matches};
  }

  private async preFilterViaCDP(
    session: CDPSession,
    scripts: ScriptInfo[],
    query: string,
    isRegex: boolean,
    caseSensitive: boolean,
  ): Promise<ScriptInfo[]> {
    const hits: ScriptInfo[] = [];
    for (let i = 0; i < scripts.length; i += 8) {
      const settled = await Promise.allSettled(
        scripts.slice(i, i + 8).map(async s => {
          try {
            const r = await session.send('Debugger.searchInContent', {
              scriptId: s.scriptId,
              query,
              caseSensitive,
              isRegex,
            });
            return Array.isArray(r?.result) && r.result.length > 0 ? s : null;
          } catch {
            return null;
          }
        }),
      );
      for (const r of settled)
        if (r.status === 'fulfilled' && r.value) hits.push(r.value);
      await waitForImmediate();
    }
    return hits;
  }

  private async collectMatchesInScript(
    script: ScriptInfo,
    searchRegex: RegExp,
    contextLines: number,
    maxMatches: number,
    matches: SearchMatch[],
  ): Promise<void> {
    const source = this.getScriptContent(script.scriptId);
    if (!source) return;
    const lines = source.split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (matches.length >= maxMatches) return;
      const line = lines[i];
      if (!line) continue;
      for (const m of line.matchAll(searchRegex)) {
        if (matches.length >= maxMatches) return;
        let ctx = lines
          .slice(
            Math.max(0, i - contextLines),
            Math.min(lines.length, i + contextLines + 1),
          )
          .join('\n');
        if (ctx.length > 2000) {
          const idx = m.index || 0,
            s = Math.max(0, idx - 100),
            e = Math.min(line.length, idx + 100);
          ctx = `${s > 0 ? '...' : ''}${line.substring(s, e)}${e < line.length ? '...' : ''}`;
        }
        matches.push({
          scriptId: script.scriptId,
          url: script.url || 'inline',
          line: i,
          column: m.index || 0,
          matchText: m[0],
          context: ctx,
          lineNumber: i,
          lineContent: line,
        });
      }
      if ((i + 1) % 250 === 0) await waitForImmediate();
    }
  }
}
