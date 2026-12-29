/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * NetworkModule — 单页网络领域门面。
 *
 * 每个 `BrowserPage` 懒持有绑定自身的 `NetworkModule` 实例：
 * - 统一收口签名头识别、文本 MIME 判定、请求头脱敏与流量摘要分析；
 * - 流量摘要缓存使用 `WeakMap<WebSocketData, {frameCount, summary}>`，
 *   根治多标签页 `wsid` 碰撞、新帧陈旧与关闭后内存泄漏；
 * - WebSocket 原始帧以强类型伴随字段 `{result, rawFrame?}` / `{result, rawFrames?}` 透传，
 *   避免工具层越过 seam 二次查页或把原始帧泄露进 `structuredContent`；
 * - 不 import `worker/` 或 `tools/`，避免循环依赖。
 */

import {mkdir, readlink, stat, writeFile} from 'node:fs/promises';
import {basename, dirname, isAbsolute, relative, sep} from 'node:path';

import type {HTTPRequest} from '../../third_party/index.js';

import type {
  AnalyzeWebSocketMessagesData,
  AnalyzeWebSocketMessagesParams,
  ClearNetworkRequestsData,
  ClearNetworkRequestsParams,
  GetNetworkRequestData,
  GetNetworkRequestParams,
  GetWebSocketMessageParams,
  GetWebSocketMessagesParams,
  ListNetworkRequestsData,
  ListNetworkRequestsParams,
  ListWebSocketConnectionsData,
  ListWebSocketConnectionsParams,
  NetworkEvidenceCorrelation,
  NetworkMethodResult,
  NetworkPageServices,
  NetworkRequestData,
  TrafficSummary,
  WebSocketData,
  WebSocketFrame,
  WebSocketMessageOutcome,
  WebSocketMessagesOutcome,
} from './NetworkTypes.js';
import {resourceType} from './resourceType.js';
import {analyzeWebSocketFramesV2, decodeWsPayload} from './wsAnalyzer.js';

const DEFAULT_WAIT_TIMEOUT_MS = 5000;
const WAIT_POLL_INTERVAL_MS = 50;
const DEFAULT_GET_BODY_LENGTH = 300;

function allowMissing(error: NodeJS.ErrnoException): undefined {
  if (error.code === 'ENOENT') return undefined;
  throw error;
}

/** 保留相对链接中的 ..，让文件系统先跟随前面的目录链接再回到上级目录。 */
async function linkTarget(file: string): Promise<string | undefined> {
  const target = await readlink(file).catch(allowMissing);
  if (!target || isAbsolute(target)) return target;
  return dirname(file) + sep + target;
}

/** 文件尚未创建时也要识别经目录软链接指向同一位置的路径。 */
async function sameDestination(
  first: string,
  second: string,
): Promise<boolean> {
  if (!relative(first, second)) return true;
  const [left, right] = await Promise.all([
    stat(first, {bigint: true}).catch(allowMissing),
    stat(second, {bigint: true}).catch(allowMissing),
  ]);
  if (left && right) return left.dev === right.dev && left.ino === right.ino;
  if (left || right) return false;
  const [firstTarget, secondTarget] = await Promise.all([
    linkTarget(first),
    linkTarget(second),
  ]);
  if (firstTarget || secondTarget)
    return sameDestination(firstTarget ?? first, secondTarget ?? second);
  if (!basename(first) || basename(first) !== basename(second)) return false;
  return sameDestination(dirname(first), dirname(second));
}

/** Patchright 按 UTF-8 解码 postData()，且上传文件的字节可能从 postDataBuffer() 中缺失。 */
function requestBodyBytes(request: HTTPRequest, emptyBody?: boolean): Buffer {
  const bytes = request.postDataBuffer();
  const headers = request.headers();
  const length = headers['content-length'];
  if (length !== undefined && Number(length) !== (bytes?.length ?? 0)) {
    throw new Error('请求体原始字节不完整，无法保存');
  }
  if (
    length === undefined &&
    /^multipart\//i.test(headers['content-type'] ?? '')
  ) {
    throw new Error('无法核实 multipart 请求体长度，无法保存');
  }
  if (bytes !== null) return bytes;
  if (
    !request.postData() &&
    (emptyBody || length === '0' || ['GET', 'HEAD'].includes(request.method()))
  ) {
    return Buffer.alloc(0);
  }
  throw new Error('请求体原始字节不可用，无法保存');
}

