/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */
import {createToolError, ErrorCodes} from '../../utils/errors.js';
import {
  isExtensionRequest,
  sanitizeNetworkHeaders,
} from '../network/NetworkModule.js';
import type {
  GetNetworkRequestParams,
  ListNetworkRequestsParams,
} from '../network/NetworkTypes.js';

export interface WorkerOrigin {
  serviceWorkerId: string;
  runId: number;
  targetId: string;
  versionId?: string;
}
interface ConsoleEvent {
  type: string;
  message: string;
  exception?: boolean;
  stack?: unknown;
  timestamp?: number;
}
interface RequestEvent {
  method: string;
  url: string;
  resourceType: string;
  requestHeaders: Record<string, string>;
  stack?: unknown;
  timestamp?: number;
}
type Message = WorkerOrigin &
  ConsoleEvent & {msgid: number; consoleMessageStableId: number};
type Request = WorkerOrigin &
  RequestEvent & {reqid: number; statusCode?: number; failure?: string};
interface Entry {
  data: Message | Request;
  bytes: number;
  bucket: Set<number>;
  pendingKey?: string;
}
interface PageOptions {
  pageIdx?: number;
  pageSize?: number;
}
function paginate<T>(items: T[], {pageIdx = 0, pageSize}: PageOptions) {
  const start = pageIdx * (pageSize ?? 0);
  return {
    total: items.length,
    pageIdx,
    pageSize,
    items: pageSize ? items.slice(start, start + pageSize) : items,
  };
}

/** One insertion order across the session, independent per-registration limits. */
export class ServiceWorkerHistory {
  private nextId = 1;
  private runId = 0;
  private bytes = 0;
  private readonly entries = new Map<number, Entry>();
  private readonly buckets = new Map<string, Set<number>>();
  private readonly pending = new Map<string, number>();

  constructor(
    private readonly perKind = 1000,
    private readonly maxBytes = 64 * 1024 * 1024,
  ) {}

  nextRunId() {
    return ++this.runId;
  }

