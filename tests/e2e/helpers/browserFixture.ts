/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {runCli, runCliJson} from './cliRunner.js';
import {
  createIsolatedWorkspace,
  type IsolatedWorkspace,
} from './envIsolation.js';

export interface BrowserSessionHandle {
  envCtx: IsolatedWorkspace;
  sessionName: string;
  executablePath: string;
  socketPath: string;
  /** 接入已运行浏览器时为 true（未由本次会话启动浏览器）。 */
  remote: boolean;
  /** session 启动前浏览器中已存在的页面 ID；这些页面不属于本会话，stop 时不会被关闭。 */
  baselinePageIds: string[];
  stop: () => Promise<void>;
}

export interface StartBrowserSessionOptions {
  initialUrl?: string;
  profile?: 'workflow' | 'full';
  extraStartFlags?: string[];
  envOverrides?: NodeJS.ProcessEnv;
  /** 接入已运行的本地浏览器 CDP HTTP 端点；缺省读取 BROWSERCLI_E2E_BROWSER_URL。 */
  browserUrl?: string;
}

function resolveRemoteBrowserUrl(
  options?: StartBrowserSessionOptions,
): string | undefined {
  const candidate =
    options?.browserUrl ?? process.env.BROWSERCLI_E2E_BROWSER_URL?.trim();
  return candidate ? candidate : undefined;
}

export async function pageSnapshot(envCtx: IsolatedWorkspace) {
  const res = await runCliJson(['list_pages'], envCtx, {timeoutMs: 20_000});
  const {structuredContent} = res.json as {
    structuredContent: {
      data: {pageInfos: Array<{pageId: string}>; selectedPageId: string | null};
    };
  };
  const {pageInfos, selectedPageId} = structuredContent.data;
  return {ids: pageInfos.map(info => info.pageId), selectedPageId};
}

/** ponytail: 临时页共享会话的选中状态，仅支持串行用例；并行用例各开独立会话。 */
export async function withTemporaryPage(
  {envCtx}: BrowserSessionHandle,
  url: string,
  action: (pageId: string) => Promise<void>,
): Promise<void> {
  const {ids, selectedPageId} = await pageSnapshot(envCtx);
  assert.ok(selectedPageId, 'Expected a selected page to restore');
  // 先取得页面 ID，让导航失败也能走清理路径。
  const opened = await runCliJson(['new_page', 'about:blank'], envCtx);
  const {pageId} = (
    opened.json as {structuredContent: {data: {pageId: string}}}
  ).structuredContent.data;
  assert.ok(pageId && !ids.includes(pageId));
  try {
    await runCliJson(['navigate_page', url], envCtx);
    await action(pageId);
  } finally {
    // 未处理的弹窗会阻塞 close_page。无弹窗时 handle_dialog 返回非零。
    await runCli(
      ['handle_dialog', '--action', 'dismiss', '--pageId', pageId],
      envCtx,
    ).catch(() => undefined);
    try {
      const result = await runCliJson(['close_page', pageId], envCtx);
      const {closed} = (
        result.json as {structuredContent: {data: {closed: boolean}}}
      ).structuredContent.data;
      assert.equal(closed, true, 'Temporary page was not closed');
    } finally {
      await runCliJson(['select_page', selectedPageId], envCtx);
    }
  }
}

function findPlaywrightChromium(): string | undefined {
  const localAppData =
    process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local');
  const candidatesRoots = [
    path.join(localAppData, 'ms-playwright'),
    path.join(os.homedir(), '.cache', 'ms-playwright'),
  ];

  for (const pwRoot of candidatesRoots) {
    if (!fs.existsSync(pwRoot)) continue;
    const dirs = fs
      .readdirSync(pwRoot, {withFileTypes: true})
      .filter(d => d.isDirectory() && /^chromium-\d+$/.test(d.name))
      .map(d => ({
        name: d.name,
        rev: Number(d.name.slice('chromium-'.length)),
      }))
      .sort((a, b) => b.rev - a.rev);

    for (const dir of dirs) {
      const exeCandidates = [
        path.join(pwRoot, dir.name, 'chrome-win64', 'chrome.exe'),
        path.join(pwRoot, dir.name, 'chrome-linux', 'chrome'),
        path.join(
          pwRoot,
          dir.name,
          'chrome-mac',
          'Chromium.app',
          'Contents',
          'MacOS',
          'Chromium',
        ),
      ];
      for (const candidate of exeCandidates) {
        if (fs.existsSync(candidate)) {
          return candidate;
        }
      }
    }
  }
  return undefined;
}