/**
 * 签名相关请求头匹配模式。
 *
 * 匹配 sign / signature / token / auth / nonce / timestamp 关键字（含连字符/下划线分隔），
 * 以及 x-sign 前缀头。用于在网络请求中识别签名相关证据。
 */
export const SIGNATURE_HEADER_PATTERN =
  /(^|[-_])(sign|signature|token|auth|nonce|timestamp)([-_]|$)|x-sign/i;

/**
 * 文本 MIME 片段白名单（刻意用白名单而非黑名单，避免漏掉 wasm / woff / protobuf 等二进制负载）。
 */
export const TEXTUAL_CONTENT_TYPES = ['json', 'text', 'javascript'];

export function isTextualContentType(contentType: string): boolean {
  return TEXTUAL_CONTENT_TYPES.some(token => contentType.includes(token));
}

export const SENSITIVE_NETWORK_HEADERS = new Set([
  'cookie',
  'set-cookie',
  'authorization',
  'proxy-authorization',
]);

export function sanitizeNetworkHeaders(
  headers: Record<string, string>,
  includeSecrets = false,
): Record<string, string> {
  if (includeSecrets) {
    return {...headers};
  }
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (SENSITIVE_NETWORK_HEADERS.has(key.toLowerCase()) && value.length > 0) {
      out[key] =
        `[redacted (${value.length} chars); pass --includeSecrets to inspect]`;
    } else {
      out[key] = value;
    }
  }
  return out;
}

const NO_ACTIVE_PAGE_MESSAGE =
  '当前无活跃页面，请先通过 new_page 或 select_page 创建/选择页面';

export function isExtensionRequest(url: string): boolean {
  return url.startsWith('chrome-extension://');
}

function filterExtensionRequests(
  requests: HTTPRequest[],
  includeExtensionRequests = false,
): HTTPRequest[] {
  return includeExtensionRequests
    ? requests
    : requests.filter(request => !isExtensionRequest(request.url()));
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => {
    setTimeout(resolve, ms);
  });
}

function getRequestHeaders(request: HTTPRequest): Record<string, string> {
  try {
    return request.headers();
  } catch {
    return {};
  }
}

/**
 * 构建签名相关证据关联：扫描请求头中匹配 `SIGNATURE_HEADER_PATTERN` 的字段，
 * 返回每个匹配请求的 reqid、签名指示符、发起者信息与下一步建议。
 */
export function buildEvidenceCorrelations(
  requests: HTTPRequest[],
  page: NetworkPageServices,
): NetworkEvidenceCorrelation[] {
  return requests
    .map((request): NetworkEvidenceCorrelation | null => {
      const reqid = page.getNetworkRequestStableId(request);
      const headers = getRequestHeaders(request);
      const signatureIndicators = Object.keys(headers).filter(key =>
        SIGNATURE_HEADER_PATTERN.test(key),
      );
      if (signatureIndicators.length === 0) {
        return null;
      }

      return {
        reqid,
        signatureIndicators,
        initiator: page.getRequestInitiator(request),
        nextSteps: [
          '调用 get_request_initiator 查看完整调用栈',
          '调用 break_on_xhr 在请求发送前暂停',
          '暂停后调用 get_paused_info 和 evaluate_on_callframe 查看局部变量',
        ],
      };
    })
    .filter((item): item is NetworkEvidenceCorrelation => item !== null);
}

function serializeRequest(
  request: HTTPRequest,
  reqid: number,
): NetworkRequestData {
  return {
    reqid,
    url: request.url(),
    method: request.method(),
    resourceType: resourceType(request),
  };
}

function serializeRequests(
  requests: HTTPRequest[],
  page: NetworkPageServices,
): NetworkRequestData[] {
  return requests.map(request => {
    const reqid = page.getNetworkRequestStableId(request);
    return serializeRequest(request, reqid);
  });
}

