/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Network 模块类型定义。
 *
 * 注意：本文件不得 import `worker/` 或 `tools/`，以避免循环依赖。
 */

import type {HTTPRequest, ResourceType} from '../../third_party/index.js';

export type SizeCategory = 'tiny' | 'small' | 'medium' | 'large' | 'xlarge';

export interface MessageGroupV2 {
  id: string;
  direction: 'sent' | 'received';
  head4B: string;
  sizeCategory: SizeCategory;
  count: number;
  minSize: number;
  maxSize: number;
  hint: string;
  sampleIndices: number[];
}

export interface TrafficSummary {
  wsid: number;
  url: string;
  durationMs: number;
  totalFrames: number;
  sentCount: number;
  receivedCount: number;
  groups: MessageGroupV2[];
  groupToIndices: Map<string, number[]>;
}

export type WsDecodeMode = 'auto' | 'protobuf' | 'json' | 'raw';

// ─── 可过滤的资源类型 ──────────────────────────────────

/** 可过滤的网络请求资源类型列表 */
export const FILTERABLE_RESOURCE_TYPES: [ResourceType, ...ResourceType[]] = [
  'document',
  'stylesheet',
  'image',
  'media',
  'font',
  'script',
  'text-track',
  'xhr',
  'fetch',
  'event-source',
  'websocket',
  'manifest',
  'signed-exchange',
  'ping',
  'csp-violation-report',
  'prefetch',
  'preflight',
  'other',
];

// ─── 运行时服务接口 ──────────────────────────────────

/**
 * Network 单页运行时服务接口。
 *
 * 每个 `BrowserPage` 结构化满足此接口，并独占懒持有绑定自身的 `NetworkModule`。
 */
export interface NetworkPageServices {
  readonly id: string;
  getNetworkRequests(includePreserved?: boolean): HTTPRequest[];
  getNetworkRequestById(reqid: number): HTTPRequest;
  hasEmptyRequestBody?(reqid: number, request: HTTPRequest): boolean;
  getNetworkRequestStableId(request: unknown): number;
  clearNetworkRequests(): void;
  getRequestInitiator(request: HTTPRequest): RequestInitiator | undefined;
  getWebSocketConnections(includePreserved?: boolean): WebSocketData[];
  getWebSocketConnectionById(wsid: number): WebSocketData;
  getWebSocketStableId(ws: unknown): number;
}

/** 请求发起者信息 */
export interface RequestInitiator {
  type:
    | 'parser'
    | 'script'
    | 'preload'
    | 'SignedExchange'
    | 'preflight'
    | 'other';
  url?: string;
  lineNumber?: number;
  columnNumber?: number;
  stack?: {
    callFrames: Array<{
      functionName: string;
      scriptId: string;
      url: string;
      lineNumber: number;
      columnNumber: number;
    }>;
    parent?: {
      callFrames: Array<{
        functionName: string;
        scriptId: string;
        url: string;
        lineNumber: number;
        columnNumber: number;
      }>;
    };
  };
}

// ─── WebSocket 类型（迁自 WebSocketCollector.ts）──────────────────

/** WebSocket connection status. */
export type WebSocketStatus = 'connecting' | 'open' | 'closed';

/** WebSocket frame direction. */
export type WebSocketDirection = 'sent' | 'received';

/** WebSocket connection information. */
export interface WebSocketConnection {
  requestId: string;
  url: string;
  initiator?: RequestInitiator;
  status: WebSocketStatus;
  createdAt: number;
  closedAt?: number;
}

/** WebSocket frame (message). */
export interface WebSocketFrame {
  requestId: string;
  direction: WebSocketDirection;
  timestamp: number;
  opcode: number; // 1=text, 2=binary
  payloadData: string;
}

/** Combined WebSocket data structure. */
export interface WebSocketData {
  connection: WebSocketConnection;
  frames: WebSocketFrame[];
}

// ─── 参数类型 ──────────────────────────────────────────

