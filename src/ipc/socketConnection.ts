/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * NDJSON socket 帧协议。与 browsercli/src/daemonClient.ts 中客户端配对，
 * PROTOCOL_VERSION 两侧必须同步修改。
 */

import fs from 'node:fs';
import net from 'node:net';

import type {ToolRecovery} from '../utils/errors.js';

import type {ServerEventFrame} from './eventHub.js';

export const PROTOCOL_VERSION = 1;
export const GRACEFUL_SHUTDOWN_TIMEOUT_MS = 10_000;

export interface DaemonRequest {
  id: number;
  method: string;
  params?: Record<string, unknown>;
}

export interface DaemonError {
  code: string;
  message: string;
  retryable?: boolean;
  recovery?: ToolRecovery;
  details?: unknown;
}

export interface DaemonResponse {
  id: number;
  result?: unknown;
  error?: DaemonError;
}

export type DaemonMessage =
  | DaemonRequest
  | DaemonResponse
  | Record<string, unknown>;

export class DaemonRpcError extends Error {
  readonly code: string;
  readonly retryable?: boolean;
  readonly recovery?: ToolRecovery;
  readonly details?: unknown;
  constructor(payload: DaemonError) {
    super(`[${payload.code ?? 'UNKNOWN'}] ${payload.message ?? 'daemon 错误'}`);
    this.code = payload.code ?? 'UNKNOWN';
    this.retryable = payload.retryable;
    this.recovery = payload.recovery;
    this.details = payload.details;
  }
}

export interface DaemonPeer {
  readonly isOpen: boolean;
  send(frame: DaemonResponse | ServerEventFrame): Promise<void>;
  close(): void;
  onMessage(handler: (message: DaemonMessage) => void): void;
  onClose(handler: () => void): void;
}

export interface DaemonCloseOptions {
  unlinkSocket?: boolean;
}

export interface DaemonTransport {
  readonly socketPath: string;
  start(onPeer: (peer: DaemonPeer) => void): Promise<void>;
  close(options?: DaemonCloseOptions): Promise<void>;
}

export class SocketConnection implements DaemonPeer {
  get isOpen() {
    return !this.socket.destroyed;
  }
  onMessage(handler: (message: DaemonMessage) => void) {
    this.onmessage = handler;
  }
  onClose(handler: () => void) {
    this.onclose = handler;
  }

  private readonly socket: net.Socket;
  private readonly pendingBuffers: Buffer[] = [];

  onmessage?: (message: DaemonMessage) => void;
  onclose?: () => void;

  constructor(socket: net.Socket) {
    this.socket = socket;
    socket.on('data', buffer => this.onData(buffer));
    socket.on('close', () => this.onclose?.());
    socket.on('error', () => {
      /* close 事件会随后触发；此处保持不抛出，行为对齐 playwright */
    });
  }

  send(message: object): Promise<void> {
    return new Promise((resolve, reject) => {
      this.socket.write(`${JSON.stringify(message)}\n`, err =>
        err ? reject(err) : resolve(),
      );
    });
  }

  close(): void {
    this.socket.destroy();
  }

  private onData(buffer: Buffer): void {
    let end = buffer.indexOf('\n');
    if (end === -1) {
      this.pendingBuffers.push(buffer);
      return;
    }
    this.pendingBuffers.push(buffer.subarray(0, end));
    this.dispatch(Buffer.concat(this.pendingBuffers).toString());
    let start = end + 1;
    end = buffer.indexOf('\n', start);
    while (end !== -1) {
      this.dispatch(buffer.toString(undefined, start, end));
      start = end + 1;
      end = buffer.indexOf('\n', start);
    }
    this.pendingBuffers.length = 0;
    if (start < buffer.length) this.pendingBuffers.push(buffer.subarray(start));
  }

  private dispatch(line: string): void {
    if (!line) return;
    try {
      this.onmessage?.(JSON.parse(line) as DaemonMessage);
    } catch {
      // 非法行直接丢弃：协议双方都是本仓库产物，出现脏数据时静默比崩溃好
    }
  }
}

export function createNetSocketTransport(socketPath: string): DaemonTransport {
  const peers = new Set<DaemonPeer>();
  const server = net.createServer();
  let closed = false;
  return {
    socketPath,
    async start(onPeer) {
      if (process.platform !== 'win32')
        await fs.promises.unlink(socketPath).catch(() => undefined);
      server.on('connection', socket => {
        if (closed) {
          socket.destroy();
          return;
        }
        const peer = new SocketConnection(socket);
        peers.add(peer);
        socket.once('close', () => peers.delete(peer));
        onPeer(peer);
      });
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(socketPath, resolve);
      });
    },
    async close({unlinkSocket = true} = {}) {
      closed = true;
      for (const peer of peers) peer.close();
      // libuv unlinks the bound path on close, even when another daemon replaced it.
      if (process.platform !== 'win32' && !unlinkSocket) {
        server.unref();
        return;
      }
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}
