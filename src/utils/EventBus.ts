/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

type EventHandler<T> = (payload: T) => void | Promise<void>;
type EventValidators<TMap extends object> = Partial<{
  [K in keyof TMap]: (payload: unknown) => TMap[K];
}>;

export interface EventBusOptions<TMap extends object> {
  validators?: EventValidators<TMap>;
  validateOnEmit?: boolean;
}

export class EventBus<TMap extends object> {
  private handlers = new Map<keyof TMap, Set<EventHandler<unknown>>>();
  private readonly validators: EventValidators<TMap>;
  private readonly validateOnEmit: boolean;

  constructor(options: EventBusOptions<TMap> = {}) {
    this.validators = options.validators ?? {};
    this.validateOnEmit = options.validateOnEmit ?? true;
  }

  on<K extends keyof TMap>(
    event: K,
    handler: EventHandler<TMap[K]>,
  ): () => void {
    let set = this.handlers.get(event);
    if (!set) {
      set = new Set();
      this.handlers.set(event, set);
    }
    set.add(handler as EventHandler<unknown>);
    return () => this.off(event, handler);
  }

  off<K extends keyof TMap>(event: K, handler: EventHandler<TMap[K]>): void {
    this.handlers.get(event)?.delete(handler as EventHandler<unknown>);
  }

  emit<K extends keyof TMap>(event: K, payload: TMap[K]): void {
    const validated = this.validatePayload(event, payload);
    this.handlers.get(event)?.forEach(h => {
      void h(validated);
    });
  }

  async emitAsync<K extends keyof TMap>(
    event: K,
    payload: TMap[K],
  ): Promise<void> {
    const validated = this.validatePayload(event, payload);
    const results = await Promise.allSettled(
      [...(this.handlers.get(event) ?? [])].map(h => h(validated)),
    );
    const rejected = results.find(r => r.status === 'rejected');
    if (rejected?.status === 'rejected') throw rejected.reason;
  }

  private validatePayload<K extends keyof TMap>(
    event: K,
    payload: TMap[K],
  ): TMap[K] {
    if (!this.validateOnEmit) return payload;
    const validator = this.validators[event];
    if (!validator) return payload;
    try {
      return validator(payload);
    } catch (err) {
      throw new Error(
        `Invalid event payload for "${String(event)}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}
