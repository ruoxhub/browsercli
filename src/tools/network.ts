/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs/promises';

import {formatNetworkOverrides} from '../formatters/networkFormatter.js';
import {
  type NetworkMockInput,
  validateUrlPattern,
} from '../modules/network/NetworkMockManager.js';
import {
  type AnalyzeWebSocketMessagesParams,
  FILTERABLE_RESOURCE_TYPES,
  type GetWebSocketMessageParams,
  type GetWebSocketMessagesParams,
} from '../modules/network/NetworkTypes.js';
import {type ResourceType, zod} from '../third_party/index.js';
import {createToolError, ErrorCodes} from '../utils/errors.js';
import {validateOutputPath} from '../utils/fsSafe.js';

import {ToolCategory} from './categories.js';
import type {DomainManifest} from './manifest.js';
import {definePageTool, SERVICE_WORKER_ID_FIELD} from './ToolDefinition.js';

// ─── analyzeMessages.ts ──────────────────────────────────

const DIRECTION_OPTIONS: readonly ['sent', 'received', 'both'] = [
  'sent',
  'received',
  'both',
];

export const analyzeWebSocketMessages = definePageTool({
  name: 'analyze_websocket_messages',
  description: `分析 WebSocket 消息并按模式/指纹分组。对于理解直播等场景中的二进制/protobuf 消息类型至关重要。返回每种消息类型的统计信息与样本索引。`,
  annotations: {
    category: ToolCategory.NETWORK,
    readOnlyHint: true,
  },
  schema: {
    wsid: zod.number().describe('要分析的 WebSocket 连接的 wsid。'),
    direction: zod
      .enum(DIRECTION_OPTIONS)
      .optional()
      .describe('仅分析该方向的消息。'),
  },
  handler: async (request, response) => {
    const result = await request.page
      .getNetworkModule()
      .analyzeWebSocketMessages(
        request.params as AnalyzeWebSocketMessagesParams,
      );
    response.emit({
      kind: 'websocket',
      tooltype: 'analyze_websocket_messages',
      result,
    });
  },
});

// ─── clearNetworkRequests.ts ─────────────────────────────

export const clearNetworkRequests = definePageTool({
  name: 'clear_network_requests',
  description:
    '清空当前选中页面（或指定页面）的缓存网络请求。清空后，list_network_requests 返回的请求列表将为空，稳定的请求 ID 将从 1 重新编号。',
  annotations: {
    category: ToolCategory.NETWORK,
    readOnlyHint: false,
  },
  schema: {},
  handler: async (request, response, context) => {
    const pages = context.getPages?.() ?? [];
    const pageIdx = pages.indexOf(request.page.rawPage);
    const result = request.page
      .getNetworkModule()
      .clearRequests(request.params, pageIdx >= 0 ? pageIdx : 0);
    response.emit({
      kind: 'network',
      ...result,
      tooltype: 'clear_network_requests',
    });
  },
});

// ─── getMessage.ts ───────────────────────────────────────

export const getWebSocketMessage = definePageTool({
  name: 'get_websocket_message',
  description: `按帧索引获取单条 WebSocket 消息。请先使用 get_websocket_messages 或 analyze_websocket_messages 找到帧索引。`,
  annotations: {
    category: ToolCategory.NETWORK,
    readOnlyHint: true,
  },
  schema: {
    wsid: zod.number().describe('WebSocket 连接的 wsid。'),
    frameIndex: zod
      .number()
      .int()
      .min(0)
      .describe('要获取的帧索引（从 0 开始）。'),
    decode: zod
      .enum(['auto', 'protobuf', 'json', 'raw'])
      .optional()
      .describe(
        '解码模式：auto 自动识别，protobuf 按 protobuf 解析，json 提取 JSON，raw 原样。',
      ),
  },
  handler: async (request, response) => {
    const wsParams = request.params as GetWebSocketMessageParams;
    const {result, rawFrame} = request.page
      .getNetworkModule()
      .getWebSocketMessage(wsParams);
    response.emit({
      kind: 'websocket',
      tooltype: 'get_websocket_message',
      result,
      rawFrame,
    });
  },
});

