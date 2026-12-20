/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {existsSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

export function resolvePackageRoot(moduleUrl: string): string {
  let dir = path.dirname(fileURLToPath(moduleUrl));
  while (true) {
    if (existsSync(path.join(dir, 'package.json'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return process.cwd();
    dir = parent;
  }
}

export function resolveArtifactsTasksDirForPackageRoot(
  packageRoot: string,
): string {
  const explicitDir = process.env.BROWSER_ARTIFACTS_DIR?.trim();
  if (explicitDir) return path.resolve(explicitDir);
  if (existsSync(path.join(packageRoot, '.git')))
    return path.join(packageRoot, 'artifacts', 'tasks');
  const stateHome =
    process.env.XDG_STATE_HOME?.trim() ||
    path.join(os.homedir(), '.local', 'state');
  return path.join(stateHome, 'Browser-CLI', 'artifacts', 'tasks');
}

export function resolveDefaultDebuggerSessionsDir(moduleUrl: string): string {
  return path.join(resolvePackageRoot(moduleUrl), 'debugger-sessions');
}

export function resolveDefaultCodeCacheDir(moduleUrl: string): string {
  return path.join(resolvePackageRoot(moduleUrl), '.cache', 'code');
}

export function resolveDefaultEnvPath(moduleUrl: string): string {
  return path.join(resolvePackageRoot(moduleUrl), '.env');
}
