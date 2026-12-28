/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
/**
 * HookManager — 统一的 Hook 管理器
 *
 * 作为 hook 模块的门面（Facade），对外提供：
 * - 创建/生成 hook 脚本（基于 HookCodeBuilder + HookTypeRegistry）
 * - 管理 hook 元数据（启用/禁用、统计）
 * - 数据回传和导出
 * - 反调试脚本生成
 *
 * 设计原则：
 * - 不硬编码任何 hook 类型逻辑（全部委托给 Registry 中的插件）
 * - 用户可以通过 Builder 直接构建，也可以通过声明式配置构建
 * - 可扩展：运行时注册新的 hook 类型
 */

import type {Frame} from '../../third_party/index.js';
import {evaluateInPageRuntime} from '../debugger/evaluateInPageRuntime.js';

import {HookCodeBuilder, type BuilderConfig} from './HookCodeBuilder.js';
import {summarizeHookStore, toHookRecordArray} from './HookRecordAnalyzer.js';
import {DEFAULT_HOOK_STORE_KEY, HookStore} from './HookStore.js';
import {HookTypeRegistry, type HookTypePlugin} from './HookTypeRegistry.js';
import {PersistentHookRegistry} from './PersistentHookRegistry.js';

// ==================== 公共类型 ====================

export interface HookCreateOptions {
  /** hook 类型名称（对应 registry 中的插件名） */
  type: string;
  /** 类型特定参数（传给插件的 params） */
  params?: Record<string, unknown>;
  /** hook ID（可选，自动生成） */
  hookId?: string;
  /** 描述 */
  description?: string;
  /** 行为: log(默认) / block / modify / passthrough */
  action?: 'log' | 'block' | 'modify' | 'passthrough';
  /** 捕获配置 */
  capture?: {
    args?: boolean;
    returnValue?: boolean;
    stack?: boolean | number;
    timing?: boolean;
    thisContext?: boolean;
  };
  /** 条件 */
  condition?: {
    expression?: string;
    maxCalls?: number;
    minInterval?: number;
    urlPattern?: string;
  };
  /** 生命周期代码 */
  lifecycle?: {
    before?: string;
    after?: string;
    onError?: string;
    onFinally?: string;
    replace?: string;
  };
  /** 存储配置 */
  store?: {
    globalKey?: string;
    maxRecords?: number;
    console?: boolean;
    consoleFormat?: 'full' | 'compact' | 'json';
    serializer?: string;
  };
  /** 是否启用 async 感知 */
  asyncAware?: boolean;
  /** opt-in 协议级回退：为 true 时由注入方启用 CDP Fetch 域拦截 */
  protocolFallback?: boolean;
}

export interface HookMeta {
  hookId: string;
  type: string;
  description: string;
  enabled: boolean;
  createdAt: number;
  callCount: number;
  script: string;
  config: HookCreateOptions;
}

export interface HookDataRecord {
  hookId: string;
  timestamp: number;
  [key: string]: unknown;
}

export interface HookManagerStats {
  totalHooks: number;
  enabledHooks: number;
  disabledHooks: number;
  registeredTypes: string[];
  hooks: Array<{
    hookId: string;
    type: string;
    description: string;
    enabled: boolean;
    callCount: number;
  }>;
}

/** 页面主 world 纯字符串求值 seam（单测可直接注入 vm.runInContext）。 */
export type PageEvalFn = <T = unknown>(expression: string) => Promise<T>;

/** PageHook 运行时桥接目标：真实 Frame 或内存 PageEvalFn。 */
export type PageHookTarget = Frame | PageEvalFn;

export interface PageHookStoreSink {
  clear(hookId?: string): void;
  add(hookId: string, record: HookDataRecord): void;
  get(hookId: string): HookDataRecord[];
  getHookIds(): string[];
}

export interface SyncHookDataOptions {
  hookId?: string;
  target?: PageHookTarget;
  pageHookStore?: PageHookStoreSink;
}

