/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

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
  stop: () => Promise<void>;
}

export interface StartBrowserSessionOptions {
  initialUrl?: string;
  profile?: 'workflow' | 'full';
  extraStartFlags?: string[];
  envOverrides?: NodeJS.ProcessEnv;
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
  const executablePath = resolveChromiumExecutable();

  try {
    const startArgs = [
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
      stop,
    };
  } catch (err) {
    await envCtx.cleanup();
    throw err;
  }
}