function emptyPageData(
  pageIdx: number,
  pageSize: number | undefined,
  targetPageIdx: number,
  targetPageId: string | null,
  extra: Partial<ListNetworkRequestsData> = {},
): ListNetworkRequestsData {
  return {
    requests: [],
    total: 0,
    pageIdx,
    pageSize,
    targetPageIdx,
    targetPageId,
    timedOut: false,
    ...extra,
  };
}

function buildFrameData(
  frames: WebSocketFrame[],
  baseIndex: number,
  showContent: boolean | undefined,
): Array<Record<string, unknown>> {
  return frames.map((frame, i) => {
    if (!showContent) {
      return {index: baseIndex + i};
    }
    return {
      index: baseIndex + i,
      direction: frame.direction,
      timestamp: frame.timestamp,
      opcode: frame.opcode,
      payloadSize: frame.payloadData.length,
      payloadPreview: frame.payloadData.slice(0, 200),
    };
  });
}

/**
 * 单页网络领域门面，由所属 `BrowserPage` 懒创建并持有。
 */
export class NetworkModule {
  private readonly page: NetworkPageServices;
  /** 按连接对象弱引用缓存摘要，并在帧数变化时自动失效重建。 */
  private trafficSummaryCache = new WeakMap<
    WebSocketData,
    {frameCount: number; summary: TrafficSummary}
  >();

  constructor(page: NetworkPageServices) {
    this.page = page;
  }

  /** 页面释放时清空摘要缓存引用。 */
  clearCaches(): void {
    this.trafficSummaryCache = new WeakMap();
  }

  private getOrBuildTrafficSummary(
    ws: WebSocketData,
    wsid: number,
  ): TrafficSummary {
    const cached = this.trafficSummaryCache.get(ws);
    if (cached && cached.frameCount === ws.frames.length) {
      return cached.summary;
    }
    const summary = analyzeWebSocketFramesV2(
      ws.frames,
      wsid,
      ws.connection.url,
    );
    this.trafficSummaryCache.set(ws, {
      frameCount: ws.frames.length,
      summary,
    });
    return summary;
  }

  // ─── Network Requests ──────────────────────────────