/** listNetworkRequests 参数 */
export interface ListNetworkRequestsParams {
  /** 每页最大条数，省略返回全部 */
  pageSize?: number;
  /** 结果分页页码，从 0 开始 */
  pageIdx?: number;
  /** 按资源类型过滤 */
  resourceTypes?: ResourceType[];
  /** 是否包含最近 3 次导航的保留请求 */
  includePreservedRequests?: boolean;
  /** 是否包含浏览器扩展发起的请求 */
  includeExtensionRequests?: boolean;
  /** 等待匹配 URL 片段的请求出现 */
  waitForRequest?: string;
  /** 等待请求超时时间（毫秒） */
  waitTimeoutMs?: number;
  /** 按请求头关键词过滤 */
  headerFilter?: string;
  /** 按照 URL 关键词过滤（不区分大小写） */
  urlFilter?: string;
  /** 是否返回签名相关证据关联 */
  includeSignatureEvidence?: boolean;
}

/** getNetworkRequest 参数 */
export interface GetNetworkRequestParams {
  /** 网络请求稳定 ID，省略则使用 DevTools 中当前选中的请求 */
  reqid?: number;
  /** 响应体最大长度限制，默认 300 字符，超出部分截断 */
  maxBodyLength?: number;
  /** 返回完整响应体（跳过默认截断） */
  fullBody?: boolean;
  /** 将响应体写入指定文件路径，返回 savedPath，不写入响应内存 */
  saveTo?: string;
  /** 将请求体（postData）保存到指定文件路径（对齐 chrome-devtools-mcp） */
  requestFilePath?: string;
  /** 将响应体保存到指定文件路径（对齐 chrome-devtools-mcp，等价于 saveTo） */
  responseFilePath?: string;
  /** 是否保留敏感请求/响应头原文（cookie / set-cookie / authorization / proxy-authorization），默认脱敏 */
  includeSecrets?: boolean;
}

/** clearNetworkRequests 参数 */
export interface ClearNetworkRequestsParams {
  pageId?: string;
}

// ─── 数据类型 ──────────────────────────────────────────

/** 单条网络请求的摘要数据（精简版） */
export interface NetworkRequestData {
  /** 稳定 ID */
  reqid: number;
  /** 请求 URL */
  url: string;
  /** HTTP 方法 */
  method: string;
  resourceType?: string;
}

/** listNetworkRequests 返回数据 */
export interface ListNetworkRequestsData {
  requests: NetworkRequestData[];
  total: number;
  /** 结果分页页码 */
  pageIdx: number;
  /** 实际使用的浏览器页面索引 */
  targetPageIdx: number;
  targetPageId: string | null;
  pageSize: number | undefined;
  /** 是否因等待请求超时而提前返回 */
  timedOut?: boolean;
  /** 超时时等待的 URL 片段 */
  waitedFor?: string;
  /** 签名相关请求证据关联，仅 includeSignatureEvidence=true 时返回 */
  evidenceCorrelations?: NetworkEvidenceCorrelation[];
}

export interface NetworkEvidenceCorrelation {
  reqid: number;
  signatureIndicators: string[];
  initiator?: RequestInitiator;
  nextSteps: string[];
}

/** clearNetworkRequests 返回数据 */
export interface ClearNetworkRequestsData {
  /** 实际清空的请求数量 */
  clearedCount: number;
  /** 实际清空的浏览器页面索引 */
  targetPageIdx: number;
  targetPageId: string | null;
}

/** getNetworkRequest 返回数据（完整详情） */
export interface GetNetworkRequestData {
  /** 稳定 ID */
  reqid: number;
  /** 请求 URL */
  url: string;
  /** HTTP 方法 */
  method: string;
  /** 资源类型 */
  resourceType: string;
  /** POST 数据 */
  postData?: string;
  /** HTTP 状态码 */
  statusCode: number;
  /** 状态文本 */
  statusText?: string;
  /** 请求头 */
  requestHeaders: Record<string, string>;
  /** 响应头 */
  responseHeaders: Record<string, string>;
  /** 请求发起者 */
  initiator?: RequestInitiator;
  /** 调用堆栈 */
  stack?: RequestInitiator['stack'];
  /** 请求时间戳 */
  timestamp?: number;
  /** 响应体（文本，如果可读取） */
  responseBody?: string;
  /** 响应体是否被截断 */
  isTruncated: boolean;
  /** 完整响应体长度（字符） */
  totalBodyLength: number;
  /** 实际返回的预览长度 */
  previewLength: number;
  /** saveTo / responseFilePath 时写入的文件路径 */
  savedPath?: string;
  /** requestFilePath 时写入的请求体路径 */
  requestSavedPath?: string;
  /** responseFilePath 时写入的响应体路径 */
  responseSavedPath?: string;
}