export interface ListHooksOptions {
  hookId?: string;
  verbose?: boolean;
  syncFromBrowser?: boolean;
  type?: string;
  event?: string;
  phase?: string;
  target?: PageHookTarget;
}

export interface ListHooksResult {
  message: string;
  data: Record<string, unknown>;
}

export interface RemoveHookOptions {
  cleanBrowser?: boolean;
  target?: PageHookTarget;
  pageHookStore?: {clear?(hookId?: string): void};
}

export interface RemoveHookResult {
  removed: boolean;
  restored: boolean;
  browserCleaned: boolean;
}

function resolvePageEval(target: PageHookTarget): PageEvalFn {
  if (typeof target === 'function') {
    return target;
  }
  return <T = unknown>(expression: string) =>
    evaluateInPageRuntime<T>(target, expression);
}

function buildReadHookStoreExpression(hookId?: string): string {
  const hookIdJson = JSON.stringify(hookId ?? '');
  return `(function() {
  var hookStoreKey = ${JSON.stringify(DEFAULT_HOOK_STORE_KEY)};
  var rawStore = window[hookStoreKey];
  var store = rawStore && typeof rawStore === 'object' ? rawStore : {};
  var normalize = function(value) { return Array.isArray(value) ? value : []; };
  var id = ${hookIdJson};
  if (typeof id === 'string' && id.length > 0) {
    var result = {};
    result[id] = normalize(store[id]);
    return result;
  }
  var all = {};
  var keys = Object.keys(store);
  for (var i = 0; i < keys.length; i++) {
    var key = keys[i];
    var value = store[key];
    if (Array.isArray(value)) {
      all[key] = value;
    }
  }
  return all;
})()`;
}

function buildReadHookRegistryExpression(): string {
  return `(function() {
  var reg = window.__mcp_hooks__;
  if (!reg || typeof reg !== 'object') return [];
  var out = [];
  var keys = Object.keys(reg);
  for (var i = 0; i < keys.length; i++) {
    var id = keys[i];
    var hook = reg[id];
    var target = id;
    try {
      if (hook && typeof hook.target === 'string' && hook.target) {
        target = hook.target;
      } else if (hook && hook.obj && hook.methodName) {
        var ctorName = (hook.obj.constructor && hook.obj.constructor.name) || 'window';
        target = ctorName + '.' + hook.methodName;
      }
    } catch (e) {}
    out.push({ id: id, target: target });
  }
  return out;
})()`;
}

function buildRestoreHookExpression(hookId: string): string {
  const serializedHookId = JSON.stringify(hookId);
  return `(function(){
  var hookId = ${serializedHookId};
  var restored = false;
  var storeCleaned = false;
  var failed = false;
  var reg = window.__mcp_hooks__;
  if (reg && reg[hookId]) {
    var entry = reg[hookId];
    try {
      if (typeof entry.restore === 'function') {
        entry.restore();
        restored = true;
      } else if (entry.obj && entry.methodName && 'original' in entry) {
        entry.obj[entry.methodName] = entry.original;
        restored = true;
      }
    } catch (e) {
      failed = true;
    }
    if (!failed) {
      delete reg[hookId];
    }
  }
  if (failed) {
    return { restored: false, storeCleaned: false };
  }
  var s = window.${DEFAULT_HOOK_STORE_KEY};
  if (s && s[hookId]) {
    delete s[hookId];
    storeCleaned = true;
  }
  return { restored: restored, storeCleaned: storeCleaned };
})()`;
}

// ==================== HookManager ====================

export class HookManager {
  private registry: HookTypeRegistry;
  private hooks = new Map<string, HookMeta>();
  private hookStore: HookStore<HookDataRecord>;
  private readonly persistentHookRegistry = new PersistentHookRegistry();
  private maxRecordsPerHook: number;

  constructor(maxRecordsPerHook = 1000) {
    this.registry = new HookTypeRegistry();
    this.maxRecordsPerHook = maxRecordsPerHook;
    this.hookStore = new HookStore<HookDataRecord>(maxRecordsPerHook);
  }

