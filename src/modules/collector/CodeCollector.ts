/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import {promisify} from 'node:util';
import {gzip} from 'node:zlib';

import type {Browser, CDPSession, Page} from '../../third_party/index.js';
import type {
  CollectCodeOptions,
  CollectCodeResult,
  CodeFile,
  DependencyGraph,
} from '../../types/index.js';
import {logger} from '../../utils/logger.js';
import {withTimeout} from '../../utils/withTimeout.js';
import type {BrowserManager} from '../browser/index.js';
import {type BrowserManagerConfig} from '../browser/index.js';

import {CodeCache} from './CodeCache.js';
import {CollectedFileRegistry} from './CollectedFileRegistry.js';
import {
  SmartCodeCollector,
  type CodeSummary,
  type SmartCollectOptions,
} from './SmartCodeCollector.js';

const gzipAsync = promisify(gzip);

export class CodeCollector {
  private config: BrowserManagerConfig;
  private readonly injectedBrowserManager: BrowserManager;
  private browser: Browser | null = null;
  private browserListenerAttached = false;
  private readonly userAgent: string;
  private pageResolver?: () => Page | null | undefined;
  private cache = new CodeCache();
  private smartCollector = new SmartCodeCollector();
  private readonly fileRegistry: CollectedFileRegistry;
  private cdpSession: CDPSession | null = null;
  private cdpResponseHandler?: (params: any) => void;

  private get browserManager(): BrowserManager {
    return this.injectedBrowserManager;
  }

  constructor(config: BrowserManagerConfig, browserManager: BrowserManager) {
    this.config = config;
    this.injectedBrowserManager = browserManager;
    this.fileRegistry = new CollectedFileRegistry({
      maxCollectedUrls: config.maxCollectedUrls,
      maxFilesPerCollect: config.maxFilesPerCollect,
      maxResponseSize: config.maxTotalContentSize,
      maxSingleFileSize: config.maxSingleFileSize,
    });
    this.userAgent =
      config.userAgent ??
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
  }

  /** Legacy compatibility for callers that have not migrated to explicit pages. */
  setPageResolver(resolver?: () => Page | null | undefined): void {
    this.pageResolver = resolver;
  }

  async init(): Promise<void> {
    if (this.browser?.isConnected()) return;
    this.browser = await this.browserManager.launch();
    if (!this.browser) throw new Error('Browser failed to initialize');
    if (!this.browserListenerAttached) {
      this.browser.on('disconnected', () => {
        this.browser = null;
        this.cdpSession = null;
        this.cdpResponseHandler = undefined;
        this.browserListenerAttached = false;
      });
      this.browserListenerAttached = true;
    }
    await this.cache.init();
  }

  async getActivePage(): Promise<Page> {
    let page = this.pageResolver?.();
    if (page && !page.isClosed()) return page;
    if (!this.browser?.isConnected()) await this.init();
    page = this.pageResolver?.();
    if (page && !page.isClosed()) return page;
    const managed = this.browserManager.getCurrentPage();
    if (managed && !managed.isClosed()) return managed;
    const ctx = this.browser?.contexts()[0];
    const usable = (ctx ? await ctx.pages() : []).filter(p => !p.isClosed());
    return usable.length > 0
      ? usable[usable.length - 1]!
      : await this.browserManager.newPage();
  }

  async getStatus(): Promise<{
    running: boolean;
    pagesCount: number;
    version?: string;
  }> {
    const browser = this.browser?.isConnected()
      ? this.browser
      : this.browserManager.getBrowser();
    if (!browser?.isConnected()) return {running: false, pagesCount: 0};
    this.browser = browser;
    try {
      const ctx = browser.contexts()[0];
      const pages = ctx ? await ctx.pages() : [];
      return {
        running: true,
        pagesCount: pages.length,
        version: browser.version(),
      };
    } catch {
      return {running: false, pagesCount: 0};
    }
  }

  async collect(
    options: CollectCodeOptions,
    explicitPage?: Page | null,
  ): Promise<CollectCodeResult> {
    const startTime = Date.now();
    const targetPage = explicitPage ?? this.pageResolver?.();
    if (!targetPage) {
      return {
        files: [],
        dependencies: {nodes: [], edges: []},
        totalSize: 0,
        collectTime: Date.now() - startTime,
        error: 'NO_PAGE_CONTEXT',
        message:
          '页面上下文未就绪。请先调用 select_page 或 new_page 选择一个页面。',
      };
    }
    const cached = await this.cache.get(options.url, options as any);
    if (cached) return cached;
    await this.init();
    if (!this.browser) throw new Error('Browser not initialized');

    const page = targetPage ?? (await this.browserManager.newPage());
    const temporaryPage = !targetPage;
    try {
      const timeoutValue = options.timeout || this.config.timeout;
      page.setDefaultTimeout(timeoutValue);
      page.setDefaultNavigationTimeout(timeoutValue);
      const cdpUA = await page.context().newCDPSession(page);
      await cdpUA.send('Network.setUserAgentOverride', {
        userAgent: this.userAgent,
      });
      await cdpUA.detach();

      const files = await this.collectAllScripts(page, options);
      for (const file of files) this.fileRegistry.addFile(file.url, file);
      return await this.finalizeCollection(page, options, files, startTime);
    } finally {
      await this.detachCdpMonitor();
      if (temporaryPage) await page.close();
    }
  }