  console(origin: WorkerOrigin, event: ConsoleEvent) {
    const msgid = this.nextId++;
    this.append(msgid, {
      ...origin,
      ...event,
      msgid,
      consoleMessageStableId: msgid,
    });
  }
  requestStarted(origin: WorkerOrigin, requestId: string, event: RequestEvent) {
    const reqid = this.nextId++;
    const key = origin.runId + ':' + requestId;
    this.append(reqid, {...origin, ...event, reqid}, key);
  }
  responseReceived(runId: number, requestId: string, statusCode: number) {
    this.updateRequest(runId, requestId, {statusCode});
  }
  requestFinished(
    runId: number,
    requestId: string,
    result?: {statusCode?: number; failure?: string},
  ) {
    if (result) this.updateRequest(runId, requestId, result);
    this.pending.delete(runId + ':' + requestId);
  }
  private updateRequest(
    runId: number,
    requestId: string,
    result: {statusCode?: number; failure?: string},
  ) {
    const key = runId + ':' + requestId;
    const id = this.pending.get(key);
    if (id === undefined) return;
    const entry = this.entries.get(id);
    if (!entry) return;
    Object.assign(entry.data, result);
    const size = Buffer.byteLength(JSON.stringify(entry.data));
    this.bytes += size - entry.bytes;
    entry.bytes = size;
    this.trim();
  }
  private append(id: number, data: Message | Request, pendingKey?: string) {
    const key =
      data.serviceWorkerId + ('msgid' in data ? ':console' : ':network');
    const bucket = this.buckets.get(key) ?? new Set<number>();
    this.buckets.set(key, bucket);
    const bytes = Buffer.byteLength(JSON.stringify(data));
    bucket.add(id);
    this.entries.set(id, {data, bytes, bucket, pendingKey});
    if (pendingKey) this.pending.set(pendingKey, id);
    this.bytes += bytes;
    if (bucket.size > this.perKind) this.evict(bucket.values().next().value);
    this.trim();
  }
  private trim() {
    while (this.bytes > this.maxBytes && this.entries.size)
      this.evict(this.entries.keys().next().value);
  }
  private evict(id: number) {
    const entry = this.entries.get(id);
    if (!entry) return;
    this.entries.delete(id);
    entry.bucket.delete(id);
    this.bytes -= entry.bytes;
    if (entry.pendingKey && this.pending.get(entry.pendingKey) === id)
      this.pending.delete(entry.pendingKey);
  }
  remove(serviceWorkerId: string) {
    for (const kind of ['console', 'network']) {
      const key = serviceWorkerId + ':' + kind;
      for (const id of this.buckets.get(key) ?? []) this.evict(id);
      this.buckets.delete(key);
    }
  }
  // Registration events can arrive after a Target has already emitted messages.
  reassign(from: string, to: string) {
    for (const kind of ['console', 'network']) {
      const source = this.buckets.get(from + ':' + kind);
      if (!source) continue;
      const key = to + ':' + kind;
      const existing = this.buckets.get(key) ?? [];
      const bucket = new Set([...existing, ...source].sort((a, b) => a - b));
      this.buckets.set(key, bucket);
      for (const id of bucket) {
        const entry = this.entries.get(id);
        entry.data.serviceWorkerId = to;
        entry.bucket = bucket;
      }
      while (bucket.size > this.perKind)
        this.evict(bucket.values().next().value);
      this.buckets.delete(from + ':' + kind);
    }
  }
  private lookup(serviceWorkerId: string, id: number) {
    const data = this.entries.get(id)?.data;
    if (data?.serviceWorkerId !== serviceWorkerId)
      throw createToolError(
        ErrorCodes.NOT_FOUND,
        'Service Worker 记录不存在或已过期',
        {serviceWorkerId, id},
      );
    return data;
  }
  message(serviceWorkerId: string, msgid: number) {
    const data = this.lookup(serviceWorkerId, msgid);
    if (!('msgid' in data))
      throw createToolError(ErrorCodes.NOT_FOUND, '无此消息', {msgid});
    return {...data, stackAvailable: Boolean(data.stack)};
  }
  messages(
    serviceWorkerId: string,
    options: PageOptions & {types?: string[]; includeStackTraces?: boolean},
  ) {
    const messages: Array<Message & {stackAvailable: boolean}> = [];
    for (const id of this.buckets.get(serviceWorkerId + ':console') ?? []) {
      const {stack, ...message} = this.message(serviceWorkerId, id);
      if (!options.types?.length || options.types.includes(message.type))
        messages.push(
          options.includeStackTraces ? {...message, stack} : message,
        );
    }
    const {items, ...page} = paginate(messages, options);
    return {serviceWorkerId, ...page, messages: items};
  }
  request(serviceWorkerId: string, options: GetNetworkRequestParams) {
    const {reqid, requestFilePath, responseFilePath, saveTo} = options;
    if (reqid === undefined || requestFilePath || responseFilePath || saveTo)
      throw createToolError(
        ErrorCodes.VALIDATION,
        'Service Worker 查询需要 reqid，历史中未保存请求体或响应体',
      );
    const data = this.lookup(serviceWorkerId, reqid);
    if (!('reqid' in data))
      throw createToolError(ErrorCodes.NOT_FOUND, '无此请求', {reqid});
    return {
      ...data,
      requestHeaders: sanitizeNetworkHeaders(
        data.requestHeaders,
        options.includeSecrets,
      ),
      stackAvailable: Boolean(data.stack),
    };
  }
  requests(serviceWorkerId: string, options: ListNetworkRequestsParams) {
    if (options.waitForRequest || options.includeSignatureEvidence)
      throw createToolError(
        ErrorCodes.VALIDATION,
        'Service Worker 仅支持查询已采集的请求历史',
      );
    const requests: Array<
      Omit<Request, 'requestHeaders' | 'stack'> & {stackAvailable: boolean}
    > = [];
    for (const id of this.buckets.get(serviceWorkerId + ':network') ?? []) {
      const {
        requestHeaders,
        stack: _stack,
        ...request
      } = this.request(serviceWorkerId, {reqid: id});
      if (!options.includeExtensionRequests && isExtensionRequest(request.url))
        continue;
      if (
        options.resourceTypes?.length &&
        !options.resourceTypes.some(t => t === request.resourceType)
      )
        continue;
      if (
        options.urlFilter &&
        !request.url.toLowerCase().includes(options.urlFilter.toLowerCase())
      )
        continue;
      if (
        options.headerFilter &&
        !JSON.stringify(requestHeaders)
          .toLowerCase()
          .includes(options.headerFilter.toLowerCase())
      )
        continue;
      requests.push(request);
    }
    const {items, ...page} = paginate(requests, options);
    return {serviceWorkerId, ...page, requests: items};
  }
}