// ─── getMessages.ts ──────────────────────────────────────

export const getWebSocketMessages = definePageTool({
  name: 'get_websocket_messages',
  description: `获取 WebSocket 连接的消息。重要：对于二进制/protobuf 消息（如直播流），请先使用 analyze_websocket_messages 理解消息类型，再用 groupId 参数筛选特定类型。默认模式仅显示摘要。`,
  annotations: {
    category: ToolCategory.NETWORK,
    readOnlyHint: true,
  },
  schema: {
    wsid: zod.number().describe('WebSocket 连接的 wsid。'),
    direction: zod
      .enum(DIRECTION_OPTIONS)
      .optional()
      .describe(
        '按方向过滤："sent"（发送）、"received"（接收）或 "both"（合并发送与接收，缺省等价于不过滤）。',
      ),
    groupId: zod
      .string()
      .optional()
      .describe(
        '按组 ID（A、B、C……）过滤。请先从 analyze_websocket_messages 获取组 ID。',
      ),
    pageSize: zod
      .number()
      .int()
      .positive()
      .default(10)
      .optional()
      .describe('每页消息数。默认 10。'),
    pageIdx: zod
      .number()
      .int()
      .min(0)
      .optional()
      .describe('页码（从 0 开始）。'),
    show_content: zod
      .boolean()
      .default(false)
      .optional()
      .describe(
        '设为 true 显示完整消息负载。默认 false（仅摘要），以避免输出过大的二进制内容。',
      ),
  },
  handler: async (request, response) => {
    const raw = request.params;
    const params: GetWebSocketMessagesParams = {
      wsid: raw.wsid,
      direction: raw.direction,
      groupId: raw.groupId,
      pageSize: raw.pageSize,
      pageIdx: raw.pageIdx,
      showContent: (raw as Record<string, unknown>).show_content as
        | boolean
        | undefined,
    };
    const {result, rawFrames} = await request.page
      .getNetworkModule()
      .getWebSocketMessages(params);
    response.emit({
      kind: 'websocket',
      tooltype: 'get_websocket_messages',
      result,
      rawFrames,
      filteredIndices: result.data?.filteredIndices,
    });
  },
});

// ─── getNetworkRequest.ts ────────────────────────────────

export const getNetworkRequest = definePageTool({
  serviceWorkerHandler: (history, params, response) => {
    const data = history.request(params.serviceWorkerId, params);
    response.emit({
      kind: 'network',
      tooltype: 'get_network_request',
      success: true,
      message: data.url,
      data,
    });
  },
  name: 'get_network_request',
  description:
    '按 reqid 获取网络请求详情。页面请求支持响应体，requestFilePath 按原始字节导出请求体，确认空体时写入空文件，数据缺失时保留已有文件。Service Worker 历史提供请求元数据及可用调用栈。',
  annotations: {
    category: ToolCategory.NETWORK,
    readOnlyHint: true,
  },
  schema: {
    serviceWorkerId: SERVICE_WORKER_ID_FIELD,
    reqid: zod.number().optional().describe('网络请求的 reqid（必填）。'),
    maxBodyLength: zod
      .number()
      .int()
      .positive()
      .optional()
      .describe('返回的响应体最大长度。默认 300 字符。'),
    fullBody: zod
      .boolean()
      .optional()
      .describe('返回完整响应体，跳过默认截断。'),
    saveTo: zod
      .string()
      .optional()
      .describe('将响应体保存到指定文件路径，返回 savedPath，不占用响应内存。'),
    requestFilePath: zod
      .string()
      .optional()
      .describe(
        '保存请求体原始字节，确认无请求体时写入空文件。原始字节不可用或 multipart 长度无法核实时返回失败。',
      ),
    responseFilePath: zod
      .string()
      .optional()
      .describe('将响应体保存到指定文件路径（与 saveTo 等价）。'),
    includeSecrets: zod
      .boolean()
      .optional()
      .describe(
        '是否包含敏感请求/响应头原文（cookie、set-cookie、authorization、proxy-authorization）；默认脱敏。',
      ),
  },
  handler: async (request, response) => {
    const result = await request.page
      .getNetworkModule()
      .getRequest(request.params);
    response.emit({
      kind: 'network',
      ...result,
      tooltype: 'get_network_request',
    });
  },
});

