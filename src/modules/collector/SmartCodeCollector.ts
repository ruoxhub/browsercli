/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
import type {Page} from '../../third_party/index.js';
import type {CodeFile} from '../../types/index.js';

export interface SmartCollectOptions {
  mode: 'summary' | 'priority' | 'incremental' | 'full';
  maxTotalSize?: number;
  maxFileSize?: number;
  priorities?: string[];
  includePatterns?: string[];
  excludePatterns?: string[];
}

export interface CodeSummary {
  url: string;
  size: number;
  type: string;
  hasEncryption: boolean;
  hasAPI: boolean;
  hasObfuscation: boolean;
  functions: string[];
  imports: string[];
  preview: string;
}

export class SmartCodeCollector {
  private readonly DEFAULT_MAX_TOTAL_SIZE = 512 * 1024;
  private readonly DEFAULT_MAX_FILE_SIZE = 100 * 1024;

  async smartCollect(
    _page: Page,
    files: CodeFile[],
    options: SmartCollectOptions,
  ): Promise<CodeFile[] | CodeSummary[]> {
    switch (options.mode) {
      case 'summary':
        return this.collectSummaries(files);
      case 'priority':
        return this.collectByPriority(files, options);
      case 'incremental':
        return this.collectIncremental(files, options);
      default:
        return this.collectWithLimit(files, options);
    }
  }

  private async collectSummaries(files: CodeFile[]): Promise<CodeSummary[]> {
    return files.map(f => ({
      url: f.url,
      size: f.size,
      type: f.type,
      hasEncryption: this.detectEncryption(f.content),
      hasAPI: this.detectAPI(f.content),
      hasObfuscation: this.detectObfuscation(f.content),
      functions: this.extractFunctions(f.content),
      imports: this.extractImports(f.content),
      preview: f.content.split('\n').slice(0, 50).join('\n'),
    }));
  }

  private collectByPriority(
    files: CodeFile[],
    options: SmartCollectOptions,
  ): CodeFile[] {
    const priorities = options.priorities || [];
    const ranked = files
      .map(file => ({file, score: this.calculatePriority(file, priorities)}))
      .sort((a, b) => b.score - a.score);
    return this.applyLimits(
      ranked.map(x => x.file),
      options,
      x => ({priorityScore: this.calculatePriority(x, priorities)}),
    );
  }

  private collectIncremental(
    files: CodeFile[],
    options: SmartCollectOptions,
  ): CodeFile[] {
    const inc = options.includePatterns || [],
      exc = options.excludePatterns || [];
    const filtered = files.filter(
      f =>
        !exc.some(p => new RegExp(p).test(f.url)) &&
        (inc.length === 0 || inc.some(p => new RegExp(p).test(f.url))),
    );
    return this.collectWithLimit(filtered, options);
  }

  private collectWithLimit(
    files: CodeFile[],
    options: SmartCollectOptions,
  ): CodeFile[] {
    return this.applyLimits(files, options);
  }

  private applyLimits(
    files: CodeFile[],
    options: SmartCollectOptions,
    extraMeta?: (file: CodeFile) => Record<string, unknown>,
  ): CodeFile[] {
    const maxTotal = options.maxTotalSize || this.DEFAULT_MAX_TOTAL_SIZE,
      maxFile = options.maxFileSize || this.DEFAULT_MAX_FILE_SIZE;
    const result: CodeFile[] = [];
    let currentSize = 0;
    for (const file of files) {
      const truncated = file.size > maxFile,
        content = truncated ? file.content.substring(0, maxFile) : file.content;
      if (currentSize + content.length > maxTotal) break;
      result.push({
        ...file,
        content,
        size: content.length,
        metadata: {
          ...file.metadata,
          truncated,
          originalSize: file.size,
          ...extraMeta?.(file),
        },
      });
      currentSize += content.length;
    }
    return result;
  }

  private calculatePriority(file: CodeFile, priorities: string[]): number {
    let score = file.type === 'inline' ? 10 : file.type === 'external' ? 5 : 0;
    priorities.forEach((p, i) => {
      if (p && new RegExp(p).test(file.url))
        score += (priorities.length - i) * 20;
    });
    if (this.detectEncryption(file.content)) score += 50;
    if (this.detectAPI(file.content)) score += 30;
    if (this.detectObfuscation(file.content)) score += 20;
    if (file.size < 10_240) score += 10;
    else if (file.size > 512_000) score -= 20;
    return score;
  }

  private detectEncryption(c: string): boolean {
    return /crypto|encrypt|decrypt|cipher|aes|rsa|md5|sha|CryptoJS|forge|sjcl|btoa|atob/i.test(
      c,
    );
  }
  private detectAPI(c: string): boolean {
    return (
      /fetch\s*\(|XMLHttpRequest|\.get\(|\.post\(/.test(c) ||
      /axios|request|ajax/i.test(c)
    );
  }
  private detectObfuscation(c: string): boolean {
    return (
      c.length / c.split('\n').length > 200 ||
      /\\x[0-9a-f]{2}|\\u[0-9a-f]{4}|eval\s*\(/i.test(c)
    );
  }

  private extractMatches(
    content: string,
    patterns: RegExp[],
    max?: number,
  ): string[] {
    const out: string[] = [];
    for (const p of patterns) {
      p.lastIndex = 0;
      let m;
      while ((m = p.exec(content)) !== null)
        if (m[1] && !out.includes(m[1])) out.push(m[1]);
    }
    return max ? out.slice(0, max) : out;
  }

  private extractFunctions(c: string): string[] {
    return this.extractMatches(
      c,
      [
        /function\s+([a-zA-Z_$][a-zA-Z0-9_$]*)/g,
        /const\s+([a-zA-Z_$][a-zA-Z0-9_$]*)\s*=\s*function/g,
        /([a-zA-Z_$][a-zA-Z0-9_$]*)\s*:\s*function/g,
      ],
      20,
    );
  }

  private extractImports(c: string): string[] {
    return this.extractMatches(c, [
      /import\s+.*?from\s+['"]([^'"]+)['"]/g,
      /require\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    ]);
  }
}
