/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import net from 'node:net';

export const PROTOCOL_VERSION = 1;

export interface IpcErrorPayload {
  code: string;
  message: string;
  details?: unknown;
}

export interface IpcEventMessage {
  type?: string;
  channel?: string;
  payload?: unknown;
  ts?: number;
  [key: string]: unknown;
}

export interface IpcClient {
  call: <T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs?: number,
  ) => Promise<T>;
  subscribe: (
    channels: string[],
    handler: (event: IpcEventMessage) => void,
  ) => Promise<{subscribed: string[]}>;
  close: () => void;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export class IpcRpcError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'IpcRpcError';
  }
}

export async function connectIpc(
  socketPath: string,
  connectTimeoutMs = 5000,
): Promise<IpcClient> {
  const socket = net.connect(socketPath);

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.destroy();
      reject(
        new Error(
          `IPC connect timed out (${connectTimeoutMs}ms): ${socketPath}`,
        ),
      );
    }, connectTimeoutMs);

    socket.once('connect', () => {
      clearTimeout(timer);
      resolve();
    });
    socket.once('error', err => {
      clearTimeout(timer);
      reject(err);
    });
  });

  socket.setTimeout(0);

  let nextId = 1;
  let closed = false;
  let buffer = '';
  const pending = new Map<number, PendingRpc>();
  const eventHandlers = new Set<(event: IpcEventMessage) => void>();

  const failAllPending = (reason: string): void => {
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
      pending.delete(id);
    }
  };

  const handleLine = (line: string): void => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return;
    }

    if (typeof parsed.id === 'number') {
      const entry = pending.get(parsed.id);
      if (!entry) return;
      pending.delete(parsed.id);
      clearTimeout(entry.timer);
      if (parsed.error && typeof parsed.error === 'object') {
        const errObj = parsed.error as IpcErrorPayload;
        entry.reject(
          new IpcRpcError(
            errObj.code ?? 'INTERNAL',
            errObj.message ?? 'IPC error',
            errObj.details,
          ),
        );
      } else {
        entry.resolve(parsed.result);
      }
      return;
    }

    const evt = parsed as IpcEventMessage;
    for (const handler of eventHandlers) {
      handler(evt);
    }
  };

  socket.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf-8');
    let idx = buffer.indexOf('\n');
    while (idx !== -1) {
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      handleLine(line);
      idx = buffer.indexOf('\n');
    }
  });

  socket.on('close', () => {
    closed = true;
    failAllPending('IPC socket closed');
  });

  socket.on('error', err => {
    closed = true;
    failAllPending(`IPC socket error: ${err.message}`);
  });

  const call = <T = unknown>(
    method: string,
    params?: Record<string, unknown>,
    timeoutMs = 30_000,
  ): Promise<T> => {
    if (closed) {
      return Promise.reject(new Error('IPC connection is closed'));
    }
    const id = nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`IPC RPC "${method}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });

      const frame = JSON.stringify({id, method, ...(params ? {params} : {})});
      socket.write(`${frame}\n`, err => {
        if (!err) return;
        const entry = pending.get(id);
        if (entry) {
          pending.delete(id);
          clearTimeout(entry.timer);
          entry.reject(err);
        }
      });
    });
  };

  const subscribe = async (
    channels: string[],
    handler: (event: IpcEventMessage) => void,
  ): Promise<{subscribed: string[]}> => {
    eventHandlers.add(handler);
    return await call<{subscribed: string[]}>('subscribe', {channels});
  };

  const close = (): void => {
    if (closed) return;
    closed = true;
    eventHandlers.clear();
    failAllPending('IPC client closed');
    socket.destroy();
  };

  return {call, subscribe, close};
}
