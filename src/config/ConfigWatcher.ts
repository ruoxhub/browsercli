/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';

const readContent = (filePath: string): string | undefined => {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return undefined;
  }
};

export interface ConfigWatcherOptions {
  debounceMs?: number;
  onError?: (message: string, err: unknown) => void;
  logger?: (message: string) => void;
}

export class ConfigWatcher implements Disposable {
  readonly #configPath: string;
  readonly #onChange: (content: string) => Promise<void>;
  readonly #debounceMs: number;
  readonly #onError: (message: string, err: unknown) => void;
  readonly #logger?: (message: string) => void;
  #watcher?: fs.FSWatcher;
  #timer?: ReturnType<typeof setTimeout>;
  #content?: string;
  #pending = Promise.resolve();
  #disposed = false;

  constructor(
    configPath: string,
    onChange: (content: string) => Promise<void>,
    options: ConfigWatcherOptions = {},
  ) {
    this.#configPath = configPath;
    this.#onChange = onChange;
    this.#debounceMs = options.debounceMs ?? 200;
    this.#onError = options.onError ?? ((msg, err) => console.error(msg, err));
    this.#logger = options.logger;
  }

  get isWatching(): boolean {
    return this.#watcher !== undefined;
  }

  start(): void {
    if (this.#watcher) return;
    this.#disposed = false;
    const realPath = fs.realpathSync(this.#configPath);
    const fileName = path.basename(realPath);
    this.#content = readContent(realPath);

    const scheduleCheck = () => {
      if (this.#disposed) return;
      if (this.#timer !== undefined) clearTimeout(this.#timer);
      this.#timer = setTimeout(() => {
        this.#timer = undefined;
        if (this.#disposed) return;
        const content = readContent(realPath);
        if (content === undefined || content === this.#content) return;
        this.#content = content;
        this.#pending = this.#pending
          .then(() => this.#onChange(content))
          .catch(err =>
            this.#onError(`Failed to apply ${this.#configPath}:`, err),
          );
      }, this.#debounceMs);
      this.#timer.unref?.();
    };

    this.#watcher = fs.watch(
      path.dirname(realPath),
      {persistent: false},
      (_ev, changed) => {
        if (changed !== null && changed !== fileName) return;
        scheduleCheck();
      },
    );
    this.#watcher.on('error', err => {
      this.#onError(
        `Stopped watching ${this.#configPath}: ${err instanceof Error ? err.message : String(err)}`,
        err,
      );
      this.dispose();
    });
    this.#logger?.(`Watching ${realPath} for config changes`);
  }

  dispose(): void {
    this.#disposed = true;
    if (this.#timer !== undefined) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
    this.#watcher?.close();
    this.#watcher = undefined;
  }

  [Symbol.dispose](): void {
    this.dispose();
  }
}