  private async attachCdpMonitor(
    page: Page,
    files: CodeFile[],
    options: CollectCodeOptions,
  ): Promise<void> {
    const session = await page.context().newCDPSession(page);
    this.cdpSession = session;
    await session.send('Network.enable');
    await session.send('Runtime.enable');
    this.cdpResponseHandler = async (params: any) => {
      const {response, requestId, type} = params;
      const url: string = response.url;
      if (options.includeExternal === false) return;
      if (this.fileRegistry.hasReachedFileLimit(files.length)) return;
      if (
        type !== 'Script' &&
        !response.mimeType?.includes('javascript') &&
        !url.endsWith('.js')
      )
        return;
      try {
        if (!this.cdpSession) return;
        const {body, base64Encoded} = await withTimeout(
          this.cdpSession.send('Network.getResponseBody', {
            requestId,
          }) as Promise<{body: string; base64Encoded: boolean}>,
          3000,
          `Timed out retrieving response body for ${requestId}`,
        );
        const raw = base64Encoded
          ? Buffer.from(body, 'base64').toString('utf-8')
          : body;
        const truncated = raw.length > this.fileRegistry.MAX_SINGLE_FILE_SIZE;
        const content = truncated
          ? raw.substring(0, this.fileRegistry.MAX_SINGLE_FILE_SIZE)
          : raw;
        if (!this.fileRegistry.hasUrl(url)) {
          this.fileRegistry.addUrl(url);
          const file: CodeFile = {
            url,
            content,
            size: content.length,
            type: 'external',
            metadata: this.fileRegistry.buildFileMetadata(
              truncated,
              raw.length,
              content.length,
              url,
            ),
          };
          files.push(file);
          this.fileRegistry.addFile(url, file);
        }
      } catch (error) {
        logger.warn(`[CDP] Failed to get response body for: ${url}`, error);
      }
    };
    session.on('Network.responseReceived', this.cdpResponseHandler);
  }

  private async detachCdpMonitor(): Promise<void> {
    if (!this.cdpSession) return;
    try {
      if (this.cdpResponseHandler)
        this.cdpSession.off(
          'Network.responseReceived',
          this.cdpResponseHandler,
        );
      await this.cdpSession.detach();
    } catch (e) {
      logger.warn('Failed to cleanup CDP session', e);
    } finally {
      this.cdpSession = null;
      this.cdpResponseHandler = undefined;
    }
  }

  private async collectAllScripts(
    page: Page,
    options: CollectCodeOptions,
  ): Promise<CodeFile[]> {
    const files: CodeFile[] = [];
    await this.attachCdpMonitor(page, files, options);
    await page.goto(options.url, {
      waitUntil: 'networkidle',
      timeout: options.timeout || this.config.timeout,
    });
    if (options.includeInline !== false)
      files.push(...(await this.collectInlineScripts(page)));
    if (options.includeServiceWorker !== false)
      files.push(...(await this.collectServiceWorkers(page)));
    if (options.includeWebWorker !== false)
      files.push(...(await this.collectWebWorkers(page)));
    if (options.includeDynamic) {
      const waitMs =
        options.dynamicWaitMs ??
        Math.min(3000, options.timeout ?? this.config.timeout);
      if (waitMs > 0) {
        const p = page as unknown as {
          waitForNetworkIdle?: (o?: {
            idleTime?: number;
            timeout?: number;
          }) => Promise<void>;
        };
        let waited = false;
        if (typeof p.waitForNetworkIdle === 'function') {
          try {
            await p.waitForNetworkIdle({
              idleTime: Math.min(1000, Math.max(300, Math.floor(waitMs / 3))),
              timeout: waitMs,
            });
            waited = true;
          } catch {
            /* fallback */
          }
        }
        if (!waited) await new Promise(r => setTimeout(r, waitMs));
      }
    }
    return files;
  }