  /**
   * 列出网络请求。支持资源类型/URL/请求头过滤、分页、等待匹配请求、签名证据关联。
   */
  async listRequests(
    params: ListNetworkRequestsParams,
    targetPageIdx = 0,
  ): Promise<NetworkMethodResult<ListNetworkRequestsData>> {
    const page = this.page;
    try {
      const resultPageIdx = params.pageIdx ?? 0;
      const pageSize = params.pageSize;
      const includePreserved = params.includePreservedRequests ?? false;
      const targetPageId = page.id;

      const types = new Set<string>(params.resourceTypes);
      const matchesType = (request: HTTPRequest) =>
        !types.size || types.has(resourceType(request));
      if (params.waitForRequest) {
        const matched = await this.waitForMatchingRequest({
          includeExtensionRequests: params.includeExtensionRequests,
          includePreservedRequests: includePreserved,
          waitForRequest: params.waitForRequest,
          matchesType,
          waitTimeoutMs: params.waitTimeoutMs,
        });
        if (!matched) {
          const timeoutMs = params.waitTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
          let timedOutRequests = page.getNetworkRequests(includePreserved);
          timedOutRequests = filterExtensionRequests(
            timedOutRequests,
            params.includeExtensionRequests,
          );
          timedOutRequests = timedOutRequests.filter(
            request =>
              matchesType(request) &&
              request.url().includes(params.waitForRequest!),
          );
          if (params.urlFilter) {
            const filter = params.urlFilter.toLowerCase();
            timedOutRequests = timedOutRequests.filter(request =>
              request.url().toLowerCase().includes(filter),
            );
          }
          const timedOutData = serializeRequests(timedOutRequests, page);

          return {
            success: timedOutData.length > 0,
            message:
              timedOutData.length > 0
                ? `等待请求超时（${timeoutMs}ms），但发现 ${timedOutData.length} 个历史匹配 ${params.waitForRequest} 的请求`
                : `等待请求超时：${timeoutMs}ms 内未发现匹配 ${params.waitForRequest} 的请求`,
            data: {
              ...emptyPageData(
                resultPageIdx,
                pageSize,
                targetPageIdx,
                targetPageId,
              ),
              requests: timedOutData,
              total: timedOutData.length,
              timedOut: true,
              waitedFor: params.waitForRequest,
            },
          };
        }
      }

      let requests = page.getNetworkRequests(includePreserved);
      requests = filterExtensionRequests(
        requests,
        params.includeExtensionRequests,
      );

      if (types.size) requests = requests.filter(matchesType);

      if (params.headerFilter) {
        const keyword = params.headerFilter.toLowerCase();
        requests = requests.filter(request => {
          const headers = getRequestHeaders(request);
          return Object.entries(headers).some(([key, value]) => {
            return `${key}: ${value}`.toLowerCase().includes(keyword);
          });
        });
      }

      if (params.urlFilter) {
        const filter = params.urlFilter.toLowerCase();
        requests = requests.filter(request => {
          return request.url().toLowerCase().includes(filter);
        });
      }

      const allData = serializeRequests(requests, page);
      const total = allData.length;

      let pagedData: NetworkRequestData[];
      if (pageSize) {
        const start = resultPageIdx * pageSize;
        pagedData = allData.slice(start, start + pageSize);
      } else {
        pagedData = allData;
      }

      const data: ListNetworkRequestsData = {
        requests: pagedData,
        total,
        pageIdx: resultPageIdx,
        targetPageIdx,
        targetPageId,
        pageSize,
        timedOut: false,
        ...(params.includeSignatureEvidence
          ? {
              evidenceCorrelations: buildEvidenceCorrelations(requests, page),
            }
          : {}),
      };

      return {
        success: true,
        message: `共 ${total} 个请求，返回 ${pagedData.length} 个`,
        data,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        success: false,
        message:
          message === NO_ACTIVE_PAGE_MESSAGE
            ? message
            : `列出请求失败：${message}`,
        data: emptyPageData(
          params.pageIdx ?? 0,
          params.pageSize,
          targetPageIdx,
          page.id,
        ),
      };
    }
  }

