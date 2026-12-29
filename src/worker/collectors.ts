/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  CDPSession,
  ConsoleMessage,
  Page,
  Request,
  WebSocket as PlaywrightWebSocket,
} from 'patchright';

import {PageCollector} from '../modules/collector/PageCollector.js';
import type {
  RequestInitiator,
  WebSocketData,
} from '../modules/network/NetworkTypes.js';
import {isPreflight} from '../modules/network/resourceType.js';
import type {ConsoleMessageEntry} from '../tools/console.js';

// ─── 辅助函数 ────────────────────────────────────────

function safeDetach<T extends Page, K>(
  page: T,
  handlers: WeakMap<T, K>,
  detach: (handler: K) => void,
): void {
  const handler = handlers.get(page);
  if (handler) {
    try {
      detach(handler);
    } catch {
      // Page closed
    }
    handlers.delete(page);
  }
}

/**
 * 把 CDP RemoteObject 取成可序列化的值。
 *
 * console 工具需要对象参数的完整内容（而不仅是 description="Object"），
 * 这里用 Runtime.callFunctionOn + returnByValue 复刻 JSHandle.jsonValue()。
 * 取不到时退回 preview / description，保证不报错。
 */
async function resolveConsoleArgValue(
  client: CDPSession,
  remote: {
    value?: unknown;
    unserializableValue?: string;
    objectId?: string;
    description?: string;
    preview?: unknown;
  },
): Promise<unknown> {
  if (remote.value !== undefined) return remote.value;
  if (remote.unserializableValue !== undefined) {
    return remote.unserializableValue;
  }
  if (remote.objectId) {
    try {
      const res = (await client.send('Runtime.callFunctionOn', {
        objectId: remote.objectId,
        functionDeclaration: 'function() { return this; }',
        returnByValue: true,
        awaitPromise: true,
        silent: true,
      })) as {result?: {value?: unknown}};
      if (res?.result && res.result.value !== undefined) {
        return res.result.value;
      }
    } catch {
      // objectId 已失效或对象不可序列化：退回 preview / description
    }
  }
  return remote.preview ?? remote.description;
}

// ─── 数据类型 ────────────────────────────────────────

interface PreflightResponse {
  status: number;
  statusText: string;
  headers: Record<string, string>;
}

// Chromium emits CORS preflights without a frameId, so Patchright skips them.
// Adapt only the request data needed for page observations and network details.
function preflightRequest(
  page: Page,
  {
    url,
    method,
    headers,
  }: {url: string; method: string; headers: Record<string, string>},
  initiator: RequestInitiator,
) {
  let response: PreflightResponse | undefined;
  const unavailable = async () => {
    throw new Error('Preflight response body is unavailable.');
  };
  const request = {
    url: () => url,
    method: () => method,
    headers: () => headers,
    resourceType: () => 'preflight',
    postData: () => null,
    postDataBuffer: () => Buffer.alloc(0),
    frame: () => page.mainFrame(),
    initiator: () => initiator,
    response: async () => {
      if (!response) return null;
      const info = response;
      return {
        status: () => info.status,
        statusText: () => info.statusText,
        headers: () => info.headers,
        body: unavailable,
        text: unavailable,
      };
    },
  } as unknown as Request;
  return {
    request,
    received: (value: PreflightResponse) => {
      response = value;
    },
  };
}

export interface TrackedRequest {
  stableId: number;
  request: Request;
  initiator?: RequestInitiator;
  emptyBody?: boolean;
}

export interface TrackedConsoleMessage {
  stableId: number;
  message: ConsoleMessage | Error;
}

export type TrackedWebSocketData = WebSocketData & {stableId: number};

// ─── NetworkRequestCollector ──────────────────────────

/**
 * 网络请求收集器
 * 覆盖 splitOnNavigation：保留最后一个导航请求到新段
 */
