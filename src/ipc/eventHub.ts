/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * IPC 事件分发中心与协议类型。
 * 管理客户端（CLI / Socket）连接事件订阅与状态广播。
 */

// ==================== Channels ====================

/**
 * 状态类频道：订阅时立即回放最新快照（lastState），后续仅在状态变化时推送。
 */
export type StateChannel = 'worker.status';

/**
 * 流式频道：订阅后只推增量事件，不回放历史。
 */
export type StreamChannel =
  | 'tool.invoke'
  | 'hook.event'
  | 'hook.sample'
  | 'log';

export type Channel = StateChannel | StreamChannel;

export const STATE_CHANNELS: readonly StateChannel[] = ['worker.status'];

const STATE_CHANNEL_SET: ReadonlySet<Channel> = new Set<Channel>(
  STATE_CHANNELS,
);

function isStateChannel(channel: Channel): channel is StateChannel {
  return STATE_CHANNEL_SET.has(channel);
}

const VALID_CHANNELS: ReadonlySet<Channel> = new Set<Channel>([
  ...STATE_CHANNELS,
  'tool.invoke',
  'hook.event',
  'hook.sample',
  'log',
]);

// ==================== Messages ====================

export interface ServerMsgEvent {
  type: 'event';
  channel: Channel;
  ts: number;
  payload: unknown;
}

export interface ServerMsgSnapshot {
  type: 'snapshot';
  channel: StateChannel;
  ts: number;
  payload: unknown;
}

export interface ServerMsgError {
  type: 'error';
  channel?: Channel;
  code: string;
  message: string;
}

export type ServerEventFrame =
  | ServerMsgEvent
  | ServerMsgSnapshot
  | ServerMsgError;

// ==================== Payloads ====================

export interface ToolInvokeEvent {
  traceId: string;
  toolName: string;
  phase: 'end';
  ts: number;
  durationMs?: number;
  success: boolean;
  error?: {code: string; message: string};
}

// ==================== Hub & Sockets ====================

interface Subscription {
  channel: Channel;
  filter?: Record<string, unknown>;
}

type FilterFn = (sub: Subscription, sink: EventSink) => boolean;

export interface EventSink {
  readonly isOpen: boolean;
  emit(frame: ServerEventFrame): void;
}

export class EventHub {
  private readonly subscriptions = new Map<EventSink, Set<Subscription>>();
  private readonly lastState = new Map<StateChannel, unknown>();

  subscribe(
    sink: EventSink,
    channel: Channel,
    filter?: Record<string, unknown>,
  ): void {
    if (!VALID_CHANNELS.has(channel)) {
      this.sendError(sink, 'INVALID_CHANNEL', `未知频道: ${channel}`, channel);
      return;
    }

    let set = this.subscriptions.get(sink);
    if (!set) {
      set = new Set();
      this.subscriptions.set(sink, set);
    }
    set.add({channel, filter});

    if (isStateChannel(channel)) {
      const snapshot = this.lastState.get(channel);
      if (snapshot !== undefined) {
        this.sendMsg(sink, {
          type: 'snapshot',
          channel,
          ts: Date.now(),
          payload: snapshot,
        });
      }
    }
  }

  unsubscribe(sink: EventSink, channel: Channel): void {
    const set = this.subscriptions.get(sink);
    if (!set) return;
    for (const sub of set) {
      if (sub.channel === channel) set.delete(sub);
    }
    if (set.size === 0) this.subscriptions.delete(sink);
  }

  handleDisconnect(sink: EventSink): void {
    this.subscriptions.delete(sink);
  }

  broadcast(channel: Channel, payload: unknown, filterFn?: FilterFn): void {
    if (!VALID_CHANNELS.has(channel)) return;

    if (isStateChannel(channel)) {
      this.lastState.set(channel, payload);
    }

    const msg: ServerEventFrame = {
      type: 'event',
      channel,
      ts: Date.now(),
      payload,
    };

    for (const [sink, subs] of this.subscriptions) {
      if (!sink.isOpen) continue;
      for (const sub of subs) {
        if (sub.channel !== channel) continue;
        if (filterFn && !filterFn(sub, sink)) continue;
        this.sendMsg(sink, msg);
        break;
      }
    }
  }

  updateState(channel: StateChannel, payload: unknown): void {
    this.lastState.set(channel, payload);
  }

  getSubscriberCount(channel: Channel): number {
    let n = 0;
    for (const subs of this.subscriptions.values()) {
      for (const sub of subs) {
        if (sub.channel === channel) {
          n++;
          break;
        }
      }
    }
    return n;
  }

  hasActiveSubscribers(): boolean {
    for (const [sink, subs] of this.subscriptions) {
      if (sink.isOpen && subs.size > 0) {
        return true;
      }
    }
    return false;
  }

  clearState(channel?: StateChannel): void {
    if (channel) this.lastState.delete(channel);
    else this.lastState.clear();
  }

  private sendMsg(sink: EventSink, msg: ServerEventFrame): void {
    if (!sink.isOpen) return;
    try {
      sink.emit(msg);
    } catch {
      // ignore
    }
  }

  private sendError(
    sink: EventSink,
    code: string,
    message: string,
    channel?: Channel,
  ): void {
    this.sendMsg(sink, {
      type: 'error',
      code,
      message,
      ...(channel ? {channel} : {}),
    });
  }
}