// ─── listConnections.ts ──────────────────────────────────

export const listWebSocketConnections = definePageTool({
  name: 'list_websocket_connections',
  description: `列出所有 WebSocket 连接。获取 wsid 后，请先使用 analyze_websocket_messages(wsid) 理解消息模式，再查看单条消息。`,
  annotations: {
    category: ToolCategory.NETWORK,
    readOnlyHint: true,
  },
  schema: {
    pageSize: zod
      .number()
      .int()
      .positive()
      .optional()
      .describe('返回的最大连接数。省略时返回全部连接。'),
    pageIdx: zod
      .number()
      .int()
      .min(0)
      .optional()
      .describe('返回的页码（从 0 开始）。省略时返回第一页。'),
    urlFilter: zod
      .string()
      .optional()
      .describe(
        '按 URL 子串过滤连接（大小写不敏感，非正则；例如 "wss://" 或 "chat"）。',
      ),
    includePreservedConnections: zod
      .boolean()
      .default(false)
      .optional()
      .describe('设为 true 可返回最近 3 次导航期间保留的连接。'),
  },
  handler: async (request, response) => {
    const result = request.page
      .getNetworkModule()
      .listWebSockets(request.params);
    response.emit({
      kind: 'websocket',
      tooltype: 'list_websocket_connections',
      result,
    });
  },
});

// ─── listNetworkRequests.ts ──────────────────────────────

export const listNetworkRequests = definePageTool({
  serviceWorkerHandler: (history, params, response) => {
    const data = history.requests(params.serviceWorkerId, params);
    response.emit({
      kind: 'network',
      tooltype: 'list_network_requests',
      success: true,
      message: 'Service Worker 请求数 ' + data.total,
      data,
    });
  },
  name: 'list_network_requests',
  description:
    '列出当前选中页面自上次导航以来的请求。默认隐藏浏览器扩展请求；支持按资源类型、请求头关键字、分页过滤，以及等待匹配的请求。',
  annotations: {
    category: ToolCategory.NETWORK,
    readOnlyHint: true,
  },
  schema: {
    serviceWorkerId: SERVICE_WORKER_ID_FIELD,
    pageSize: zod
      .number()
      .int()
      .positive()
      .optional()
      .describe('返回的最大请求数。省略时返回全部请求。'),
    pageIdx: zod
      .number()
      .int()
      .min(0)
      .optional()
      .describe('返回的页码（从 0 开始）。省略时返回第一页。'),
    resourceTypes: zod
      .array(zod.enum(FILTERABLE_RESOURCE_TYPES))
      .optional()
      .describe(
        '仅返回指定资源类型（包括 preflight 预检、prefetch 预取）的请求。省略或为空时返回全部请求。',
      ),
    includePreservedRequests: zod
      .boolean()
      .default(false)
      .optional()
      .describe('设为 true 可返回最近 3 次导航期间保留的请求。'),
    includeExtensionRequests: zod
      .boolean()
      .default(false)
      .optional()
      .describe('设为 true 可包含 chrome-extension:// 扩展请求。'),
    waitForRequest: zod
      .string()
      .optional()
      .describe('返回前等待 URL 包含该片段的请求出现。'),
    waitTimeoutMs: zod
      .number()
      .int()
      .positive()
      .optional()
      .describe('设置 waitForRequest 时，等待匹配请求的最长时间（毫秒）。'),
    headerFilter: zod
      .string()
      .optional()
      .describe('按请求头中包含的关键字过滤请求（大小写不敏感）。'),
    urlFilter: zod
      .string()
      .optional()
      .describe(
        '按 URL 子串过滤请求（大小写不敏感，非正则；例如 "api" 或 "api/login"，Windows Git Bash 下避免以 "/" 开头以防路径改写）。',
      ),
    includeSignatureEvidence: zod
      .boolean()
      .optional()
      .describe('在响应中包含与签名相关的证据关联。'),
  },
  handler: async (request, response, context) => {
    const pages = context.getPages?.() ?? [];
    const pageIdx = pages.indexOf(request.page.rawPage);
    const result = await request.page
      .getNetworkModule()
      .listRequests(request.params, pageIdx >= 0 ? pageIdx : 0);
    response.emit({
      kind: 'network',
      ...result,
      tooltype: 'list_network_requests',
    });
  },
});