export class NetworkRequestCollector extends PageCollector<TrackedRequest> {
  private readonly _onRequestHandlers = new WeakMap<
    Page,
    (req: Request) => void
  >();
  private readonly _cdpSessions = new WeakMap<Page, CDPSession>();
  private readonly _cdpRequestListeners = new WeakMap<
    Page,
    (event: any) => void
  >();
  private readonly _lastNavigationRequests = new WeakMap<Page, Request>();

  protected override splitOnNavigation(page: Page): void {
    const navigations = this.storage.get(page);
    if (!navigations) return;

    const requests = navigations[0]!;
    const lastNavRequest = this._lastNavigationRequests.get(page);
    const lastNavIdx = requests.findLastIndex(tracked => {
      const req = tracked.request;
      return (
        req !== lastNavRequest &&
        req.frame() === page.mainFrame() &&
        req.resourceType() === 'document'
      );
    });

    if (lastNavIdx !== -1) {
      this._lastNavigationRequests.set(page, requests[lastNavIdx]!.request);
      const fromCurrentNavigation = requests.splice(lastNavIdx);
      navigations.unshift(fromCurrentNavigation);
    } else {
      this._lastNavigationRequests.delete(page);
      navigations.unshift([]);
    }
    navigations.splice(this.maxNavigationSaved);
  }

  protected attachListeners(page: Page, navigations: TrackedRequest[][]): void {
    const idGenerator = this.idGenerators.get(page)!;
    let networkReady = false;
    const pending = new Map<
      string,
      Array<Pick<TrackedRequest, 'initiator' | 'emptyBody'>>
    >();
    // 两条事件流独立投递。页面事件先到时，后续 CDP 元数据不能留给下一次同 URL 请求。
    const awaitingCdp = new Map<
      string,
      {count: number; single?: WeakRef<TrackedRequest>}
    >();

    const preflights = new Map<string, (response: PreflightResponse) => void>();
    const onRequest = (req: Request): void => {
      const key = `${req.method()}:${req.url()}`;
      const queue = pending.get(key);
      const metadata = queue?.shift();
      if (!queue?.length) pending.delete(key);
      const tracked: TrackedRequest = {
        stableId: idGenerator(),
        request: req,
        ...metadata,
      };
      // Network.enable 完成前的页面请求可能没有 CDP 事件，不能消费后续同 URL 请求的空体证据。
      if (!metadata && networkReady) {
        const waiting = awaitingCdp.get(key);
        if (waiting) {
          waiting.count++;
          // 同键有多个未匹配的请求时，只消费事件，不推断空体。
          waiting.single = undefined;
        } else {
          awaitingCdp.set(key, {count: 1, single: new WeakRef(tracked)});
        }
      }
      (req as any).initiator = () => tracked.initiator;

      navigations[0]!.push(tracked);
    };

    page.on('request', onRequest);
    this._onRequestHandlers.set(page, onRequest);

    page
      .context()
      .newCDPSession(page)
      .then(async client => {
        if (this._onRequestHandlers.get(page) !== onRequest) {
          void client.detach().catch(() => undefined);
          return;
        }
        this._cdpSessions.set(page, client);
        client.on('Network.responseReceived', ({requestId, response}) => {
          preflights.get(requestId)?.(response);
          preflights.delete(requestId);
        });
        client.on('Network.loadingFailed', ({requestId}) =>
          preflights.delete(requestId),
        );
        const MAX_QUEUE_PER_KEY = 50;
        const onCdpRequest = (event: any): void => {
          if (event.request && event.initiator) {
            const initiator = event.initiator as RequestInitiator;
            // 剪裁深层异步调用栈，避免内存随长时间抓包线性膨胀（详见 ADR-0001）
            if (initiator.stack) {
              delete initiator.stack.parent;
            }
            if (
              !event.frameId &&
              initiator.type === 'preflight' &&
              isPreflight(event.request.method, event.request.headers)
            ) {
              const {request, received} = preflightRequest(
                page,
                event.request,
                initiator,
              );
              preflights.set(event.requestId, received);
              navigations[0]!.push({
                stableId: idGenerator(),
                request,
                initiator,
              });
              return;
            }
            if (!networkReady) return;
            const {method, url, hasPostData, postDataEntries, postData} =
              event.request;
            const key = `${method}:${url}`;
            // Patchright 对零字节 POST 与缺失的请求体均返回 null。并发同 URL
            // 的 CDP 事件不能按顺序证明空体，遇到歧义时禁止覆盖用户文件。
            const emptyBody =
              !postData &&
              (postDataEntries?.length
                ? postDataEntries.every(
                    (entry: {bytes?: string}) => entry.bytes === '',
                  )
                : !hasPostData);
            const waiting = awaitingCdp.get(key);
            if (waiting) {
              const tracked = waiting.single?.deref();
              if (tracked) {
                tracked.initiator = initiator;
                tracked.emptyBody = emptyBody;
              }
              if (--waiting.count === 0) awaitingCdp.delete(key);
              return;
            }
            let queue = pending.get(key);
            if (!queue) {
              queue = [];
              pending.set(key, queue);
            }
            if (queue.length && (!emptyBody || !queue[0].emptyBody)) {
              for (const entry of queue) entry.emptyBody = false;
              queue.push({initiator, emptyBody: false});
            } else {
              queue.push({initiator, emptyBody});
            }
            // 防止无匹配请求消费时队列无界增长：
            // 队列满时丢弃最旧的 initiator，极端情况下后续匹配可能取到较新的 initiator（错配）。
            if (queue.length > MAX_QUEUE_PER_KEY) {
              queue.shift();
            }
          }
        };
        client.on('Network.requestWillBeSent', onCdpRequest);
        this._cdpRequestListeners.set(page, onCdpRequest);
        await client.send('Network.enable');
        networkReady = true;
      })
      .catch(() => {
        /* ignore */
      });
  }

