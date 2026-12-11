/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * ToolContextBuilder — 从 SessionContext 构造工具执行所需的 Context 视图。
 *
 * 仅通过 `import type` 引用 SessionContext 与 BrowserPage，避免运行期循环依赖。
 */

import {mkdir, mkdtemp, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {getRuntimeConfigStore} from '../config/RuntimeConfigStore.js';
import type {NetworkServices} from '../modules/network/NetworkTypes.js';
import type {Context} from '../tools/ToolDefinition.js';
import {validateOutputPath} from '../utils/fsSafe.js';

import type {BrowserPage} from './BrowserPage.js';
import type {SessionContext} from './SessionContext.js';
import {wrapFrameWithTimeout} from './timeoutUtils.js';

const MIME_TO_EXT: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpeg',
  'image/webp': '.webp',
};

/**
 * 为指定 BrowserPage 构造隔离的 NetworkServices 适配器，避免页面级网络/WS 工具误读全局 selectedPage。
 */
export function createScopedNetworkServices(
  session: SessionContext,
  targetPage: BrowserPage,
): NetworkServices {
  const rawPage = targetPage.rawPage;
  return {
    getPages: () => session.getPages(),
    getSelectedPage: () => rawPage,
    resolvePage: selector => {
      if (
        selector.pageId === undefined &&
        selector.pageIdx === undefined &&
        selector.fallbackToSelected
      ) {
        return session.resolvePage({pageId: targetPage.id});
      }
      return session.resolvePage(selector);
    },
    getNetworkRequests: (includePreserved, pageIdx) =>
      typeof pageIdx === 'number'
        ? session.getNetworkRequests(includePreserved, pageIdx)
        : session.getNetworkRequestsForPage(rawPage, includePreserved),
    getNetworkRequestsForPage: (page, includePreserved) =>
      session.getNetworkRequestsForPage(page, includePreserved),
    getNetworkRequestById: reqid =>
      session.getNetworkRequestById(reqid, rawPage),
    getNetworkRequestStableId: request =>
      session.getNetworkRequestStableId(request, rawPage),
    clearNetworkRequests: pageIdx => {
      if (typeof pageIdx === 'number') {
        session.clearNetworkRequests(pageIdx);
        return;
      }
      session.clearNetworkRequestsForPage(rawPage);
    },
    clearNetworkRequestsForPage: page =>
      session.clearNetworkRequestsForPage(page),
    getRequestInitiator: request => session.getRequestInitiator(request),
    getDevToolsData: () => session.getDevToolsData(),
    resolveCdpRequestId: cdpRequestId =>
      session.resolveCdpRequestId(cdpRequestId),
    getWebSocketConnections: includePreserved =>
      session.getWebSocketConnections(includePreserved, rawPage),
    getWebSocketConnectionById: wsid =>
      session.getWebSocketConnectionById(wsid, rawPage),
    getWebSocketStableId: ws => session.getWebSocketStableId(ws, rawPage),
  };
}

/**
 * 构造绑定到目标 BrowserPage（未指定时回退至当前 selectedPage）的 Tool Context 视图。
 */
