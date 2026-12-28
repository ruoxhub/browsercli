/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Network 模块公共导出。
 *
 * 每个 `BrowserPage` 懒持有绑定自身的 `NetworkModule` 实例。
 */

// Facade & 纯领域逻辑
export {
  buildEvidenceCorrelations,
  isTextualContentType,
  NetworkModule,
  sanitizeNetworkHeaders,
  SENSITIVE_NETWORK_HEADERS,
  SIGNATURE_HEADER_PATTERN,
  TEXTUAL_CONTENT_TYPES,
} from './NetworkModule.js';

// 类型
export type {
  RequestInitiator,
  WebSocketStatus,
  WebSocketDirection,
  WebSocketConnection,
  WebSocketFrame,
  WebSocketData,
  NetworkMethodResult,
  WebSocketMessageOutcome,
  WebSocketMessagesOutcome,
  NetworkPageServices,
  // 请求参数与数据
  ListNetworkRequestsParams,
  GetNetworkRequestParams,
  ClearNetworkRequestsParams,
  NetworkRequestData,
  ListNetworkRequestsData,
  NetworkEvidenceCorrelation,
  ClearNetworkRequestsData,
  GetNetworkRequestData,
  // WebSocket 参数与数据
  ListWebSocketConnectionsParams,
  GetWebSocketMessagesParams,
  GetWebSocketMessageParams,
  AnalyzeWebSocketMessagesParams,
  ListWebSocketConnectionsData,
  GetWebSocketMessageData,
  GetWebSocketMessagesData,
  SizeCategory,
  MessageGroupV2,
  TrafficSummary,
  WsDecodeMode,
  AnalyzeWebSocketMessagesData,
} from './NetworkTypes.js';

export {FILTERABLE_RESOURCE_TYPES} from './NetworkTypes.js';