  protected detachListeners(page: Page): void {
    safeDetach(page, this._onRequestHandlers, handler =>
      page.off('request', handler),
    );
    const client = this._cdpSessions.get(page);
    if (client) {
      const listener = this._cdpRequestListeners.get(page);
      if (listener) {
        try {
          client.off('Network.requestWillBeSent', listener);
        } catch {
          /* ignore */
        }
        this._cdpRequestListeners.delete(page);
      }
      try {
        client.detach().catch(() => {
          /* ignore */
        });
      } catch {
        /* ignore */
      }
      this._cdpSessions.delete(page);
    }
    this._lastNavigationRequests.delete(page);
  }
}

// ─── ConsoleMessageCollector ──────────────────────────

export class ConsoleMessageCollector extends PageCollector<TrackedConsoleMessage> {
  private readonly _onConsoleHandlers = new WeakMap<
    Page,
    (msg: ConsoleMessage) => void
  >();
  private readonly _onPageErrorHandlers = new WeakMap<
    Page,
    (err: Error) => void
  >();
  private readonly _cdpSessions = new WeakMap<Page, CDPSession>();
  private readonly _enabledPages = new WeakSet<Page>();

  /**
   * 按需激活当前页面的 CDP Console 收集。
   *
   * 遵循 AGENTS.md 协议层反检测分层：启动时不全局 eager-enable Runtime 域，
   * 仅在工具层显式查询（list_console_messages / get_console_message）时懒激活。
   * CDP 会在 Runtime.enable 时自动向该会话补发此前在页面中缓冲的全部 consoleAPICalled 事件。
   */
  async ensureCdpSession(page: Page): Promise<void> {
    if (this._enabledPages.has(page) || page.isClosed()) return;
    this._enabledPages.add(page);

    const navigations = this.storage.get(page);
    if (!navigations) return;
    const idGenerator = this.idGenerators.get(page) ?? (() => Date.now());

    try {
      const client = await page.context().newCDPSession(page);
      this._cdpSessions.set(page, client);

      client.on('Runtime.consoleAPICalled', (event: any) => {
        const text = (event.args ?? [])
          .map((a: any) =>
            a.value !== undefined ? String(a.value) : (a.description ?? ''),
          )
          .join(' ');
        const entry: ConsoleMessageEntry = {
          type: () => event.type,
          location: () => event.stackTrace?.callFrames?.[0],
          text: () => text,
          args: () =>
            (event.args ?? []).map((a: any) => ({
              remoteObject: () => ({
                objectId: a.objectId,
                value: a.value,
                description: a.description,
                preview: a.preview,
              }),
              // 真实 JSHandle 提供的取值入口：没有它，对象参数只能退化成
              // description（"Object"），console 工具拿不到对象内容。
              jsonValue: () => resolveConsoleArgValue(client, a),
            })),
        };
        const currentNav = this.storage.get(page);
        if (currentNav && currentNav[0]) {
          currentNav[0].push({
            stableId: idGenerator(),
            message: entry as unknown as ConsoleMessage,
          });
        }
      });

      client.on('Runtime.exceptionThrown', (event: any) => {
        const desc =
          event.exceptionDetails?.exception?.description ||
          event.exceptionDetails?.text ||
          'Uncaught error';
        const currentNav = this.storage.get(page);
        if (currentNav && currentNav[0]) {
          currentNav[0].push({
            stableId: idGenerator(),
            message: new Error(desc) as unknown as ConsoleMessage,
          });
        }
      });

      await client.send('Runtime.enable');
      // 给事件循环排空 CDP 同步重放的历史消息
      await new Promise(r => setTimeout(r, 60));
    } catch {
      // 忽略 CDP 初始化异常
    }
  }