  private async waitForMatchingRequest(options: {
    includeExtensionRequests?: boolean;
    includePreservedRequests: boolean;
    waitForRequest: string;
    matchesType: (request: HTTPRequest) => boolean;
    waitTimeoutMs?: number;
  }): Promise<boolean> {
    const timeoutMs = options.waitTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
    const deadline = Date.now() + timeoutMs;

    while (true) {
      const requests = filterExtensionRequests(
        this.page.getNetworkRequests(options.includePreservedRequests),
        options.includeExtensionRequests,
      );
      const hasMatch = requests.some(
        request =>
          options.matchesType(request) &&
          request.url().includes(options.waitForRequest),
      );
      if (hasMatch) {
        return true;
      }

      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        return false;
      }

      await sleep(Math.min(WAIT_POLL_INTERVAL_MS, remainingMs));
    }
  }

  /**
   * 获取单条网络请求详情（含响应体）。reqid 省略时返回校验错误。
   */
  async getRequest(
    params: GetNetworkRequestParams,
  ): Promise<NetworkMethodResult<GetNetworkRequestData>> {
    const page = this.page;
    const EMPTY = {
      reqid: 0,
      url: '',
      method: '',
      resourceType: '',
      statusCode: 0,
      requestHeaders: {},
      responseHeaders: {},
      isTruncated: false,
      totalBodyLength: 0,
      previewLength: 0,
    } as const;

    try {
      const reqid = params.reqid;
      if (!reqid) {
        return {
          success: false,
          message: '未指定 reqid',
          data: {...EMPTY},
        };
      }

      const networkRequest = page.getNetworkRequestById(reqid);
      const httpResponse = await networkRequest.response().catch(() => null);
      const responseSavePath = params.responseFilePath ?? params.saveTo;

      let requestSavedPath: string | undefined;
      if (params.requestFilePath) {
        if (
          responseSavePath &&
          (await sameDestination(params.requestFilePath, responseSavePath))
        ) {
          throw new Error('请求体与响应体不能保存到同一文件');
        }
        const bytes = requestBodyBytes(
          networkRequest,
          page.hasEmptyRequestBody?.(reqid, networkRequest),
        );
        await mkdir(dirname(params.requestFilePath), {recursive: true});
        await writeFile(params.requestFilePath, bytes);
        requestSavedPath = params.requestFilePath;
      }

      const maxBodyLength = params.maxBodyLength ?? DEFAULT_GET_BODY_LENGTH;
      let responseBody: string | undefined;
      let fullBody: string | undefined;
      let isTruncated = false;
      let totalBodyLength = 0;
      let savedPath: string | undefined;
      if (httpResponse) {
        try {
          const contentType = httpResponse.headers()['content-type'] ?? '';
          if (isTextualContentType(contentType)) {
            fullBody = await httpResponse.text();
            totalBodyLength = fullBody.length;
            if (responseSavePath) {
              if (params.responseFilePath) {
                await mkdir(dirname(responseSavePath), {recursive: true});
              }
              await writeFile(responseSavePath, fullBody, 'utf-8');
              savedPath = responseSavePath;
            } else if (params.fullBody) {
              responseBody = fullBody;
            } else if (fullBody.length > maxBodyLength) {
              isTruncated = true;
              responseBody =
                fullBody.slice(0, maxBodyLength) + '\n... [truncated]';
            } else {
              responseBody = fullBody;
            }
          } else if (responseSavePath) {
            const rawBody = await httpResponse.body();
            totalBodyLength = rawBody.length;
            if (params.responseFilePath) {
              await mkdir(dirname(responseSavePath), {recursive: true});
            }
            await writeFile(responseSavePath, rawBody);
            savedPath = responseSavePath;
          }
        } catch (error) {
          if (responseSavePath) {
            return {
              success: false,
              message: `保存响应到 ${responseSavePath} 失败：${error instanceof Error ? error.message : String(error)}`,
              data: {...EMPTY, reqid: params.reqid ?? 0},
            };
          }
          // 忽略读取失败
        }
      }

      const initiator = page.getRequestInitiator(networkRequest);

      const data: GetNetworkRequestData = {
        reqid,
        url: networkRequest.url(),
        method: networkRequest.method(),
        resourceType: resourceType(networkRequest),
        postData: networkRequest.postData() ?? undefined,
        statusCode: httpResponse?.status() ?? 0,
        statusText: httpResponse?.statusText?.(),
        requestHeaders: sanitizeNetworkHeaders(
          networkRequest.headers(),
          params.includeSecrets,
        ),
        responseHeaders: sanitizeNetworkHeaders(
          httpResponse?.headers() ?? {},
          params.includeSecrets,
        ),
        stack: initiator?.stack,
        responseBody,
        isTruncated,
        totalBodyLength,
        previewLength: responseBody?.length ?? 0,
        ...(savedPath !== undefined && {savedPath}),
        ...(requestSavedPath !== undefined && {requestSavedPath}),
        ...(params.responseFilePath && savedPath !== undefined
          ? {responseSavedPath: savedPath}
          : {}),
      };

      return {
        success: true,
        message: `请求 ID=${reqid} 获取成功`,
        data,
      };
    } catch (error) {
      return {
        success: false,
        message: `获取请求失败：${error instanceof Error ? error.message : String(error)}`,
        data: {...EMPTY, reqid: params.reqid ?? 0},
      };
    }
  }

  /**
   * 清空指定页面的网络请求缓存，stableId 计数器重置。
   */
  clearRequests(
    _params: ClearNetworkRequestsParams = {},
    targetPageIdx = 0,
  ): NetworkMethodResult<ClearNetworkRequestsData> {
    const page = this.page;
    try {
      const before = page.getNetworkRequests(false);
      page.clearNetworkRequests();

      return {
        success: true,
        message:
          before.length > 0
            ? `已清空页面 ${targetPageIdx} 的 ${before.length} 个网络请求`
            : `页面 ${targetPageIdx} 当前没有可清空的网络请求`,
        data: {
          clearedCount: before.length,
          targetPageIdx,
          targetPageId: page.id,
        },
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        success: false,
        message: `清空请求失败：${message}`,
        data: {
          clearedCount: 0,
          targetPageIdx,
          targetPageId: page.id,
        },
      };
    }
  }

  // ─── WebSocket ──────────────────────────────────

  /**
   * 列出 WebSocket 连接。支持 URL 过滤与分页。
   */
  listWebSockets(
    params: ListWebSocketConnectionsParams,
  ): NetworkMethodResult<ListWebSocketConnectionsData> {
    const page = this.page;
    try {
      let connections = page.getWebSocketConnections(
        params.includePreservedConnections,
      );

      if (params.urlFilter) {
        const filter = params.urlFilter.toLowerCase();
        connections = connections.filter(ws =>
          ws.connection.url.toLowerCase().includes(filter),
        );
      }

      const pageSize = params.pageSize ?? connections.length;
      const pageIdx = params.pageIdx ?? 0;
      const offset = pageIdx * pageSize;
      const paged = connections.slice(offset, offset + pageSize);

      return {
        success: true,
        message: `找到 ${connections.length} 个 WebSocket 连接`,
        data: {
          connections: paged.map(ws => ({
            wsid: page.getWebSocketStableId(ws),
            url: ws.connection.url,
            state: ws.connection.status,
            frameCount: ws.frames.length,
          })),
          total: connections.length,
          pageIdx,
          pageSize,
        },
      };
    } catch (error) {
      return {
        success: false,
        message: `错误：${error instanceof Error ? error.message : String(error)}`,
        data: {connections: [], total: 0, pageIdx: 0, pageSize: 0},
      };
    }
  }

  /**
   * 获取 WebSocket 消息。支持方向/groupId 过滤、分页、内容显示。
   * 原始帧数组通过伴随字段 `rawFrames` 透传，避免混入 `result` 泄露至 structuredContent。
   */
  async getWebSocketMessages(
    params: GetWebSocketMessagesParams,
  ): Promise<WebSocketMessagesOutcome> {
    try {
      const ws = this.page.getWebSocketConnectionById(params.wsid);
      const isDirected =
        params.direction !== undefined && params.direction !== 'both';
      const frames = isDirected
        ? ws.frames.filter(f => f.direction === params.direction)
        : ws.frames;
      const rawFrames = params.groupId ? ws.frames : frames;

      const pageSize = params.pageSize ?? 10;
      const pageIdx = params.pageIdx ?? 0;

      if (params.groupId) {
        const groupId = params.groupId.toUpperCase();
        const summary = this.getOrBuildTrafficSummary(ws, params.wsid);

        const indices = summary.groupToIndices.get(groupId);
        if (!indices || indices.length === 0) {
          return {
            result: {
              success: false,
              message: `Group ${groupId} not found or empty. Available groups: ${summary.groups.map(g => g.id).join(', ')}`,
              data: {
                wsid: params.wsid,
                groupId,
                availableGroups: summary.groups.map(g => g.id),
              },
            },
            rawFrames,
          };
        }

        let filteredIndices = indices;
        if (isDirected) {
          filteredIndices = indices.filter(idx => {
            const frame = ws.frames[idx];
            return frame && frame.direction === params.direction;
          });
        }

        const offset = pageIdx * pageSize;
        const paginatedIndices = filteredIndices.slice(
          offset,
          offset + pageSize,
        );
        const paginatedFrames = paginatedIndices.map(idx => ws.frames[idx]!);
        const frameData = buildFrameData(
          paginatedFrames,
          0,
          params.showContent,
        );

        return {
          result: {
            success: true,
            message: `Group ${groupId}: ${filteredIndices.length} messages`,
            data: {
              wsid: params.wsid,
              mode: 'group',
              groupId,
              filteredIndices,
              frames: frameData,
              pagination: {
                pageIdx,
                pageSize,
                total: filteredIndices.length,
                totalPages: Math.ceil(filteredIndices.length / pageSize),
              },
            },
          },
          rawFrames,
        };
      }

      const offset = pageIdx * pageSize;
      const pageFrames = frames.slice(offset, offset + pageSize);
      const frameData = buildFrameData(pageFrames, offset, params.showContent);

      return {
        result: {
          success: true,
          message: `Showing ${pageFrames.length} of ${frames.length} frames`,
          data: {
            wsid: params.wsid,
            mode: 'recent',
            frames: frameData,
            pagination: {
              pageIdx,
              pageSize,
              total: frames.length,
              totalPages: Math.ceil(frames.length / pageSize),
            },
          },
        },
        rawFrames,
      };
    } catch (error) {
      return {
        result: {
          success: false,
          message: `Error: ${error instanceof Error ? error.message : String(error)}`,
          data: null,
        },
      };
    }
  }

  /**
   * 获取单条 WebSocket 消息（按帧索引）。
   * 原始帧通过伴随字段 `rawFrame` 透传，避免混入 `result` 泄露至 structuredContent。
   */
  getWebSocketMessage(
    params: GetWebSocketMessageParams,
  ): WebSocketMessageOutcome {
    try {
      const ws = this.page.getWebSocketConnectionById(params.wsid);
      const frameIndex = params.frameIndex;

      if (frameIndex < 0 || frameIndex >= ws.frames.length) {
        return {
          result: {
            success: false,
            message: `Frame index ${frameIndex} out of range. Total frames: ${ws.frames.length}`,
            data: {
              wsid: params.wsid,
              frameIndex,
              totalFrames: ws.frames.length,
            },
          },
        };
      }

      const frame = ws.frames[frameIndex]!;
      const decoded = decodeWsPayload(
        frame.payloadData,
        frame.opcode,
        params.decode ?? 'auto',
      );

      return {
        result: {
          success: true,
          message: `Frame ${frameIndex} (${frame.direction}, opcode=${frame.opcode})`,
          data: {
            wsid: params.wsid,
            frameIndex,
            frame: {
              direction: frame.direction,
              timestamp: frame.timestamp,
              timestampISO: new Date(frame.timestamp).toISOString(),
              opcode: frame.opcode,
              payloadSize: frame.payloadData.length,
              payloadPreview: frame.payloadData.slice(0, 500),
              decodeType: decoded.decodeType,
              ...(decoded.decodedJson !== undefined && {
                decodedJson: decoded.decodedJson,
              }),
            },
          },
        },
        rawFrame: frame,
      };
    } catch (error) {
      return {
        result: {
          success: false,
          message: `Error: ${error instanceof Error ? error.message : String(error)}`,
          data: null,
        },
      };
    }
  }

  /**
   * 分析 WebSocket 消息，按模式/指纹分组。结果按连接对象弱引用缓存。
   */
  async analyzeWebSocketMessages(
    params: AnalyzeWebSocketMessagesParams,
  ): Promise<NetworkMethodResult<AnalyzeWebSocketMessagesData | null>> {
    try {
      const ws = this.page.getWebSocketConnectionById(params.wsid);
      const summary = this.getOrBuildTrafficSummary(ws, params.wsid);

      let groups = summary.groups.map(g => ({
        id: g.id,
        direction: g.direction,
        head4B: g.head4B,
        hint: g.hint,
        count: g.count,
        sizeRange: {
          min: g.minSize,
          max: g.maxSize,
          minFormatted:
            g.minSize < 1024
              ? `${g.minSize}B`
              : `${(g.minSize / 1024).toFixed(1)}KB`,
          maxFormatted:
            g.maxSize < 1024
              ? `${g.maxSize}B`
              : `${(g.maxSize / 1024).toFixed(1)}KB`,
        },
        sampleIndices: g.sampleIndices,
      }));

      if (params.direction && params.direction !== 'both') {
        groups = groups.filter(g => g.direction === params.direction);
      }

      return {
        success: true,
        message: `WebSocket Traffic Summary (wsid=${params.wsid}): ${summary.totalFrames} frames, ${groups.length} groups`,
        data: {
          wsid: params.wsid,
          url: summary.url,
          durationMs: summary.durationMs,
          totalFrames: summary.totalFrames,
          sentCount: summary.sentCount,
          receivedCount: summary.receivedCount,
          groups,
          pagination: {
            groupCount: groups.length,
          },
        },
      };
    } catch (error) {
      return {
        success: false,
        message: `Error: ${error instanceof Error ? error.message : String(error)}`,
        data: null,
      };
    }
  }
}