// ─── WebSocket 参数类型 ──────────────────────────────────

/** WebSocket 连接列表参数 */
export interface ListWebSocketConnectionsParams {
  pageSize?: number;
  pageIdx?: number;
  urlFilter?: string;
  includePreservedConnections?: boolean;
}

/** WebSocket 消息列表参数 */
export interface GetWebSocketMessagesParams {
  wsid: number;
  direction?: 'sent' | 'received' | 'both';
  groupId?: string;
  pageSize?: number;
  pageIdx?: number;
  showContent?: boolean;
}

/** WebSocket 单帧参数 */
export interface GetWebSocketMessageParams {
  wsid: number;
  frameIndex: number;
  decode?: WsDecodeMode;
}

/** WebSocket 分析参数 */
export interface AnalyzeWebSocketMessagesParams {
  wsid: number;
  direction?: 'sent' | 'received' | 'both';
}

// ─── WebSocket 返回数据类型 ──────────────────────────────────

/** list_websocket_connections 返回数据 */
export interface ListWebSocketConnectionsData {
  connections: Array<{
    wsid: number;
    url: string;
    state: WebSocketStatus;
    frameCount: number;
  }>;
  total: number;
  pageIdx: number;
  pageSize: number;
}

/** get_websocket_message 返回数据 */
export interface GetWebSocketMessageData {
  wsid: number;
  frameIndex: number;
  totalFrames?: number;
  frame?: {
    direction: WebSocketDirection;
    timestamp: number;
    timestampISO: string;
    opcode: number;
    payloadSize: number;
    payloadPreview: string;
    decodeType?: string;
    decodedJson?: unknown;
  };
}

/** get_websocket_messages 返回数据 */
export interface GetWebSocketMessagesData {
  wsid: number;
  mode?: 'recent' | 'group';
  groupId?: string;
  frames?: Array<Record<string, unknown>>;
  pagination?: {
    pageIdx: number;
    pageSize: number;
    total: number;
    totalPages: number;
  };
  availableGroups?: string[];
  /** 分组模式下筛选后的原始帧索引（用于分组渲染） */
  filteredIndices?: number[];
}

/** analyze_websocket_messages 返回数据 */
export interface AnalyzeWebSocketMessagesData {
  wsid: number;
  url: string;
  durationMs: number;
  totalFrames: number;
  sentCount: number;
  receivedCount: number;
  groups: Array<{
    id: string;
    direction: WebSocketDirection;
    head4B: string;
    hint: string;
    count: number;
    sizeRange: {
      min: number;
      max: number;
      minFormatted: string;
      maxFormatted: string;
    };
    sampleIndices: number[];
  }>;
  pagination: {
    groupCount: number;
  };
}

// ─── 通用方法结果类型 ──────────────────────────────────

/**
 * `NetworkModule` 各方法的统一返回结构。
 * tool handler 在此基础上追加 `tooltype` / `logFormat` 后写入 response。
 */
export interface NetworkMethodResult<T> {
  success: boolean;
  message: string;
  data: T;
}

/** `getWebSocketMessage` 返回值：原始帧作为伴随字段透传，避免混入 `result` 泄露到 structuredContent。 */
export interface WebSocketMessageOutcome {
  result: NetworkMethodResult<GetWebSocketMessageData | null>;
  rawFrame?: WebSocketFrame;
}

/** `getWebSocketMessages` 返回值：过滤后的原始帧数组作为伴随字段透传。 */
export interface WebSocketMessagesOutcome {
  result: NetworkMethodResult<GetWebSocketMessagesData | null>;
  rawFrames?: WebSocketFrame[];
}