  protected attachListeners(
    page: Page,
    navigations: TrackedConsoleMessage[][],
  ): void {
    const idGenerator = this.idGenerators.get(page)!;
    const onConsole = (msg: ConsoleMessage): void => {
      navigations[0]!.push({stableId: idGenerator(), message: msg});
    };
    const onPageError = (err: Error): void => {
      navigations[0]!.push({stableId: idGenerator(), message: err});
    };
    page.on('console', onConsole);
    page.on('pageerror', onPageError);
    this._onConsoleHandlers.set(page, onConsole);
    this._onPageErrorHandlers.set(page, onPageError);
  }

  protected detachListeners(page: Page): void {
    safeDetach(page, this._onConsoleHandlers, handler =>
      page.off('console', handler),
    );
    safeDetach(page, this._onPageErrorHandlers, handler =>
      page.off('pageerror', handler),
    );
    const client = this._cdpSessions.get(page);
    if (client) {
      this._cdpSessions.delete(page);
      client.detach().catch(() => undefined);
    }
    this._enabledPages.delete(page);
  }
}

// ─── WebSocketCollector ──────────────────────────────

export class WsCollector extends PageCollector<TrackedWebSocketData> {
  private connectionMaps = new WeakMap<
    Page,
    Map<string, TrackedWebSocketData>
  >();
  private requestIdCounters = new WeakMap<Page, number>();
  private readonly _onWebSocketHandlers = new WeakMap<
    Page,
    (ws: PlaywrightWebSocket) => void
  >();
  private readonly _cdpSessions = new WeakMap<Page, CDPSession>();

  protected override splitOnNavigation(page: Page): void {
    super.splitOnNavigation(page);
    this.connectionMaps.set(page, new Map());
    this.requestIdCounters.set(page, 0);
  }

