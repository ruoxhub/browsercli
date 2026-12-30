/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import {logger} from '../../utils/logger.js';

export function checkPort(port: number, timeoutMs = 2000): Promise<boolean> {
  return new Promise(resolve => {
    const socket = net.createConnection(port, '127.0.0.1');
    const timer = setTimeout(() => {
      socket.destroy();
      resolve(false);
    }, timeoutMs);
    const finish = (ok: boolean) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(ok);
    };
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}
const WINDOWS_DEVTOOLS_REL_PATHS = [
  'Citro Labs/ego lite/User Data/DevToolsActivePort',
  'Citro Labs/ego/User Data/DevToolsActivePort',
  'Google/Chrome/User Data/DevToolsActivePort',
  'Google/Chrome SxS/User Data/DevToolsActivePort',
  'Chromium/User Data/DevToolsActivePort',
  'Microsoft/Edge/User Data/DevToolsActivePort',
  'Microsoft/Edge Beta/User Data/DevToolsActivePort',
  'Microsoft/Edge Dev/User Data/DevToolsActivePort',
  'Microsoft/Edge SxS/User Data/DevToolsActivePort',
  'BraveSoftware/Brave-Browser/User Data/DevToolsActivePort',
];
function getWslLocalAppDataDirs(): string[] {
  const dirs: string[] = [];
  const envLocal = process.env.LOCALAPPDATA;
  if (envLocal) {
    if (envLocal.startsWith('/')) dirs.push(envLocal);
    else {
      const m = envLocal.match(/^([A-Za-z]):[/\\](.*)/);
      if (m)
        dirs.push(
          '/mnt/' + m[1].toLowerCase() + '/' + m[2].replaceAll('\\', '/'),
        );
    }
  }
  try {
    for (const drive of ['c', 'd', 'e']) {
      const root = '/mnt/' + drive + '/Users';
      if (!fs.existsSync(root)) continue;
      for (const entry of fs.readdirSync(root)) {
        if (
          [
            'Default',
            'Default User',
            'All Users',
            'Public',
            'desktop.ini',
          ].includes(entry)
        )
          continue;
        const c = path.join(root, entry, 'AppData', 'Local');
        if (fs.existsSync(c) && !dirs.includes(c)) dirs.push(c);
      }
    }
  } catch {
    // Ignore inaccessible WSL mounts.
  }
  return dirs;
}
export function getDevToolsActivePortPaths(userDataDir?: string): string[] {
  if (userDataDir) return [path.join(userDataDir, 'DevToolsActivePort')];
  const home = os.homedir(),
    local = process.env.LOCALAPPDATA || '';
  if (os.platform() === 'darwin')
    return [
      path.join(
        home,
        'Library/Application Support/Citro Labs/ego lite/User Data/DevToolsActivePort',
      ),
      path.join(
        home,
        'Library/Application Support/Citro Labs/ego/User Data/DevToolsActivePort',
      ),
      path.join(
        home,
        'Library/Application Support/Google/Chrome/DevToolsActivePort',
      ),
      path.join(
        home,
        'Library/Application Support/Google/Chrome Canary/DevToolsActivePort',
      ),
      path.join(
        home,
        'Library/Application Support/Chromium/DevToolsActivePort',
      ),
      path.join(
        home,
        'Library/Application Support/Microsoft Edge/DevToolsActivePort',
      ),
    ];
  if (os.platform() === 'linux') {
    const paths = [
      path.join(home, '.config/citro-labs/ego-lite/DevToolsActivePort'),
      path.join(home, '.config/citro-labs/ego/DevToolsActivePort'),
      path.join(home, '.config/google-chrome/DevToolsActivePort'),
      path.join(home, '.config/chromium/DevToolsActivePort'),
      path.join(home, '.config/microsoft-edge/DevToolsActivePort'),
    ];
    for (const d of getWslLocalAppDataDirs())
      for (const r of WINDOWS_DEVTOOLS_REL_PATHS) paths.push(path.join(d, r));
    return paths;
  }
  return os.platform() === 'win32'
    ? WINDOWS_DEVTOOLS_REL_PATHS.map(r => path.join(local, r))
    : [];
}
interface ActivePortRecord {
  port: number;
  wsPath: string;
}
function readRecords(userDataDir?: string): ActivePortRecord[] {
  const records: ActivePortRecord[] = [];
  for (const f of getDevToolsActivePortPaths(userDataDir))
    try {
      const l = fs.readFileSync(f, 'utf8').trim().split('\n').filter(Boolean);
      const port = Number.parseInt(l[0] || '', 10),
        wsPath = (l[1] || '').trim();
      if (port > 0 && port < 65536 && wsPath.startsWith('/'))
        records.push({port, wsPath});
    } catch {
      // Ignore inaccessible WSL mounts.
    }
  return records;
}
async function findLiveRecord(
  userDataDir?: string,
  expectedPort?: number,
): Promise<ActivePortRecord | null> {
  for (const r of readRecords(userDataDir)) {
    if (expectedPort && r.port !== expectedPort) continue;
    if (await checkPort(r.port)) return r;
    logger.debug('rejected unreachable DevToolsActivePort');
  }
  return null;
}
export interface BrowserEndpointInput {
  wsEndpoint?: string;
  browserURL?: string;
  remoteDebuggingUrl?: string;
  autoConnect?: boolean;
  userDataDir?: string;
  candidates?: readonly string[];
}
export interface BrowserVersionInfo {
  webSocketDebuggerUrl?: string;
  Browser?: string;
  'Protocol-Version'?: string;
}
export type BrowserEndpointTarget =
  | {
      readonly source: 'explicit-ws';
      readonly endpoint: string;
      readonly wsEndpoint: string;
    }
  | {
      readonly source: 'http-version';
      readonly endpoint: string;
      readonly wsEndpoint: string;
      readonly browserURL: string;
      readonly versionInfo: BrowserVersionInfo;
    }
  | {
      readonly source: 'devtools-active-port';
      readonly endpoint: string;
      readonly wsEndpoint: string;
      readonly browserURL: string;
    }
  | {
      readonly source: 'browser-url-fallback';
      readonly endpoint: string;
      readonly browserURL: string;
    };
export interface BrowserEndpointDeps {
  fetchImpl?: typeof fetch;
  probeTimeoutMs?: number;
}
function normalizeUrl(value?: string): string | undefined {
  if (!value?.trim()) return undefined;
  const v = value.trim();
  const normalized = (
    /^(?:https?|wss?):\/\//i.test(v) ? v : 'http://' + v
  ).replace(/\/$/, '');
  try {
    new URL(normalized);
    return normalized;
  } catch {
    return undefined;
  }
}
function normalizeWsEndpoint(value: string): string | undefined {
  const trimmed = value.trim().replace(/\/$/, '');
  const endpoint = /^https?:\/\//i.test(trimmed)
    ? trimmed.replace(/^http/i, 'ws')
    : /^wss?:\/\//i.test(trimmed)
      ? trimmed
      : 'ws://' + trimmed;
  try {
    const parsed = new URL(endpoint);
    return parsed.protocol === 'ws:' || parsed.protocol === 'wss:'
      ? endpoint
      : undefined;
  } catch {
    return undefined;
  }
}
async function fetchVersion(
  url: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<{status: number; info?: BrowserVersionInfo} | null> {
  try {
    const r = await fetchImpl(url + '/json/version', {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!r.ok) return {status: r.status};
    return {status: r.status, info: (await r.json()) as BrowserVersionInfo};
  } catch {
    return null;
  }
}
const wsFor = (r: ActivePortRecord) => 'ws://127.0.0.1:' + r.port + r.wsPath;
export async function resolveBrowserEndpoint(
  input: BrowserEndpointInput,
  deps: BrowserEndpointDeps = {},
): Promise<BrowserEndpointTarget | undefined> {
  const fetchImpl = deps.fetchImpl ?? fetch,
    timeout = deps.probeTimeoutMs ?? 2000;
  if (input.wsEndpoint) {
    const endpoint = normalizeWsEndpoint(input.wsEndpoint);
    if (!endpoint) return undefined;
    return {source: 'explicit-ws', endpoint, wsEndpoint: endpoint};
  }
  for (const candidate of input.candidates ?? []) {
    const browserURL = normalizeUrl(candidate);
    if (!browserURL) continue;
    const r = await fetchVersion(browserURL, fetchImpl, timeout);
    if (r?.info?.webSocketDebuggerUrl)
      return {
        source: 'http-version',
        endpoint: r.info.webSocketDebuggerUrl,
        wsEndpoint: r.info.webSocketDebuggerUrl,
        browserURL,
        versionInfo: r.info,
      };
  }
  if (input.autoConnect) {
    let record = await findLiveRecord(input.userDataDir);
    if (!record)
      for (const port of [9222, 9229, 9333])
        if (await checkPort(port)) {
          record = {port, wsPath: ''};
          break;
        }
    if (record) {
      const browserURL = 'http://127.0.0.1:' + record.port;
      const r = await fetchVersion(browserURL, fetchImpl, timeout);
      if (r?.info?.webSocketDebuggerUrl)
        return {
          source: 'http-version',
          endpoint: r.info.webSocketDebuggerUrl,
          wsEndpoint: r.info.webSocketDebuggerUrl,
          browserURL,
          versionInfo: r.info,
        };
      if (record.wsPath) {
        const wsEndpoint = wsFor(record);
        return {
          source: 'devtools-active-port',
          endpoint: wsEndpoint,
          wsEndpoint,
          browserURL,
        };
      }
      return {source: 'browser-url-fallback', endpoint: browserURL, browserURL};
    }
  }
  const browserURL = normalizeUrl(input.browserURL ?? input.remoteDebuggingUrl);
  if (!browserURL) return undefined;
  if (/^wss?:\/\//i.test(browserURL))
    return {
      source: 'explicit-ws',
      endpoint: browserURL,
      wsEndpoint: browserURL,
    };
  const port = Number(new URL(browserURL).port || 9222),
    explicit = port > 0 && port !== 9222;
  const result = await fetchVersion(browserURL, fetchImpl, timeout);
  if (result?.info?.webSocketDebuggerUrl)
    return {
      source: 'http-version',
      endpoint: result.info.webSocketDebuggerUrl,
      wsEndpoint: result.info.webSocketDebuggerUrl,
      browserURL,
      versionInfo: result.info,
    };
  const exact = await findLiveRecord(input.userDataDir, port);
  if (exact) {
    const wsEndpoint = wsFor(exact);
    return {
      source: 'devtools-active-port',
      endpoint: wsEndpoint,
      wsEndpoint,
      browserURL,
    };
  }
  if (result === null && !explicit) {
    const active = await findLiveRecord(input.userDataDir);
    if (active) {
      const wsEndpoint = wsFor(active);
      return {
        source: 'devtools-active-port',
        endpoint: wsEndpoint,
        wsEndpoint,
        browserURL: 'http://127.0.0.1:' + active.port,
      };
    }
  }
  return {source: 'browser-url-fallback', endpoint: browserURL, browserURL};
}
export async function discoverChromeDebugPort(options?: {
  userDataDir?: string;
}): Promise<{port: number; wsPath?: string} | null> {
  const r = await findLiveRecord(options?.userDataDir);
  if (r) return r;
  for (const port of [9222, 9229, 9333])
    if (await checkPort(port)) return {port};
  return null;
}
