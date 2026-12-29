/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';

import type {IsolatedWorkspace} from './envIsolation.js';

export interface CliRunOptions {
  stdin?: string;
  envOverrides?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  cwd?: string;
  omitSession?: boolean;
}

export interface CliRunResult {
  status: number;
  stdout: string;
  stderr: string;
  json: unknown;
}

export interface WatchRunResult extends CliRunResult {
  events: Array<Record<string, unknown>>;
}

export function buildCliEnv(
  envCtx: IsolatedWorkspace,
  envOverrides?: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {...envCtx.env};
  if (envOverrides) {
    for (const [k, v] of Object.entries(envOverrides)) {
      if (v === undefined) {
        delete env[k];
      } else {
        env[k] = v;
      }
    }
  }
  return env;
}

function hasSessionFlag(args: readonly string[]): boolean {
  for (const arg of args) {
    if (
      arg === '-s' ||
      arg === '--session' ||
      arg.startsWith('-s=') ||
      arg.startsWith('--session=')
    ) {
      return true;
    }
  }
  return false;
}

function tryParseJson(text: string): unknown {
  const trimmed = text.trim();
  if (
    (!trimmed.startsWith('{') && !trimmed.startsWith('[')) ||
    trimmed.length === 0
  ) {
    return undefined;
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}

export async function runCli(
  args: string[],
  envCtx: IsolatedWorkspace,
  opts?: CliRunOptions,
): Promise<CliRunResult> {
  const finalArgs =
    opts?.omitSession || hasSessionFlag(args)
      ? [...args]
      : ['-s', envCtx.sessionName, ...args];
  const env = buildCliEnv(envCtx, opts?.envOverrides);
  const timeoutMs = opts?.timeoutMs ?? 60_000;

  return await new Promise<CliRunResult>((resolve, reject) => {
    const child = spawn(process.execPath, [envCtx.cliBin, ...finalArgs], {
      cwd: opts?.cwd ?? envCtx.workspaceDir,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      reject(
        new Error(
          `CLI command timed out after ${timeoutMs}ms: browsercli ${finalArgs.join(' ')}`,
        ),
      );
    }, timeoutMs);

    child.stdout.on('data', (chunk: Buffer) => {
      stdoutChunks.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderrChunks.push(chunk);
    });

    child.on('error', err => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });

    child.on('close', code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stdout = Buffer.concat(stdoutChunks).toString('utf-8');
      const stderr = Buffer.concat(stderrChunks).toString('utf-8');
      resolve({
        status: code ?? 1,
        stdout,
        stderr,
        json: tryParseJson(stdout),
      });
    });

    if (opts?.stdin !== undefined) {
      child.stdin.write(opts.stdin);
    }
    child.stdin.end();
  });
}

export async function runCliJson(
  args: string[],
  envCtx: IsolatedWorkspace,
  opts?: CliRunOptions,
): Promise<CliRunResult> {
  const hasJsonOrFormat = args.some(
    a =>
      a === '--json' ||
      a === '--output-format' ||
      a.startsWith('--output-format='),
  );
  const finalArgs = hasJsonOrFormat ? [...args] : [...args, '--json'];
  const res = await runCli(finalArgs, envCtx, opts);
  assert.equal(
    res.status,
    0,
    `Expected exit 0 for "browsercli ${finalArgs.join(' ')}", got ${res.status}.\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`,
  );
  assert.notEqual(
    res.json,
    undefined,
    `Expected valid JSON stdout for "browsercli ${finalArgs.join(' ')}".\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`,
  );
  return res;
}

export async function spawnCliWatch(
  args: string[],
  envCtx: IsolatedWorkspace,
  opts?: CliRunOptions,
): Promise<WatchRunResult> {
  const hasWatch = args.includes('--watch');
  const watchArgs = hasWatch ? [...args] : [...args, '--watch'];
  const finalArgs =
    opts?.omitSession || hasSessionFlag(watchArgs)
      ? watchArgs
      : ['-s', envCtx.sessionName, ...watchArgs];
  const env = buildCliEnv(envCtx, opts?.envOverrides);
  const timeoutMs = opts?.timeoutMs ?? 60_000;

  return await new Promise<WatchRunResult>((resolve, reject) => {
    const child = spawn(process.execPath, [envCtx.cliBin, ...finalArgs], {
      cwd: opts?.cwd ?? envCtx.workspaceDir,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      reject(
        new Error(
          `CLI --watch command timed out after ${timeoutMs}ms: browsercli ${finalArgs.join(' ')}`,
        ),
      );
    }, timeoutMs);

    child.stdout.on('data', (chunk: Buffer) => {
      stdoutChunks.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderrChunks.push(chunk);
    });

    child.on('error', err => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });

    child.on('close', code => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stdout = Buffer.concat(stdoutChunks).toString('utf-8');
      const stderr = Buffer.concat(stderrChunks).toString('utf-8');
      const events: Array<Record<string, unknown>> = [];
      const nonStreamLines: string[] = [];
      for (const line of stdout.split(/\r?\n/)) {
        if (line.startsWith('[stream] ')) {
          const payload = tryParseJson(line.slice('[stream] '.length));
          if (
            payload &&
            typeof payload === 'object' &&
            !Array.isArray(payload)
          ) {
            events.push(payload as Record<string, unknown>);
          }
        } else {
          nonStreamLines.push(line);
        }
      }
      resolve({
        status: code ?? 1,
        stdout,
        stderr,
        events,
        json: tryParseJson(nonStreamLines.join('\n')),
      });
    });

    if (opts?.stdin !== undefined) {
      child.stdin.write(opts.stdin);
    }
    child.stdin.end();
  });
}