  protected attachListeners(
    page: Page,
    navigations: TrackedWebSocketData[][],
  ): void {
    const idGenerator = this.idGenerators.get(page)!;
    this.connectionMaps.set(page, new Map());
    this.requestIdCounters.set(page, 0);

    const onWebSocket = (ws: PlaywrightWebSocket): void => {
      const connectionMap = this.connectionMaps.get(page);
      if (!connectionMap) return;

      let counter = this.requestIdCounters.get(page) ?? 0;
      counter++;
      this.requestIdCounters.set(page, counter);
      const requestId = `ws-${counter}-${Date.now()}`;

      const tracked: TrackedWebSocketData = {
        connection: {
          requestId,
          url: ws.url(),
          status: 'open',
          createdAt: Date.now(),
        },
        frames: [],
        stableId: idGenerator(),
      };

      connectionMap.set(requestId, tracked);
      navigations[0]!.push(tracked);

      ws.on('framereceived', data => {
        const payload =
          typeof data.payload === 'string'
            ? data.payload
            : data.payload.toString('base64');
        const opcode = typeof data.payload === 'string' ? 1 : 2;
        tracked.frames.push({
          requestId,
          direction: 'received',
          timestamp: Date.now(),
          opcode,
          payloadData: payload,
        });
      });

      ws.on('framesent', data => {
        const payload =
          typeof data.payload === 'string'
            ? data.payload
            : data.payload.toString('base64');
        const opcode = typeof data.payload === 'string' ? 1 : 2;
        tracked.frames.push({
          requestId,
          direction: 'sent',
          timestamp: Date.now(),
          opcode,
          payloadData: payload,
        });
      });

      ws.on('close', () => {
        tracked.connection.status = 'closed';
        tracked.connection.closedAt = Date.now();
      });
    };

    page.on('websocket', onWebSocket);
    this._onWebSocketHandlers.set(page, onWebSocket);

    // 在 CDP 协议层监听 Network.webSocket*（用于 Patchright 未派发 websocket 事件时的备用通道）
    page
      .context()
      .newCDPSession(page)
      .then(async client => {
        this._cdpSessions.set(page, client);

        const onWsCreated = (event: any): void => {
          const connectionMap = this.connectionMaps.get(page);
          if (!connectionMap) return;
          const reqId = String(event.requestId);
          if (connectionMap.has(reqId)) return;

          let counter = this.requestIdCounters.get(page) ?? 0;
          counter++;
          this.requestIdCounters.set(page, counter);

          const tracked: TrackedWebSocketData = {
            connection: {
              requestId: reqId,
              url: event.url ?? '',
              status: 'open',
              createdAt: Date.now(),
            },
            frames: [],
            stableId: idGenerator(),
          };

          connectionMap.set(reqId, tracked);
          const currentNav = this.storage.get(page);
          if (currentNav && currentNav[0]) {
            currentNav[0].push(tracked);
          }
        };

        const onWsFrame = (
          event: any,
          direction: 'sent' | 'received',
        ): void => {
          const connectionMap = this.connectionMaps.get(page);
          if (!connectionMap) return;
          const reqId = String(event.requestId);
          const tracked = connectionMap.get(reqId);
          if (!tracked) return;

          const response = event.response ?? {};
          const payload =
            typeof response.payloadData === 'string'
              ? response.payloadData
              : String(response.payloadData ?? '');
          const opcode =
            typeof response.opcode === 'number' ? response.opcode : 1;

          tracked.frames.push({
            requestId: reqId,
            direction,
            timestamp: Date.now(),
            opcode,
            payloadData: payload,
          });
        };

        const onWsClosed = (event: any): void => {
          const connectionMap = this.connectionMaps.get(page);
          if (!connectionMap) return;
          const reqId = String(event.requestId);
          const tracked = connectionMap.get(reqId);
          if (tracked) {
            tracked.connection.status = 'closed';
            tracked.connection.closedAt = Date.now();
          }
        };

        client.on('Network.webSocketCreated', onWsCreated);
        client.on('Network.webSocketFrameReceived', e =>
          onWsFrame(e, 'received'),
        );
        client.on('Network.webSocketFrameSent', e => onWsFrame(e, 'sent'));
        client.on('Network.webSocketClosed', onWsClosed);

        await client.send('Network.enable').catch(() => undefined);
      })
      .catch(() => undefined);
  }

  protected detachListeners(page: Page): void {
    safeDetach(page, this._onWebSocketHandlers, handler =>
      page.off('websocket', handler),
    );
    const client = this._cdpSessions.get(page);
    if (client) {
      this._cdpSessions.delete(page);
      client.detach().catch(() => undefined);
    }
    this.connectionMaps.delete(page);
    this.requestIdCounters.delete(page);
  }
}
