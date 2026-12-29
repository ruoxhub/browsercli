/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import {execFile} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';

const execFileAsync = promisify(execFile);

let sessionCounter = 0;

export interface IsolatedWorkspace {
  rootDir: string;
  workspaceDir: string;
  configDir: string;
  daemonDir: string;
  artifactsDir: string;
  homeDir: string;
  localAppDataDir: string;
  sessionName: string;
  env: NodeJS.ProcessEnv;
  repoRoot: string;
  cliBin: string;
  daemonEntry: string;
  cleanup: () => Promise<void>;
}

interface SessionMetadata {
  pid?: number;
  name?: string;
}

export function getRepoRoot(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, '../../../..');
}

function sanitizePrefix(prefix: string): string {
  const cleaned = prefix.replace(/[^a-zA-Z0-9_-]/g, '-').replace(/-+/g, '-');
  return cleaned.length > 0 ? cleaned.slice(0, 24) : 'test';
}

function collectSessionEntries(
  daemonDir: string,
): Array<{sessionName: string; pid?: number}> {
  if (!fs.existsSync(daemonDir)) return [];
  const entries: Array<{sessionName: string; pid?: number}> = [];
  const subdirs = fs.readdirSync(daemonDir, {withFileTypes: true});
  for (const dirEntry of subdirs) {
    const fullPath = path.join(daemonDir, dirEntry.name);
    if (dirEntry.isDirectory()) {
      for (const fileEntry of fs.readdirSync(fullPath, {
        withFileTypes: true,
      })) {
        if (!fileEntry.isFile() || !fileEntry.name.endsWith('.session')) {
          continue;
        }
        const sessionName = fileEntry.name.slice(0, -'.session'.length);
        try {
          const parsed = JSON.parse(
            fs.readFileSync(path.join(fullPath, fileEntry.name), 'utf-8'),
          ) as SessionMetadata;
          entries.push({
            sessionName: parsed.name ?? sessionName,
            pid: typeof parsed.pid === 'number' ? parsed.pid : undefined,
          });
        } catch {
          entries.push({sessionName});
        }
      }
    } else if (dirEntry.isFile() && dirEntry.name.endsWith('.session')) {
      const sessionName = dirEntry.name.slice(0, -'.session'.length);
      entries.push({sessionName});
    }
  }
  return entries;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}

async function stopSessionGracefully(
  cliBin: string,
  workspaceDir: string,
  env: NodeJS.ProcessEnv,
  sessionName: string,
): Promise<void> {
  try {
    await execFileAsync(
      process.execPath,
      [cliBin, '-s', sessionName, 'stop', '--json'],
      {
        cwd: workspaceDir,
        env,
        timeout: 8000,
      },
    );
  } catch {
    // Fallback to PID termination below.
  }
}

export function createIsolatedWorkspace(
  prefix: string,
  envOverrides?: NodeJS.ProcessEnv,
): IsolatedWorkspace {
  const repoRoot = getRepoRoot();
  const cliBin = path.join(
    repoRoot,
    'build',
    'src',
    'cli',
    'bin',
    'browsercli.js',
  );
  const daemonEntry = path.join(repoRoot, 'build', 'src', 'index.js');

  const safePrefix = sanitizePrefix(prefix);
  const rootDir = fs.mkdtempSync(
    path.join(os.tmpdir(), `bcli-e2e-${safePrefix}-`),
  );
  const workspaceDir = path.join(rootDir, 'ws');
  const configDir = path.join(rootDir, 'cfg');
  const daemonDir = path.join(rootDir, 'daemon');
  const artifactsDir = path.join(rootDir, 'artifacts');
  const homeDir = path.join(rootDir, 'home');
  const localAppDataDir = path.join(rootDir, 'localappdata');

  fs.mkdirSync(path.join(workspaceDir, '.browsercli'), {recursive: true});
  fs.mkdirSync(configDir, {recursive: true});
  fs.mkdirSync(daemonDir, {recursive: true});
  fs.mkdirSync(artifactsDir, {recursive: true});
  fs.mkdirSync(homeDir, {recursive: true});
  fs.mkdirSync(localAppDataDir, {recursive: true});

  sessionCounter += 1;
  const sessionName = `e2e-${safePrefix}-${process.pid}-${sessionCounter}`;

  const env: NodeJS.ProcessEnv = {...process.env};
  const unsetKeys = [
    'BROWSER_EGO',
    'BROWSER_KEEP_PAGE',
    'BROWSER_EGO_PROFILE',
    'BROWSERCLI_OUTPUT_FORMAT',
    'JS_REVERSE_TOOL_PROFILE',
    'BROWSERCLI_SESSION',
    'PROXYCLI_SESSION',
    'PROXYCLI_ENTRY',
    'PROXYCLI_DAEMON_DIR',
    'PROXYCLI_WORKSPACE',
    'PROXYCLI_ISOLATE_WORKSPACE',
    'BROWSERCLI_ISOLATE_WORKSPACE',
    'BROWSERCLI_CONFIG_PATH',
    'BROWSER_EXECUTABLE_PATH',
    'CHROME_PATH',
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'ALL_PROXY',
    'http_proxy',
    'https_proxy',
    'all_proxy',
  ];
  for (const key of unsetKeys) {
    delete env[key];
  }

  Object.assign(env, {
    BROWSERCLI_ENTRY: daemonEntry,
    BROWSERCLI_NO_CONFIG_DISCOVERY: 'true',
    BROWSERCLI_CONFIG_DIR: configDir,
    BROWSERCLI_DAEMON_DIR: daemonDir,
    BROWSERCLI_WORKSPACE: workspaceDir,
    BROWSER_ARTIFACTS_DIR: artifactsDir,
    HOME: homeDir,
    USERPROFILE: homeDir,
    LOCALAPPDATA: localAppDataDir,
    XDG_CACHE_HOME: path.join(homeDir, '.cache'),
    NO_COLOR: '1',
  });

  if (envOverrides) {
    for (const [k, v] of Object.entries(envOverrides)) {
      if (v === undefined) {
        delete env[k];
      } else {
        env[k] = v;
      }
    }
  }

  let cleaned = false;
  const cleanup = async (): Promise<void> => {
    if (cleaned) return;
    cleaned = true;

    const sessions = collectSessionEntries(daemonDir);
    const seenSessions = new Set<string>();
    for (const s of sessions) {
      if (!seenSessions.has(s.sessionName)) {
        seenSessions.add(s.sessionName);
        await stopSessionGracefully(cliBin, workspaceDir, env, s.sessionName);
      }
    }
    if (!seenSessions.has(sessionName)) {
      await stopSessionGracefully(cliBin, workspaceDir, env, sessionName);
    }

    for (const s of sessions) {
      if (s.pid && isPidAlive(s.pid)) {
        try {
          process.kill(s.pid, 'SIGKILL');
        } catch {
          // Process may have exited concurrently.
        }
      }
    }

    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        fs.rmSync(rootDir, {recursive: true, force: true, maxRetries: 5});
        return;
      } catch {
        await new Promise(resolve => setTimeout(resolve, 150));
      }
    }
  };

  return {
    rootDir,
    workspaceDir,
    configDir,
    daemonDir,
    artifactsDir,
    homeDir,
    localAppDataDir,
    sessionName,
    env,
    repoRoot,
    cliBin,
    daemonEntry,
    cleanup,
  };
}