  // ==================== Registry 代理 ====================

  /** 获取底层插件注册表（供 SessionContext 共享模板表使用，ADR-0008） */
  getRegistry(): HookTypeRegistry {
    return this.registry;
  }

  /** 注册自定义 hook 类型 */
  registerType(plugin: HookTypePlugin): void {
    this.registry.register(plugin);
  }

  /** 获取所有已注册的类型 */
  getRegisteredTypes(): HookTypePlugin[] {
    return this.registry.list();
  }

  /** 检查类型是否已注册 */
  hasType(name: string): boolean {
    return this.registry.has(name);
  }

  // ==================== 创建 Hook ====================

  /**
   * 通过声明式配置创建 hook
   * 这是最常用的方式，传入配置对象即可生成脚本
   */
  create(options: HookCreateOptions): {
    hookId: string;
    script: string;
    protocolFallback?: boolean;
  } {
    const {type, params = {}, hookId: customId} = options;

    // 查找插件（兼容大小写，如 localStorage -> localstorage）
    const plugin =
      this.registry.get(type) ?? this.registry.get(type.toLowerCase());
    if (!plugin) {
      throw new Error(
        `Unknown hook type: "${type}". Available types: ${this.registry
          .list()
          .map(p => p.name)
          .join(', ')}`,
      );
    }
    const resolvedType = plugin.name;

    // 创建 builder 并应用基础配置
    const hookId =
      customId ||
      `${resolvedType}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const builder = new HookCodeBuilder(hookId);

    // 应用通用配置
    this.applyCommonConfig(builder, options);

    // 让插件注入类型特定配置
    plugin.apply(builder, params);

    // 生成代码
    let script: string;
    if (plugin.customBuild) {
      const customScript = plugin.customBuild(builder, params);
      script = customScript || builder.build();
    } else {
      script = builder.build();
    }

    // 保存元数据
    const meta: HookMeta = {
      hookId,
      type: resolvedType,
      description: options.description || `${resolvedType} hook`,
      enabled: true,
      createdAt: Date.now(),
      callCount: 0,
      script,
      config: options,
    };
    this.hooks.set(hookId, meta);
    this.hookStore.ensure(hookId);

    return {hookId, script, protocolFallback: options.protocolFallback};
  }

  /**
   * 通过 Builder 模式创建 hook（高级用法）
   * 给用户最大自由度，直接操作 builder
   */
  createWithBuilder(
    builderFn: (builder: HookCodeBuilder) => HookCodeBuilder,
    meta?: {type?: string; description?: string},
  ): {hookId: string; script: string} {
    const builder = new HookCodeBuilder();
    const configured = builderFn(builder);
    const config = configured.getConfig();
    const script = configured.build();

    const hookMeta: HookMeta = {
      hookId: config.hookId,
      type: meta?.type || 'custom',
      description: meta?.description || config.description || 'Custom hook',
      enabled: true,
      createdAt: Date.now(),
      callCount: 0,
      script,
      config: {type: meta?.type || 'custom'},
    };

    this.hooks.set(config.hookId, hookMeta);
    this.hookStore.ensure(config.hookId);

    return {hookId: config.hookId, script};
  }

  /**
   * 从序列化的 BuilderConfig 恢复 hook
   */
  createFromConfig(config: BuilderConfig): {hookId: string; script: string} {
    const builder = HookCodeBuilder.fromConfig(config);
    const script = builder.build();

    const hookMeta: HookMeta = {
      hookId: config.hookId,
      type: 'restored',
      description: config.description || 'Restored hook',
      enabled: true,
      createdAt: Date.now(),
      callCount: 0,
      script,
      config: {type: 'restored'},
    };

    this.hooks.set(config.hookId, hookMeta);
    this.hookStore.ensure(config.hookId);

    return {hookId: config.hookId, script};
  }

  // ==================== Hook 管理 ====================

  /**
   * 注册外部创建的 Hook（如快捷 Hook 工具注入的 Hook）
   * 与 create() 不同，此方法接受已生成的脚本和元数据，不经过 Builder/Registry
   */
  registerHook(meta: {
    hookId: string;
    type: string;
    description: string;
    script: string;
    enabled?: boolean;
  }): void {
    const {hookId, type, description, script, enabled = true} = meta;
    const existing = this.hooks.get(hookId);
    this.hooks.set(hookId, {
      hookId,
      type,
      description,
      enabled,
      createdAt: existing?.createdAt ?? Date.now(),
      callCount: existing?.callCount ?? 0,
      script,
      config: existing?.config ?? {type},
    });
    this.hookStore.ensure(hookId);
  }

  /** 获取 hook 元数据 */
  getHook(hookId: string): HookMeta | undefined {
    return this.hooks.get(hookId);
  }

  /**
   * 获取底层 HookStore 实例。
   * 主要供 ConsoleServer 在启动时订阅 hookStore.events('sample', ...) 用，
   * 以便把浏览器回传的采样数据桥接到 WebSocket。
   */
  getHookStore(): HookStore<HookDataRecord> {
    return this.hookStore;
  }

  getPersistentHookRegistry(): PersistentHookRegistry {
    return this.persistentHookRegistry;
  }

  /** 获取所有 hook */
  getAllHooks(): HookMeta[] {
    return Array.from(this.hooks.values());
  }

  /** 获取已有采集记录的 hookId 列表（含无元数据的 hook） */
  getRecordedHookIds(): string[] {
    return this.hookStore.getHookIds();
  }

  /** 获取所有已知 hookId（元数据 + 记录） */
  getAllKnownHookIds(): string[] {
    const ids = new Set<string>([
      ...this.hooks.keys(),
      ...this.hookStore.getHookIds(),
    ]);
    return Array.from(ids);
  }

  /** 启用 hook */
  enable(hookId: string): boolean {
    const meta = this.hooks.get(hookId);
    if (!meta) return false;
    meta.enabled = true;
    return true;
  }

  /** 禁用 hook */
  disable(hookId: string): boolean {
    const meta = this.hooks.get(hookId);
    if (!meta) return false;
    meta.enabled = false;
    return true;
  }

  /** 删除 hook */
  remove(hookId: string): boolean {
    this.hookStore.remove(hookId);
    return this.hooks.delete(hookId);
  }

  /** 清除所有 hook */
  clearAll(): void {
    this.hooks.clear();
    this.hookStore.clear();
  }

  // ==================== 数据管理 ====================

  /** 记录 hook 数据（从浏览器回传） */
  addRecord(hookId: string, record: HookDataRecord): void {
    const meta = this.hooks.get(hookId);
    if (meta) meta.callCount++;
    this.hookStore.add(hookId, record);
  }

  /** 获取 hook 的所有记录 */
  getRecords(hookId: string): HookDataRecord[] {
    return this.hookStore.get(hookId);
  }

  /** 清除 hook 的记录 */
  clearRecords(hookId: string): void {
    this.hookStore.clear(hookId);
    const meta = this.hooks.get(hookId);
    if (meta) meta.callCount = 0;
  }

  /** 导出所有 hook 数据 */
  exportData(format: 'json' | 'csv' = 'json'): string {
    const allData: Record<string, unknown> = {};

    for (const [hookId, records] of Object.entries(this.hookStore.snapshot())) {
      const meta = this.hooks.get(hookId);
      allData[hookId] = {
        meta: meta
          ? {
              type: meta.type,
              description: meta.description,
              enabled: meta.enabled,
              callCount: meta.callCount,
              createdAt: meta.createdAt,
            }
          : null,
        records,
      };
    }

    if (format === 'csv') {
      return this.toCsv(allData);
    }

    return JSON.stringify(allData, null, 2);
  }

  /** 获取统计信息 */
  getStats(): HookManagerStats {
    const hooks = this.getAllHooks();
    return {
      totalHooks: hooks.length,
      enabledHooks: hooks.filter(h => h.enabled).length,
      disabledHooks: hooks.filter(h => !h.enabled).length,
      registeredTypes: this.registry.list().map(p => p.name),
      hooks: hooks.map(h => ({
        hookId: h.hookId,
        type: h.type,
        description: h.description,
        enabled: h.enabled,
        callCount: h.callCount,
      })),
    };
  }

  // ==================== 工具脚本 ====================

  /**
   * 生成反调试绕过脚本
   */
  generateAntiDebugBypass(): string {
    return [
      `// Anti-debug bypass`,
      `(function() {`,
      `  'use strict';`,
      ``,
      `  // 1. 禁用 debugger 语句`,
      `  const __origEval = window.eval;`,
      `  // Rewrite Function constructor to strip debugger`,
      `  const __origFunction = window.Function;`,
      `  window.Function = function(...args) {`,
      `    if (args.length > 0) {`,
      `      args[args.length - 1] = String(args[args.length - 1]).replace(/debugger\\s*;?/g, '');`,
      `    }`,
      `    return new __origFunction(...args);`,
      `  };`,
      `  window.Function.prototype = __origFunction.prototype;`,
      ``,
      `  // 2. 覆盖 console 检测`,
      `  const __noop = function() {};`,
      `  ['log', 'warn', 'error', 'info', 'debug', 'table', 'dir', 'trace'].forEach(function(m) {`,
      `    const orig = console[m];`,
      `    Object.defineProperty(console[m], 'toString', { value: function() { return 'function ' + m + '() { [native code] }'; } });`,
      `  });`,
      ``,
      `  // 3. 阻止 setInterval debugger`,
      `  const __origSetInterval = window.setInterval;`,
      `  window.setInterval = function(fn, delay, ...rest) {`,
      `    const fnStr = typeof fn === 'function' ? fn.toString() : String(fn);`,
      `    if (fnStr.includes('debugger')) {`,
      `      return __origSetInterval.call(window, __noop, delay, ...rest);`,
      `    }`,
      `    return __origSetInterval.call(window, fn, delay, ...rest);`,
      `  };`,
      ``,
      `  // 4. 阻止 setTimeout debugger`,
      `  const __origSetTimeout = window.setTimeout;`,
      `  window.setTimeout = function(fn, delay, ...rest) {`,
      `    const fnStr = typeof fn === 'function' ? fn.toString() : String(fn);`,
      `    if (fnStr.includes('debugger')) {`,
      `      return __origSetTimeout.call(window, __noop, delay, ...rest);`,
      `    }`,
      `    return __origSetTimeout.call(window, fn, delay, ...rest);`,
      `  };`,
      ``,
      `  // 5. 覆盖 DevTools 检测方法`,
      `  Object.defineProperty(window, 'outerHeight', { get() { return window.innerHeight; } });`,
      `  Object.defineProperty(window, 'outerWidth', { get() { return window.innerWidth; } });`,
      ``,
      `  console.log('[anti-debug] ✅ Anti-debug bypass injected');`,
      `})();`,
    ].join('\n');
  }

  /**
   * 生成浏览器端数据收集辅助脚本
   * 用于在浏览器中提取 hook 数据
   */
  generateDataCollectorScript(storeKey = DEFAULT_HOOK_STORE_KEY): string {
    return [
      `// Hook data collector`,
      `(function() {`,
      `  window.__getHookData = function(hookId) {`,
      `    const store = window.${storeKey} || {};`,
      `    if (hookId) return store[hookId] || [];`,
      `    return store;`,
      `  };`,
      `  window.__clearHookData = function(hookId) {`,
      `    const store = window.${storeKey};`,
      `    if (!store) return;`,
      `    if (hookId) { store[hookId] = []; } else {`,
      `      Object.keys(store).forEach(function(k) { store[k] = []; });`,
      `    }`,
      `  };`,
      `  window.__getHookStats = function() {`,
      `    const store = window.${storeKey} || {};`,
      `    const stats = {};`,
      `    Object.keys(store).forEach(function(k) {`,
      `      stats[k] = { count: store[k].length, latest: store[k][store[k].length - 1] };`,
      `    });`,
      `    return stats;`,
      `  };`,
      `})();`,
    ].join('\n');
  }

  // ==================== 内部方法 ====================

  private applyCommonConfig(
    builder: HookCodeBuilder,
    options: HookCreateOptions,
  ): void {
    if (options.description) builder.describe(options.description);
    if (options.action) builder.action(options.action);
    if (options.asyncAware) builder.async(options.asyncAware);

    // 捕获
    const cap = options.capture;
    if (cap) {
      if (cap.args) builder.captureArgs();
      if (cap.returnValue) builder.captureReturn();
      if (cap.stack)
        builder.captureStack(
          typeof cap.stack === 'number' ? cap.stack : undefined,
        );
      if (cap.timing) builder.captureTiming();
      if (cap.thisContext) builder.captureThis();
    }

    // 条件
    const cond = options.condition;
    if (cond) {
      if (cond.expression) builder.when(cond.expression);
      if (cond.maxCalls) builder.maxCalls(cond.maxCalls);
      if (cond.minInterval) builder.minInterval(cond.minInterval);
      if (cond.urlPattern) builder.urlPattern(cond.urlPattern);
    }

    // 生命周期
    const lc = options.lifecycle;
    if (lc) {
      if (lc.before) builder.before(lc.before);
      if (lc.after) builder.after(lc.after);
      if (lc.onError) builder.onError(lc.onError);
      if (lc.onFinally) builder.onFinally(lc.onFinally);
      if (lc.replace) builder.replace(lc.replace);
    }

    // 存储
    const st = options.store;
    if (st) {
      if (st.globalKey || st.maxRecords)
        builder.storeTo(st.globalKey || DEFAULT_HOOK_STORE_KEY, st.maxRecords);
      if (st.console !== undefined || st.consoleFormat)
        builder.console(st.console ?? true, st.consoleFormat);
      if (st.serializer) builder.serializer(st.serializer);
    }
  }

  private toCsv(allData: Record<string, unknown>): string {
    const lines: string[] = ['hookId,type,timestamp,target,data'];

    for (const [hookId, info] of Object.entries(allData)) {
      const records = (info as Record<string, unknown>)
        .records as HookDataRecord[];
      if (!records) continue;
      for (const rec of records) {
        const target = (rec.target as string) || '';
        const dataStr = JSON.stringify(rec).replace(/"/g, '""');
        lines.push(
          `"${hookId}","${target}",${rec.timestamp},"${target}","${dataStr}"`,
        );
      }
    }

    return lines.join('\n');
  }

  /**
   * 向页面主 world 注入一次性 PageHook 脚本。
   */
  async injectPageHook(target: PageHookTarget, script: string): Promise<void> {
    const evalInPage = resolvePageEval(target);
    await evalInPage(script);
  }

  /**
   * 从页面主 world 读取 window.__hookStore 并双写同步至单页 PageHookStore 与 HookManager。
   * 保留 HookManager.hookStore 的 `sample` 事件通知；页面不可用时回退至本地存储。
   */
  async syncHookData(
    options: SyncHookDataOptions = {},
  ): Promise<Record<string, unknown[]>> {
    const {hookId, target, pageHookStore} = options;
    if (target) {
      try {
        const evalInPage = resolvePageEval(target);
        const browserData = await evalInPage<Record<string, unknown[]>>(
          buildReadHookStoreExpression(hookId),
        );
        if (browserData && typeof browserData === 'object') {
          for (const [id, records] of Object.entries(browserData)) {
            pageHookStore?.clear(id);
            this.clearRecords(id);
            for (const record of toHookRecordArray(records)) {
              const normalizedRecord: HookDataRecord = {
                hookId: id,
                timestamp:
                  typeof record.timestamp === 'number'
                    ? record.timestamp
                    : Date.now(),
                ...record,
              };
              pageHookStore?.add(id, normalizedRecord);
              this.addRecord(id, normalizedRecord);
            }
          }
          return browserData;
        }
      } catch {
        // 浏览器不可用，回退到单页 PageHookStore / HookManager 已有数据
      }
    }

    const fallback: Record<string, unknown[]> = {};
    const allIds = hookId
      ? [hookId]
      : Array.from(
          new Set([
            ...(pageHookStore?.getHookIds() ?? []),
            ...this.getAllKnownHookIds(),
          ]),
        );
    for (const id of allIds) {
      const pageRecords = pageHookStore?.get(id) ?? [];
      fallback[id] = pageRecords.length > 0 ? pageRecords : this.getRecords(id);
    }
    return fallback;
  }

  /**
   * 合并三处存储（HookManager / __mcp_hooks__ / __hookStore）并列出 Hook。
   * 浏览器不可用时忽略页面同步错误，仅返回进程内数据。
   */
  async listHooks(options: ListHooksOptions = {}): Promise<ListHooksResult> {
    const {
      hookId,
      verbose = false,
      syncFromBrowser = true,
      type,
      event,
      phase,
      target,
    } = options;

    let browserStore: Record<string, unknown[]> | null = null;
    let browserRegistry: Array<{id: string; target: string}> = [];
    if (syncFromBrowser && target) {
      try {
        const evalInPage = resolvePageEval(target);
        const rawStore = await evalInPage<Record<string, unknown[]> | null>(
          buildReadHookStoreExpression(hookId),
        );
        browserStore =
          rawStore && typeof rawStore === 'object' ? rawStore : null;
        const rawRegistry = await evalInPage<
          Array<{id: string; target: string}>
        >(buildReadHookRegistryExpression());
        browserRegistry = Array.isArray(rawRegistry) ? rawRegistry : [];
      } catch {
        // 浏览器不可用，跳过同步，仅返回进程内 HookManager 数据
      }
    }

    // 统一合并三个来源，按 hookId 去重：
    //   1) 进程内 HookManager（create_hook / inject_hook / auto_hook 等注册）
    //   2) 浏览器 window.__mcp_hooks__（活跃 PageHook 注册表，含 0 记录 Hook）
    //   3) 浏览器 window.__hookStore（各类 Hook 的调用记录）
    const merged = new Map<string, Record<string, unknown>>();

    // 1) HookManager
    const managerIds = hookId ? [hookId] : this.getAllKnownHookIds();
    for (const id of managerIds) {
      const meta = this.getHook(id);
      const records = this.getRecords(id);
      if (!meta && records.length === 0 && !hookId) {
        continue;
      }
      const entry: Record<string, unknown> = {
        hookId: id,
        source: 'manager',
        type: meta?.type ?? 'unknown',
        description: meta?.description ?? '',
        enabled: meta?.enabled ?? true,
        callCount: meta?.callCount ?? records.length,
        recordCount: records.length,
      };
      if (verbose && records.length > 0) {
        entry.recentRecords = records.slice(-10);
      }
      if (meta?.script) {
        entry.scriptLength = meta.script.length;
      }
      merged.set(id, entry);
    }

    // 2) window.__mcp_hooks__（活跃注册表）
    for (const reg of browserRegistry) {
      if (hookId && reg.id !== hookId) {
        continue;
      }
      const existing = merged.get(reg.id);
      if (existing) {
        existing.browserActive = true;
        if (!existing.target) {
          existing.target = reg.target;
        }
      } else {
        merged.set(reg.id, {
          hookId: reg.id,
          source: 'browser',
          type: 'function',
          target: reg.target,
          enabled: true,
          browserActive: true,
          recordCount: 0,
        });
      }
    }

    // 3) window.__hookStore（调用记录，单次 summarizeHookStore 计算复用）
    const summary =
      browserStore && typeof browserStore === 'object'
        ? summarizeHookStore(browserStore, {
            preserveEmpty: Boolean(hookId) || (!type && !event && !phase),
            type,
            event,
            phase,
          })
        : null;
    if (summary) {
      for (const h of summary.hooks) {
        if (hookId && h.hookId !== hookId) {
          continue;
        }
        const existing = merged.get(h.hookId);
        if (existing) {
          existing.browserRecordCount = h.total;
          if (!existing.type || existing.type === 'unknown') {
            existing.type = h.type;
          }
          if (verbose && h.recentRecords.length > 0) {
            existing.browserRecentRecords = h.recentRecords.slice(-10);
          }
        } else {
          const entry: Record<string, unknown> = {
            hookId: h.hookId,
            source: 'browser',
            type: h.type,
            enabled: true,
            recordCount: h.total,
            browserRecordCount: h.total,
          };
          if (verbose && h.recentRecords.length > 0) {
            entry.browserRecentRecords = h.recentRecords.slice(-10);
          }
          merged.set(h.hookId, entry);
        }
      }
    }

    const hooks = Array.from(merged.values());
    const totalRecords = hooks.reduce(
      (sum, h) => sum + Number(h.browserRecordCount ?? h.recordCount ?? 0),
      0,
    );

    if (summary) {
      const browserIds = new Set(summary.hooks.map(h => h.hookId));
      const extraHooks = hooks.filter(h => !browserIds.has(String(h.hookId)));
      const syncedHooks = verbose
        ? [...summary.hooks, ...extraHooks]
        : [
            ...summary.hooks.map(h => ({
              hookId: h.hookId,
              total: h.total,
              type: h.type,
            })),
            ...extraHooks.map(h => ({
              hookId: String(h.hookId),
              total: Number(h.browserRecordCount ?? h.recordCount ?? 0),
              type: h.type,
            })),
          ];
      const combinedRecords =
        summary.totalRecords +
        extraHooks.reduce((sum, h) => sum + Number(h.recordCount ?? 0), 0);
      return {
        message: `同步完成，${syncedHooks.length} 个 Hook，共 ${combinedRecords} 条记录`,
        data: {
          syncedHookIds: syncedHooks.map(h => String(h.hookId)),
          totalHooks: syncedHooks.length,
          totalRecords: combinedRecords,
          hooks: syncedHooks,
        },
      };
    }

    return {
      message: `共 ${hooks.length} 个 Hook`,
      data: {
        syncedHookIds: hooks.map(h => String(h.hookId)),
        totalHooks: hooks.length,
        totalEnabled: hooks.filter(h => h.enabled !== false).length,
        totalDisabled: hooks.filter(h => h.enabled === false).length,
        totalRecords,
        hooks,
      },
    };
  }

  /**
   * 移除 Hook：清理进程内存储、页面进程内 store，并可选还原/清理页面端存储。
   * 若页面侧 restore() 抛错，保留 __mcp_hooks__ 与 __hookStore 现场并返回 false。
   */
  async removeHook(
    hookId: string,
    options: RemoveHookOptions = {},
  ): Promise<RemoveHookResult> {
    const {cleanBrowser = true, target, pageHookStore} = options;
    const removed = this.remove(hookId);
    pageHookStore?.clear?.(hookId);

    let restored = false;
    let browserCleaned = false;
    if (cleanBrowser && target) {
      try {
        const evalInPage = resolvePageEval(target);
        const cleanup = await evalInPage<
          boolean | {restored?: boolean; storeCleaned?: boolean}
        >(buildRestoreHookExpression(hookId));
        if (typeof cleanup === 'boolean') {
          browserCleaned = cleanup;
        } else {
          restored = cleanup?.restored === true;
          browserCleaned = restored || cleanup?.storeCleaned === true;
        }
      } catch {
        // 页面可能已关闭、调试器暂停或不可用，忽略浏览器端清理错误
      }
    }

    return {removed, restored, browserCleaned};
  }
}
