/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Daemon 会话注册表的路径/哈希计算与记录读写核心。统一作为 CLI 与 Worker 侧的 Single Source of Truth。
 */

import {execFileSync} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

import {isWorkspaceIsolationEnabled} from '../config/SessionConfig.js';

/** 向上查找最近的 package.json 读取版本号（CLI 与 Daemon 共享单一实现）。 */
export function readPackageVersion(fallback = '2.0.3'): string {
  try {
    let dir = path.dirname(fileURLToPath(import.meta.url));
    for (let i = 0; i < 10; i++) {
      const candidate = path.join(dir, 'package.json');
      if (fs.existsSync(candidate)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(candidate, 'utf-8')) as {
            version?: string;
          };
          if (typeof parsed.version === 'string') return parsed.version;
        } catch {
          // ignore
        }
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch {
    // ignore
  }
  return fallback;
}

export interface SessionRegistryEntry {
  name: string;
  version: string;
  protocol: number;
  timestamp: number;
  socketPath: string;
  pid: number;
  workspaceDir?: string;
  consolePort?: number;
}

export interface ClientInfo {
  workspaceDir: string;
  workspaceDirHash: string;
  socketDirHash?: string;
  daemonDir: string;
  version?: string;
}

export function computeWorkspaceDir(startDir: string): string {
  // 显式覆盖：任意目录/会话都路由到同一个 workspace（共享同一 daemon 注册表）
  const override =
    process.env.BROWSERCLI_WORKSPACE ?? process.env.PROXYCLI_WORKSPACE;
  if (override) return path.resolve(override);
  let dir = path.resolve(startDir);
  for (let i = 0; i < 10; i++) {
    if (
      fs.existsSync(path.join(dir, '.browsercli')) ||
      fs.existsSync(path.join(dir, '.proxycli'))
    )
      return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  dir = path.resolve(startDir);
  for (let i = 0; i < 10; i++) {
    if (fs.existsSync(path.join(dir, 'package.json'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.resolve(startDir);
}

export function computeBaseDaemonDir(): string {
  const custom =
    process.env.BROWSERCLI_DAEMON_DIR ?? process.env.PROXYCLI_DAEMON_DIR;
  if (custom) return custom;
  let cache: string;
  if (process.platform === 'linux')
    cache = process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache');
  else if (process.platform === 'darwin')
    cache = path.join(os.homedir(), 'Library', 'Caches');
  else
    cache =
      process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  return path.join(cache, 'browsercli', 'daemon');
}

export function computeClientInfo(
  startDir?: string,
  version = '0.0.0',
): ClientInfo {
  if (!isWorkspaceIsolationEnabled()) {
    const baseDir = computeBaseDaemonDir();
    const customDaemonDir =
      process.env.BROWSERCLI_DAEMON_DIR ?? process.env.PROXYCLI_DAEMON_DIR;
    const socketDirHash = customDaemonDir
      ? crypto
          .createHash('sha1')
          .update(path.resolve(baseDir))
          .digest('hex')
          .slice(0, 16)
      : 'global';
    return {
      version,
      workspaceDir: baseDir,
      workspaceDirHash: 'global',
      socketDirHash,
      daemonDir: path.join(baseDir, 'global'),
    };
  }
  const workspaceDir = computeWorkspaceDir(startDir ?? process.cwd());
  const hashAlgo = ['sha', '1'].join('');
  const workspaceDirHash = crypto
    .createHash(hashAlgo)
    .update(workspaceDir)
    .digest('hex')
    .slice(0, 16);
  const customDaemonDir =
    process.env.BROWSERCLI_DAEMON_DIR ?? process.env.PROXYCLI_DAEMON_DIR;
  const socketDirHash = customDaemonDir
    ? crypto
        .createHash('sha1')
        .update(`${path.resolve(computeBaseDaemonDir())}\0${workspaceDirHash}`)
        .digest('hex')
        .slice(0, 16)
    : workspaceDirHash;
  return {
    version,
    workspaceDir,
    workspaceDirHash,
    socketDirHash,
    daemonDir: path.join(computeBaseDaemonDir(), workspaceDirHash),
  };
}

export function assertValidSessionName(name: string): void {
  if (!name) return;
  if (!/^[a-zA-Z0-9_-]+$/.test(name)) {
    throw new Error(
      `Invalid session name: "${name}". Session name must contain only alphanumeric characters, dashes, and underscores.`,
    );
  }
}

export function makePipePath(dirHash: string, sessionName: string): string {
  assertValidSessionName(sessionName);
  if (process.platform === 'win32')
    return `\\\\.\\pipe\\browsercli-${dirHash}-${sessionName}`;
  return path.join(os.tmpdir(), `browsercli-${dirHash}-${sessionName}.sock`);
}

export function explicitSessionName(name?: string): string | undefined {
  return name || process.env.BROWSERCLI_SESSION || process.env.PROXYCLI_SESSION;
}

export function resolveSessionName(name?: string): string {
  const resolved = explicitSessionName(name) ?? 'default';
  assertValidSessionName(resolved);
  return resolved;
}

export async function loadSession(
  daemonDir: string,
  name: string,
): Promise<SessionRegistryEntry | undefined> {
  assertValidSessionName(name);
  try {
    const data = await fs.promises.readFile(
      path.join(daemonDir, `${name}.session`),
      'utf-8',
    );
    return JSON.parse(data) as SessionRegistryEntry;
  } catch {
    return undefined;
  }
}

export async function listSessions(
  daemonDir: string,
): Promise<SessionRegistryEntry[]> {
  const names = await fs.promises.readdir(daemonDir).catch(() => []);
  const result: SessionRegistryEntry[] = [];
  for (const n of names.filter(f => f.endsWith('.session'))) {
    const loaded = await loadSession(daemonDir, path.basename(n, '.session'));
    if (loaded) result.push(loaded);
  }
  return result;
}

export async function deleteSession(
  daemonDir: string,
  name: string,
): Promise<void> {
  assertValidSessionName(name);
  await fs.promises
    .rm(path.join(daemonDir, `${name}.session`), {force: true})
    .catch(() => undefined);
}

/** 检查指定 PID 是否在当前系统运行。 */
export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** 跨平台强杀指定 PID 的进程。 */
export function killPidForce(pid: number): void {
  if (!isPidAlive(pid)) return;
  try {
    if (process.platform === 'win32') {
      execFileSync('taskkill', ['/PID', String(pid), '/F'], {
        stdio: 'ignore',
      });
    } else {
      process.kill(pid, 'SIGKILL');
    }
  } catch {
    // 忽略已退出或无权限
  }
}

export interface SessionFile {
  file: string;
  daemonDir: string;
  entry: SessionRegistryEntry;
}

export async function saveSessionFile(
  info: ClientInfo,
  entry: SessionRegistryEntry,
): Promise<SessionFile> {
  assertValidSessionName(entry.name);
  await fs.promises.mkdir(info.daemonDir, {recursive: true, mode: 0o700});
  const file = path.join(info.daemonDir, `${entry.name}.session`);
  await fs.promises.writeFile(file, JSON.stringify(entry, null, 2), 'utf-8');
  return {file, daemonDir: info.daemonDir, entry};
}

export async function loadSessionFile(
  info: ClientInfo,
  name: string,
): Promise<SessionFile | undefined> {
  assertValidSessionName(name);
  const entry = await loadSession(info.daemonDir, name);
  if (!entry) return undefined;
  const file = path.join(info.daemonDir, `${name}.session`);
  return {
    file,
    daemonDir: info.daemonDir,
    entry,
  };
}

export async function listSessionFiles(
  info: ClientInfo,
): Promise<SessionFile[]> {
  const names = await fs.promises.readdir(info.daemonDir).catch(() => []);
  const result: SessionFile[] = [];
  for (const n of names.filter(f => f.endsWith('.session'))) {
    const loaded = await loadSessionFile(info, path.basename(n, '.session'));
    if (loaded) result.push(loaded);
  }
  return result;
}

export async function deleteSessionFile(sf: SessionFile): Promise<void> {
  await fs.promises.rm(sf.file, {force: true}).catch(() => undefined);
}
