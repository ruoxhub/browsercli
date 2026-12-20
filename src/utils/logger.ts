/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import chalk from 'chalk';

import {safeStringify} from './safeJson.js';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
type ConsoleMethod = 'debug' | 'error' | 'info' | 'log' | 'warn';

interface LoggerConsoleState {
  defaultLogFileName: string | null;
  defaultLogHome: string | null;
  defaultLoggingEnabled: boolean;
  fileStream: fs.WriteStream | null;
  installed: boolean;
  original: Record<ConsoleMethod, (...args: unknown[]) => void>;
  writingFromLogger: boolean;
}

const LOGGER_CONSOLE_STATE = Symbol.for('browser.logger.consoleState');
const LEVELS: LogLevel[] = ['debug', 'info', 'warn', 'error'];
const LEVEL_COLORS: Record<LogLevel, (text: string) => string> = {
  debug: chalk.gray,
  info: chalk.blue,
  warn: chalk.yellow,
  error: chalk.red,
};

function getConsoleState(): LoggerConsoleState {
  const g = globalThis as typeof globalThis & {
    [LOGGER_CONSOLE_STATE]?: LoggerConsoleState;
  };
  return (g[LOGGER_CONSOLE_STATE] ??= {
    defaultLogFileName: null,
    defaultLogHome: null,
    defaultLoggingEnabled: false,
    fileStream: null,
    installed: false,
    writingFromLogger: false,
    original: {
      debug: console.debug.bind(console),
      error: console.error.bind(console),
      info: console.info.bind(console),
      log: console.log.bind(console),
      warn: console.warn.bind(console),
    },
  });
}

export const getLogDir = (): string =>
  path.join(os.homedir(), '.browsercli', 'log');

function openLogFile(fileName: string): fs.WriteStream {
  fs.mkdirSync(path.dirname(fileName), {recursive: true});
  const stream = fs.createWriteStream(fileName, {flags: 'a+'});
  stream.on('error', (error: Error) => {
    console.error(`Error when opening/writing to log file: ${error.message}`);
    stream.end();
    process.exit(1);
  });
  return stream;
}

function ensureDefaultFileStream(): fs.WriteStream | null {
  const state = getConsoleState();
  if (state.fileStream) return state.fileStream;
  if (!state.defaultLoggingEnabled) return null;
  const home = os.homedir();
  if (!state.defaultLogFileName || state.defaultLogHome !== home) {
    state.defaultLogHome = home;
    state.defaultLogFileName = path.join(
      getLogDir(),
      `${new Date().toISOString().replace(/[:.]/g, '-')}.log`,
    );
  }
  return (state.fileStream = openLogFile(state.defaultLogFileName));
}

function installConsoleFileBridge(): void {
  const state = getConsoleState();
  if (state.installed) return;
  for (const method of ['debug', 'error', 'info', 'log', 'warn'] as const) {
    console[method] = ((...args: unknown[]) => {
      if (!state.writingFromLogger) {
        const level = method === 'log' ? 'INFO' : method.toUpperCase();
        const text = args
          .map(a => (typeof a === 'string' ? a : safeStringify(a)))
          .join(' ');
        ensureDefaultFileStream()?.write(
          `[${new Date().toISOString()}] [${level}] ${text}\n`,
        );
      }
      state.original[method](...args);
    }) as (typeof console)[typeof method];
  }
  state.installed = true;
}

export class Logger {
  level: LogLevel;
  private fileStream: fs.WriteStream | null = null;
  constructor(level: LogLevel = 'info') {
    this.level = level;
  }

  private emit(
    level: LogLevel,
    message: string,
    args: unknown[],
    colorFn = LEVEL_COLORS[level],
  ): void {
    if (LEVELS.indexOf(level) < LEVELS.indexOf(this.level)) return;
    const formatted = `[${new Date().toISOString()}] [${level.toUpperCase()}] ${message}${args.length > 0 ? ' ' + safeStringify(args) : ''}`;
    const stream = this.fileStream ?? ensureDefaultFileStream();
    stream?.write(`${formatted}\n`);
    if (!this.fileStream && stream) this.fileStream = stream;
    const state = getConsoleState();
    state.writingFromLogger = true;
    try {
      console.error(colorFn(formatted));
    } finally {
      state.writingFromLogger = false;
    }
  }

  debug(message: string, ...args: unknown[]): void {
    this.emit('debug', message, args);
  }
  info(message: string, ...args: unknown[]): void {
    this.emit('info', message, args);
  }
  warn(message: string, ...args: unknown[]): void {
    this.emit('warn', message, args);
  }
  error(message: string, ...args: unknown[]): void {
    this.emit('error', message, args);
  }
  success(message: string, ...args: unknown[]): void {
    this.emit('info', message, args, chalk.green);
  }
  useFileStream(stream: fs.WriteStream): void {
    this.fileStream = stream;
  }

  saveLogsToFile(fileName: string): fs.WriteStream {
    this.fileStream?.end();
    const stream = openLogFile(fileName);
    this.fileStream = stream;
    getConsoleState().fileStream = stream;
    return stream;
  }

  close(): Promise<void> {
    const state = getConsoleState();
    const stream = this.fileStream ?? state.fileStream;
    if (!stream) return Promise.resolve();
    this.fileStream = null;
    if (state.fileStream === stream) state.fileStream = null;
    return new Promise(resolve => stream.end(() => resolve()));
  }

  flush(): Promise<void> {
    const stream = this.fileStream ?? getConsoleState().fileStream;
    return stream
      ? new Promise((res, rej) =>
          stream.write('', err => (err ? rej(err) : res())),
        )
      : Promise.resolve();
  }
}

const envLevel = process.env.LOG_LEVEL as LogLevel | undefined;
export const logger = new Logger(
  envLevel && LEVELS.includes(envLevel) ? envLevel : 'info',
);

if (process.env.NODE_ENV !== 'test') {
  installConsoleFileBridge();
  const state = getConsoleState();
  state.defaultLoggingEnabled = true;
  if (state.fileStream) logger.useFileStream(state.fileStream);
}

export function saveLogsToFile(fileName: string): fs.WriteStream {
  installConsoleFileBridge();
  return logger.saveLogsToFile(fileName);
}
export const flushLogs = (): Promise<void> => logger.flush();
export const closeLogs = (): Promise<void> => logger.close();