  private async finalizeCollection(
    page: Page,
    options: CollectCodeOptions,
    files: CodeFile[],
    startTime: number,
  ): Promise<CollectCodeResult> {
    const collectTime = Date.now() - startTime;
    const totalSize = files.reduce((sum, f) => sum + f.size, 0);
    let processedFiles = files;
    if (options.smartMode && options.smartMode !== 'full') {
      try {
        const smartOpts: SmartCollectOptions = {
          mode: options.smartMode,
          maxTotalSize: options.maxTotalSize,
          maxFileSize: options.maxFileSize,
          priorities: options.priorities,
        };
        const smartRes = await this.smartCollector.smartCollect(
          page,
          files,
          smartOpts,
        );
        if (
          options.smartMode === 'summary' &&
          Array.isArray(smartRes) &&
          smartRes[0] &&
          'hasEncryption' in smartRes[0]
        ) {
          return {
            files: [],
            summaries: smartRes as CodeSummary[],
            dependencies: {nodes: [], edges: []},
            totalSize: 0,
            collectTime: Date.now() - startTime,
          };
        }
        if (
          Array.isArray(smartRes) &&
          (smartRes.length === 0 || (smartRes[0] && 'content' in smartRes[0]))
        ) {
          processedFiles = smartRes as CodeFile[];
        }
      } catch (error) {
        logger.error('Smart collection failed, using original files:', error);
      }
    }
    if (options.compress) {
      await Promise.all(
        processedFiles.map(async file => {
          if (file.content.length < 1024) return;
          try {
            const originalSize = Buffer.byteLength(file.content, 'utf-8');
            const compressedSize = (
              await gzipAsync(Buffer.from(file.content, 'utf-8'))
            ).length;
            file.metadata = {
              ...file.metadata,
              compressed: true,
              originalSize,
              compressedSize,
              compressionRatio: originalSize
                ? (1 - compressedSize / originalSize) * 100
                : 0,
            };
          } catch {
            /* ignore */
          }
        }),
      );
    }
    const result: CollectCodeResult = {
      files: processedFiles,
      dependencies: this.analyzeDependencies(processedFiles),
      totalSize,
      collectTime,
    };
    await this.cache.set(options.url, result, options as any);
    return result;
  }

  private async collectInlineScripts(page: Page): Promise<CodeFile[]> {
    const scripts = await page.evaluate(
      (maxSingleSize: number) =>
        Array.from(document.querySelectorAll('script'))
          .filter(s => !s.src && s.textContent)
          .map((s, index) => {
            const raw = s.textContent || '',
              truncated = raw.length > maxSingleSize,
              content = truncated ? raw.substring(0, maxSingleSize) : raw;
            return {
              url: `inline-script-${index}`,
              content,
              size: content.length,
              type: 'inline' as const,
              metadata: {
                scriptType: s.type || 'text/javascript',
                async: s.async,
                defer: s.defer,
                integrity: s.integrity || undefined,
                truncated,
                originalSize: truncated ? raw.length : undefined,
              },
            };
          }),
      this.fileRegistry.MAX_SINGLE_FILE_SIZE,
    );
    return scripts.slice(0, this.fileRegistry.MAX_FILES_PER_COLLECT);
  }

  private async collectServiceWorkers(page: Page): Promise<CodeFile[]> {
    try {
      const urls = await page.evaluate(async () => {
        if (!('serviceWorker' in navigator)) return [];
        const regs = await navigator.serviceWorker.getRegistrations();
        return regs
          .map(r => (r.active || r.installing || r.waiting)?.scriptURL)
          .filter((u): u is string => Boolean(u));
      });
      return await this.fetchWorkerScripts(page, urls, 'service-worker');
    } catch {
      return [];
    }
  }

  private async collectWebWorkers(page: Page): Promise<CodeFile[]> {
    try {
      await page.evaluate(() => {
        if ((window as any).__workerIntercepted) return;
        (window as any).__workerIntercepted = true;
        const Orig = (window as any).Worker,
          urls: string[] = ((window as any).__workerUrls ??= []);
        (window as any).Worker = function (
          scriptURL: string,
          opts?: WorkerOptions,
        ) {
          urls.push(scriptURL);
          return new Orig(scriptURL, opts);
        };
        (window as any).Worker.prototype = Orig.prototype;
      });
      const rawUrls = (await page.evaluate(
        () => (window as any).__workerUrls || [],
      )) as string[];
      const urls = rawUrls.map(u => {
        try {
          return new URL(u, page.url()).href;
        } catch {
          return u;
        }
      });
      return await this.fetchWorkerScripts(page, urls, 'web-worker');
    } catch {
      return [];
    }
  }