export function resolveChromiumExecutable(): string {
  const envPaths = [
    process.env.CHROME_PATH,
    process.env.BROWSER_EXECUTABLE_PATH,
  ];
  for (const candidate of envPaths) {
    if (candidate && fs.existsSync(candidate)) {
      return candidate;
    }
  }

  const systemCandidates =
    process.platform === 'win32'
      ? [
          'C:/Program Files/Google/Chrome/Application/chrome.exe',
          'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
          'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
          'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
        ]
      : process.platform === 'darwin'
        ? [
            '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
            '/Applications/Chromium.app/Contents/MacOS/Chromium',
          ]
        : [
            '/usr/bin/google-chrome',
            '/usr/bin/chromium',
            '/usr/bin/chromium-browser',
          ];

  for (const candidate of systemCandidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  const pwExe = findPlaywrightChromium();
  if (pwExe) {
    return pwExe;
  }

  throw new Error(
    'Unable to locate Chrome/Chromium executable. Set CHROME_PATH or install Playwright Chromium.',
  );
}

export async function startIsolatedBrowserSession(
  prefix: string,
  opts?: StartBrowserSessionOptions,
): Promise<BrowserSessionHandle> {
  const envOverrides: NodeJS.ProcessEnv = {...opts?.envOverrides};
  if (opts?.profile) {
    envOverrides.JS_REVERSE_TOOL_PROFILE = opts.profile;
  }

  const envCtx = createIsolatedWorkspace(prefix, envOverrides);
  const remoteBrowserUrl = resolveRemoteBrowserUrl(opts);
  const executablePath = remoteBrowserUrl ? '' : resolveChromiumExecutable();

  try {
    const startArgs = remoteBrowserUrl
      ? [
          'start',
          '--browserUrl',
          remoteBrowserUrl,
          // 连接已有浏览器时用独立 BrowserContext：看不到也碰不到用户已有标签页
          '--isolated',
          ...(opts?.extraStartFlags ?? []),
        ]
      : [
          'start',
          '--headless',
          '--isolated',
          '--executablePath',
          executablePath,
          ...(opts?.extraStartFlags ?? []),
        ];
    const startRes = await runCliJson(startArgs, envCtx, {timeoutMs: 60_000});
    const startJson = startRes.json as {socketPath?: string};
    const socketPath = startJson.socketPath ?? '';
    if (!socketPath) {
      throw new Error(
        `start did not return socketPath: ${JSON.stringify(startJson)}`,
      );
    }

    // 记录启动前就存在的页面：接入真实浏览器时它们是用户标签页，不得关闭
    const {ids: baselinePageIds} = await pageSnapshot(envCtx).catch(() => ({
      ids: [],
    }));

    if (opts?.initialUrl) {
      await runCliJson(['new_page', '--url', opts.initialUrl], envCtx, {
        timeoutMs: 30_000,
      });
    }

    const stop = async (): Promise<void> => {
      try {
        await runCli(['stop', '--json'], envCtx, {timeoutMs: 15_000});
      } catch {
        // Fallback handled in envCtx.cleanup().
      }
      await envCtx.cleanup();
    };

    return {
      envCtx,
      sessionName: envCtx.sessionName,
      executablePath,
      socketPath,
      remote: remoteBrowserUrl !== undefined,
      baselinePageIds,
      stop,
    };
  } catch (err) {
    await envCtx.cleanup();
    throw err;
  }
}