// ─── mockNetwork.ts ──────────────────────────────────────

export const mockFilterSchema = {
  route: zod
    .string()
    .trim()
    .min(1)
    .refine(
      value => !value.startsWith('/'),
      'route must be an absolute URLPattern, such as https://example.com/app.js or *://*:*/app.js.',
    )
    .superRefine((value, ctx) => {
      try {
        validateUrlPattern(value);
      } catch (error) {
        ctx.addIssue({
          code: 'custom',
          message: error instanceof Error ? error.message : String(error),
        });
      }
    })
    .optional()
    .describe(
      'Absolute URLPattern, e.g. https://example.com/app.js or `*://*:*/app.js`. Omit to inspect/remove all routes or match any URL.',
    ),
  resourceType: zod
    .enum(FILTERABLE_RESOURCE_TYPES)
    .optional()
    .describe(
      'Restrict requests and stored mock filters to this resource type, including preflight and prefetch.',
    ),
};

export const mockNetwork = definePageTool({
  name: 'mock_network',
  description:
    'Inspect or update network mocks for the selected page. With no action params, lists existing mocks. Providing abort, allowOrigin, body (local file), or upstream (replacement URL) creates/updates a mock rule.',
  annotations: {
    title: '网络Mock拦截',
    category: ToolCategory.NETWORK,
    readOnlyHint: false,
  },
  blockedByDialog: false,
  concurrency: 'page',
  schema: {
    ...mockFilterSchema,
    abort: zod
      .boolean()
      .optional()
      .describe('Abort matching requests when true.'),
    allowOrigin: zod
      .string()
      .refine(value => {
        if (value === '*' || value === 'null') {
          return true;
        }
        try {
          return new URL(value).origin === value;
        } catch {
          return false;
        }
      }, 'allowOrigin must be *, null, or a serialized origin such as https://example.com.')
      .optional()
      .describe(
        'Set Access-Control-Allow-Origin response header (`*`, `null`, or origin). Requires body or upstream.',
      ),
    body: zod
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(
        'Local response body file path (reread per request). Mutually exclusive with upstream.',
      ),
    upstream: zod
      .string()
      .url()
      .optional()
      .describe(
        'Absolute HTTP(S) replacement URL for GET/HEAD requests. Mutually exclusive with body.',
      ),
  },
  handler: async (request, response) => {
    const {route, resourceType, abort, allowOrigin, body, upstream} =
      request.params;

    if (body !== undefined && upstream !== undefined) {
      throw createToolError(
        ErrorCodes.VALIDATION,
        'body and upstream are mutually exclusive.',
        {toolName: 'mock_network'},
      );
    }

    if (upstream !== undefined && !/^https?:\/\//i.test(upstream)) {
      throw createToolError(
        ErrorCodes.VALIDATION,
        'upstream must be an HTTP(S) URL.',
        {toolName: 'mock_network', upstream},
      );
    }

    const filter = {
      urlPattern: route,
      resourceType: resourceType as ResourceType | undefined,
    };

    try {
      let overrides;
      let configured = false;
      if (
        abort === undefined &&
        allowOrigin === undefined &&
        body === undefined &&
        upstream === undefined
      ) {
        overrides = request.page.listNetworkMocks(filter);
      } else {
        let input: NetworkMockInput = {
          ...filter,
          abort,
          allowOrigin,
        };
        if (upstream !== undefined) {
          input = {...input, kind: 'upstream', upstreamUrl: upstream};
        } else if (body !== undefined) {
          const responseFilePath = body;
          input = {
            ...input,
            kind: 'file',
            responseFilePath,
            loadResponseFile: async () => {
              const validated = validateOutputPath(responseFilePath);
              return await fs.readFile(validated);
            },
          };
        }
        overrides = [await request.page.mockNetwork(input)];
        configured = true;
      }

      const summary = formatNetworkOverrides(overrides);
      response.emit({
        kind: 'network',
        success: true,
        message: configured
          ? 'Network mock configured.'
          : overrides.length > 0
            ? `Listed ${overrides.length} network mock(s).`
            : 'No network mocks match these filters.',
        tooltype: 'mock_network',
        data: {
          mocks: overrides,
          summary,
        },
      });
    } catch (error) {
      throw createToolError(
        ErrorCodes.RUNTIME,
        `mock_network 失败：${error instanceof Error ? error.message : String(error)}`,
        {toolName: 'mock_network'},
      );
    }
  },
});