  private async fetchWorkerScripts(
    page: Page,
    urls: string[],
    type: 'service-worker' | 'web-worker',
  ): Promise<CodeFile[]> {
    const files: CodeFile[] = [];
    for (const url of urls) {
      try {
        const content = await page.evaluate(
          async u => (await fetch(u)).text(),
          url,
        );
        if (content) files.push({url, content, size: content.length, type});
      } catch (e) {
        logger.warn(`Failed to collect ${type}: ${url}`, e);
      }
    }
    return files;
  }

  private analyzeDependencies(files: CodeFile[]): DependencyGraph {
    const nodes = files.map(f => ({id: f.url, url: f.url, type: f.type}));
    const edges: DependencyGraph['edges'] = [];
    const patterns = [
      /import\s+.*?\s+from\s+['"]([^'"]+)['"]/g,
      /require\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
      /import\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    ];
    for (const file of files) {
      const deps = new Set<string>();
      for (const re of patterns) {
        re.lastIndex = 0;
        let m;
        while ((m = re.exec(file.content)) !== null) if (m[1]) deps.add(m[1]);
      }
      for (const dep of deps) {
        const target = files.find(
          f =>
            f.url.includes(dep) ||
            f.url.endsWith(dep) ||
            f.url.endsWith(`${dep}.js`),
        );
        if (target)
          edges.push({from: file.url, to: target.url, type: 'import'});
      }
    }
    return {nodes, edges};
  }

  getCollectedFilesSummary() {
    return this.fileRegistry.getCollectedFilesSummary();
  }
  getFilesByPattern(pattern: string, limit?: number, maxTotalSize?: number) {
    return this.fileRegistry.getFilesByPattern(pattern, limit, maxTotalSize);
  }
  getTopPriorityFiles(topN?: number, maxTotalSize?: number) {
    return this.fileRegistry.getTopPriorityFiles(topN, maxTotalSize);
  }
  async searchCache(
    query: string,
    options?: {caseSensitive?: boolean; isRegex?: boolean; urlFilter?: string},
  ) {
    return await this.cache.searchInCache(query, options);
  }

  async collectAndProject(
    request: CollectCodeOptions & {
      returnMode?: 'full' | 'summary' | 'pattern' | 'top-priority';
      pattern?: string;
      limit?: number;
      topN?: number;
    },
    page?: Page | null,
  ): Promise<any> {
    const result = await this.collect(request, page);
    if (result.error) return result;
    const returnMode = request.returnMode ?? 'full';
    const summaries = this.getCollectedFilesSummary();
    if (returnMode === 'summary')
      return {
        returnMode,
        summary: summaries,
        count: summaries.length,
        totalSize: result.totalSize,
        truncated: false,
        collectTime: result.collectTime,
      };
    if (returnMode === 'pattern') {
      const matched = this.getFilesByPattern(
        request.pattern ?? '.*',
        request.limit,
        request.maxTotalSize,
      );
      if (matched.error) throw new Error(matched.message);
      return {
        ...matched,
        returnMode,
        count: matched.returned,
        collectTime: result.collectTime,
      };
    }
    if (returnMode === 'top-priority') {
      const top = this.getTopPriorityFiles(request.topN, request.maxTotalSize);
      return {
        ...top,
        returnMode,
        count: top.files.length,
        collectTime: result.collectTime,
        truncated: top.files.length < top.totalFiles,
      };
    }
    return {
      returnMode,
      files: result.files,
      summaries: result.summaries,
      totalSize: result.totalSize,
      count: result.files.length,
      truncated: Boolean(result.files.some(f => f.metadata?.truncated)),
      collectTime: result.collectTime,
      dependencies: result.dependencies,
    };
  }

  diffSnapshots(
    previous: Array<{url: string; size: number; type: string}>,
    current = this.getCollectedFilesSummary(),
    includeUnchanged = false,
  ) {
    const prev = new Map(previous.map(item => [item.url, item]));
    const now = new Map(current.map(item => [item.url, item]));
    const added = current.filter(item => !prev.has(item.url));
    const removed = previous.filter(item => !now.has(item.url));
    const changed = current
      .filter(item => {
        const old = prev.get(item.url);
        return old && old.size !== item.size;
      })
      .map(item => ({
        url: item.url,
        type: item.type,
        previousSize: prev.get(item.url)!.size,
        currentSize: item.size,
        delta: item.size - prev.get(item.url)!.size,
      }));
    const unchanged = includeUnchanged
      ? current.filter(item => {
          const old = prev.get(item.url);
          return old && old.size === item.size;
        })
      : undefined;
    return {
      previousCount: previous.length,
      currentCount: current.length,
      addedCount: added.length,
      removedCount: removed.length,
      changedCount: changed.length,
      added,
      removed,
      changed,
      ...(unchanged ? {unchanged} : {}),
    };
  }
}