export function buildToolContext(
  session: SessionContext,
  targetPage?: BrowserPage,
): Context {
  const resolveTarget = (): BrowserPage | null =>
    targetPage ?? session.getSelectedBrowserPage();

  return {
    getBrowserTargetInspector: () => session.getBrowserTargetInspector(),
    getSelectedPage: () => resolveTarget()?.rawPage ?? null,
    getBrowserContext: () => session.getContext(),
    getPersistentHookRegistry: () => session.getPersistentHookRegistry(),
    getDialog: () => resolveTarget()?.getDialog(),
    clearDialog: () => resolveTarget()?.clearDialog(),
    getPageId: page => session.getPageId(page),
    resolvePage: selector => session.resolvePage(selector),
    newPage: options => session.newPage(options),
    closePage: async (pageIdx: number) => {
      await session.closePage(pageIdx);
    },
    closePageBySelector: async selector => {
      await session.closePage(selector);
    },
    selectPage: page => session.selectPage(page),
    bringPageToFront: page => session.bringPageToFront(page),
    syncPageContext: page => session.syncPageContext(page),
    getPages: () => session.getPages(),
    isBrowserConnected: () => session.isBrowserConnected(),
    getSelectedFrame: () => {
      const frame =
        resolveTarget()?.getSelectedFrameOrNull() ?? session.getSelectedFrame();
      if (!frame) {
        throw new Error('没有可用的 Frame，可能页面未选中或已关闭');
      }
      return wrapFrameWithTimeout(frame);
    },
    selectFrame: frame => {
      const bp = resolveTarget();
      if (bp) bp.selectFrame(frame);
      else session.setSelectedFrame(frame);
    },
    resetSelectedFrame: () => {
      const bp = resolveTarget();
      if (bp) bp.selectFrame(null);
      else session.setSelectedFrame(null);
    },
    setNetworkConditions: conditions =>
      resolveTarget()?.setNetworkConditions(conditions),
    setCpuThrottlingRate: rate => resolveTarget()?.setCpuThrottlingRate(rate),
    emulate: async options => {
      const bp = resolveTarget() ?? (await session.getActiveBrowserPage());
      await bp.emulate(options);
    },
    saveTemporaryFile: async (data, mimeType) => {
      const ext = MIME_TO_EXT[mimeType] ?? '.bin';
      const dir = await mkdtemp(path.join(os.tmpdir(), 'browsercli-'));
      const filename = path.join(dir, `artifact${ext}`);
      await writeFile(filename, data);
      return {filename};
    },
    saveFile: async (data, filename) => {
      const resolved = validateOutputPath(filename);
      await mkdir(path.dirname(resolved), {recursive: true});
      await writeFile(resolved, data);
      return {filename: resolved};
    },
    ensureExtension: async <Extension extends `.${string}`>(
      filePath: string,
      extension: Extension,
    ): Promise<`${string}${Extension}`> => {
      const resolved = validateOutputPath(filePath);
      const currentExtension = path.extname(resolved);
      return `${resolved.slice(
        0,
        resolved.length - currentExtension.length,
      )}${extension}`;
    },
    getScreencastFps: () => {
      const cfg = getRuntimeConfigStore().get();
      return (
        cfg.screencastFps ??
        cfg.experimentalScreencastFps ??
        cfg.browser?.screencastFps ??
        cfg.browser?.experimentalScreencastFps
      );
    },
    waitForEventsAfterAction: async (action, options) => {
      const bp = resolveTarget() ?? (await session.getActiveBrowserPage());
      return await bp.waitForEventsAfterAction(action, options);
    },
    waitForTextOnPage: async params => {
      const bp = resolveTarget() ?? (await session.getActiveBrowserPage());
      await bp.waitForTextOnPage(params);
    },
    getDebuggerContext: async () => {
      const bp = resolveTarget() ?? (await session.getActiveBrowserPage());
      return await bp.ensureDebugger();
    },
    getExistingDebuggerContext: () => resolveTarget()?.getExistingDebugger(),
    getRequestInitiator: request => session.getRequestInitiator(request),
    getNetworkRequestById: reqid =>
      session.getNetworkRequestById(reqid, resolveTarget()?.rawPage),
    ensureConsoleEnabled: async () => {
      const bp = resolveTarget();
      if (bp) await bp.ensureConsoleEnabled();
      else await session.ensureConsoleEnabled();
    },
    getConsoleData: includePreserved => {
      const bp = resolveTarget();
      return bp
        ? bp.getConsoleData(includePreserved)
        : session.getConsoleData(includePreserved);
    },
    getConsoleMessageById: id =>
      session.getConsoleMessageById(id, resolveTarget()?.rawPage),
    getConsoleMessageStableId: message =>
      session.getConsoleMessageStableId(message, resolveTarget()?.rawPage),
    mockNetwork: async input => {
      const bp = resolveTarget() ?? (await session.getActiveBrowserPage());
      return await bp.mockNetwork(input);
    },
    listNetworkMocks: filter => resolveTarget()?.listNetworkMocks(filter) ?? [],
    removeNetworkMocks: async filter => {
      const bp = resolveTarget() ?? (await session.getActiveBrowserPage());
      return await bp.removeNetworkMocks(filter);
    },
    setLogpoints: async desired => {
      const bp = resolveTarget() ?? (await session.getActiveBrowserPage());
      return await bp.setLogpoints(desired);
    },
    installExtension: filePath => session.installExtension(filePath),
    uninstallExtension: id => session.uninstallExtension(id),
    listExtensions: () => session.listExtensions(),
    getExtension: id => session.getExtension(id),
    triggerExtensionAction: id => session.triggerExtensionAction(id),
    // Session 级显式服务访问器（ADR-0008）
    getBrowserManager: () => session.getBrowserManager(),
    getCodeCollector: () => session.getCodeCollector(),
    getHookManager: () => session.getHookManager(),
    getPageHookStore: () => resolveTarget()?.getHookStore() ?? null,
    getNetworkModule: () => session.getNetworkModule(),
    getNetworkServices: () =>
      targetPage ? createScopedNetworkServices(session, targetPage) : session,
    isCollectorRunning: () => session.isCollectorRunning(),
    recordPageHealthy: (pageId?: string) => {
      const id = pageId ?? resolveTarget()?.id;
      if (id) {
        session.healthTracker.recordSuccess(id);
      }
    },
    getWasmCollector: () => session.getWasmCollector(),
  };
}