// ─── removeNetworkMock.ts ────────────────────────────────

export const removeNetworkMock = definePageTool({
  name: 'remove_network_mock',
  description:
    'Remove network mocks matching the supplied stored route and/or resourceType. Omit both filters to remove all mocks for the page.',
  annotations: {
    title: '移除网络Mock',
    category: ToolCategory.NETWORK,
    readOnlyHint: false,
  },
  blockedByDialog: false,
  concurrency: 'page',
  schema: mockFilterSchema,
  handler: async (request, response) => {
    const {route, resourceType} = request.params;
    try {
      const count = await request.page.removeNetworkMocks({
        urlPattern: route,
        resourceType: resourceType as ResourceType | undefined,
      });
      const message = `Removed ${count} network ${count === 1 ? 'mock' : 'mocks'}.`;
      response.emit({
        kind: 'network',
        success: true,
        message,
        tooltype: 'remove_network_mock',
        data: {removedCount: count, route, resourceType},
      });
    } catch (error) {
      throw createToolError(
        ErrorCodes.RUNTIME,
        `remove_network_mock 失败：${error instanceof Error ? error.message : String(error)}`,
        {toolName: 'remove_network_mock'},
      );
    }
  },
});

// ─── Re-exports ────────────────────────────────────────────

// ─── manifest.ts ─────────────────────────────────────────

export const manifest = {
  name: 'network',
  description: 'Network and WebSocket inspection tools.',
  profile: 'workflow',
  tools: [
    {
      modulePath: './network.js',
      handlerName: 'listNetworkRequests',
    },
    {
      modulePath: './network.js',
      handlerName: 'getNetworkRequest',
    },
    {
      modulePath: './network.js',
      handlerName: 'clearNetworkRequests',
    },
    {
      modulePath: './network.js',
      handlerName: 'listWebSocketConnections',
    },
    {
      modulePath: './network.js',
      handlerName: 'getWebSocketMessages',
    },
    {modulePath: './network.js', handlerName: 'getWebSocketMessage'},
    {
      modulePath: './network.js',
      handlerName: 'analyzeWebSocketMessages',
    },
    {modulePath: './network.js', handlerName: 'mockNetwork'},
    {
      modulePath: './network.js',
      handlerName: 'removeNetworkMock',
    },
  ],
} satisfies DomainManifest;
