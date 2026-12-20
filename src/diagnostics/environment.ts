/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import {accessSync, constants, existsSync, readFileSync} from 'node:fs';
import path from 'node:path';

import {
  resolveArtifactsTasksDirForPackageRoot,
  resolvePackageRoot,
} from '../utils/projectPaths.js';

export type DiagnosticStatus = 'ok' | 'warn' | 'fail';

export interface DiagnosticCheck {
  name: string;
  status: DiagnosticStatus;
  reason: string;
  fix: string;
  details?: Record<string, unknown>;
}

export interface DiagnosticReport {
  status: DiagnosticStatus;
  summary: string;
  checks: DiagnosticCheck[];
}

function getNodeVersionStatus(version: string): DiagnosticCheck {
  const [major, minor] = version.replace(/^v/, '').split('.').map(Number);
  const ok =
    major > 22 ||
    major === 23 ||
    (major === 22 && minor >= 12) ||
    (major === 20 && minor >= 19) ||
    (major > 20 && major < 22);
  return {
    name: 'node_version',
    status: ok ? 'ok' : 'fail',
    reason: `Detected ${ok ? 'supported' : 'unsupported'} Node version ${version}.`,
    fix: ok
      ? 'No action required.'
      : 'Upgrade to Node 20.19.0+, Node 22.12.0+, or a newer supported release.',
    details: {version},
  };
}

function getBuildOutputStatus(packageRoot: string): DiagnosticCheck {
  let declared: string | undefined;
  try {
    const pkg = JSON.parse(
      readFileSync(path.join(packageRoot, 'package.json'), 'utf-8'),
    ) as {bin?: string | Record<string, string>};
    declared = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.['browsercli'];
  } catch {
    /* fallback */
  }
  const buildEntry = declared
    ? path.resolve(packageRoot, declared)
    : path.join(packageRoot, 'build', 'src', 'cli', 'bin', 'browsercli.js');
  const exists = existsSync(buildEntry);
  return {
    name: 'build_output',
    status: exists ? 'ok' : 'fail',
    reason: exists
      ? `Build entry exists at ${buildEntry}.`
      : `Build entry is missing at ${buildEntry}.`,
    fix: exists
      ? 'No action required.'
      : 'Run `npm run build` before starting.',
    details: {buildEntry},
  };
}

function getArtifactsDirectoryStatus(packageRoot: string): DiagnosticCheck {
  const artifactsDir = resolveArtifactsTasksDirForPackageRoot(packageRoot);
  try {
    accessSync(path.dirname(artifactsDir), constants.W_OK);
    return {
      name: 'artifacts_dir',
      status: 'ok',
      reason: `Artifacts parent directory is writable for ${artifactsDir}.`,
      fix: 'No action required.',
      details: {artifactsDir},
    };
  } catch (error) {
    return {
      name: 'artifacts_dir',
      status: 'warn',
      reason: `Artifacts parent directory is not writable: ${String(error)}.`,
      fix: 'Set BROWSER_ARTIFACTS_DIR to a writable path before running task exports.',
      details: {artifactsDir},
    };
  }
}

export function runEnvironmentDiagnostics(): DiagnosticReport {
  const packageRoot = resolvePackageRoot(import.meta.url);
  const checks: DiagnosticCheck[] = [
    getNodeVersionStatus(process.version),
    getBuildOutputStatus(packageRoot),
    getArtifactsDirectoryStatus(packageRoot),
  ];
  const status: DiagnosticStatus = checks.some(c => c.status === 'fail')
    ? 'fail'
    : checks.some(c => c.status === 'warn')
      ? 'warn'
      : 'ok';
  const counts = {ok: 0, warn: 0, fail: 0};
  for (const c of checks) counts[c.status] += 1;
  return {
    status,
    summary: `Diagnostics completed with status=${status} (ok=${counts.ok}, warn=${counts.warn}, fail=${counts.fail}).`,
    checks,
  };
}
