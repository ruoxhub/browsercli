/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  computedStyleNames,
  formatMatchedStyles,
} from '../formatters/cssFormatter.js';
import {withCdpDomNode} from '../modules/browser/cdpDomNode.js';
import {readCssValues} from '../modules/browser/CssInspection.js';
import {zod} from '../third_party/index.js';
import {createToolError, ErrorCodes} from '../utils/errors.js';

import {ToolCategory} from './categories.js';
import type {DomainManifest} from './manifest.js';
import {NO_ACTIVE_PAGE_MESSAGE} from './shared/elementLocator.js';
import {resolveTargetLocator, toElementError} from './shared/elementLocator.js';
import {definePageTool} from './ToolDefinition.js';

// ─── getCssStyles.ts ─────────────────────────────────────

/**
 * 获取元素匹配的 CSS 规则与层叠信息。支持 uid 与 selector 双模定位。
 *
 * 通过 locator 解析元素（支持 uid 或 CSS/role=/text=/xpath=），注入一次性探针
 * 属性把元素桥接到 CDP CSS 域，再用 CSS.getMatchedStylesForNode 拉取
 * 完整层叠数据并格式化为 active/overloaded 报告。
 *
 * 注意：CDP 侧固定查询页面顶层文档，因此仅支持主 frame 中的元素；
 * 选中子 frame（iframe）时会以「元素定位成功但 CDP 查询失败」收场。
 */
export const getCssStyles = definePageTool({
  name: 'get_css_styles',
  description:
    '通过 uid 或定位器获取匹配、内联、伪元素与继承规则。保留声明 value，提供目标元素上下文中的变量解析值 resolvedValue 和独立的最终计算样式 computedStyles。仅规则参与分页。',
  annotations: {
    title: '获取CSS层叠样式',
    category: ToolCategory.DEBUGGING,
    readOnlyHint: true,
  },
  schema: {
    uid: zod
      .string()
      .optional()
      .describe('目标元素在 take_snapshot 中的 uid（与 selector 二选一）。'),
    selector: zod
      .string()
      .optional()
      .describe(
        '目标元素的定位器（支持 CSS、role=、text=、xpath=；多匹配时用 >> nth=N 消歧）。未提供 uid 时必填。',
      ),
    computedProperties: zod
      .array(zod.string().trim().min(1))
      .optional()
      .describe(
        '额外的 CSS 属性名，默认返回 display、width、height 及匹配和继承规则中的属性。',
      ),
    pageSize: zod
      .number()
      .int()
      .positive()
      .optional()
      .describe('每页返回的 CSS 规则最大条数（默认返回全部）。'),
    pageIdx: zod
      .number()
      .int()
      .min(0)
      .optional()
      .describe('规则页码（从 0 开始，默认第 0 页）。'),
  },
  handler: async (request, response) => {
    const {uid, selector, pageSize, pageIdx} = request.params;
    const ctx = request.page;
    const frame = ctx.getSelectedFrameOrNull();
    if (!uid && !frame) {
      throw createToolError(ErrorCodes.FRAME_REQUIRED, NO_ACTIVE_PAGE_MESSAGE, {
        toolName: 'get_css_styles',
      });
    }
    const page = ctx.rawPage;
    // CDP 节点桥基于 page 级顶层文档，子 frame 内的元素
    // 无法桥接；显式报错好过最后以「CDP 查询失败」误导调用方。
    // 仅当上下文确实暴露 parentFrame() 时才判定（测试替身可能没有）。
    const parentFrame = frame
      ? (frame as unknown as {parentFrame?: () => unknown}).parentFrame?.()
      : undefined;
    if (!uid && parentFrame) {
      throw createToolError(
        ErrorCodes.FRAME_REQUIRED,
        'get_css_styles 仅支持主 frame 中的元素，请先用 select_frame 切回主 frame（index 0）。',
        {toolName: 'get_css_styles', selector},
      );
    }

    const {locator, targetDescription} = await resolveTargetLocator(ctx, {
      uid,
      selector,
      toolName: 'get_css_styles',
    });
    try {
      const report = await withCdpDomNode(
        page,
        locator,
        async (client, nodeId, element) => {
          const raw = await client.send('CSS.getMatchedStylesForNode', {
            nodeId,
          });
          const matched = formatMatchedStyles(raw, {
            elementSelector: targetDescription,
            pageSize,
            pageIdx,
          });
          const variables = matched.rules
            .flatMap(rule => rule.properties)
            .filter(prop => /var\(/i.test(prop.value));
          const {resolved, computedStyles} = await readCssValues(
            client,
            nodeId,
            element,
            computedStyleNames(raw, request.params.computedProperties),
            variables.map(prop => prop.value),
          );
          resolved?.forEach((value, index) => {
            const prop = variables[index];
            if (prop && value !== prop.value) prop.resolvedValue = value;
          });
          return {...matched, computedStyles};
        },
        {domains: ['CSS'], probePrefix: 'data-pcli-css-probe'},
      );
      if (!report) {
        throw createToolError(
          ErrorCodes.VALIDATION,
          `元素定位成功但 CDP 查询失败：${targetDescription}`,
          {toolName: 'get_css_styles', selector, uid},
        );
      }
      response.setStructuredContent({
        success: true,
        message: `Matched ${report.totalRules} CSS rule(s) for ${targetDescription}`,
        tooltype: 'get_css_styles',
        data: report,
      });
    } catch (error) {
      throw toElementError(error, {
        toolName: 'get_css_styles',
        selector,
        uid,
        target: targetDescription,
      });
    }
  },
});

// ─── manifest.ts ─────────────────────────────────────────

export const manifest = {
  name: 'css',
  description: 'CSS cascade inspection tools.',
  profile: 'workflow',
  tools: [{modulePath: './css.js', handlerName: 'getCssStyles'}],
} satisfies DomainManifest;
