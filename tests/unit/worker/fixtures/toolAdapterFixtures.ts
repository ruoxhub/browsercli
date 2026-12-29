/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import {zod} from '../../../../src/third_party/index.js';
import {ToolCategory} from '../../../../src/tools/categories.js';
import {
  definePageTool,
  defineTool,
} from '../../../../src/tools/ToolDefinition.js';

export const frameFunctionFixture = definePageTool({
  name: 'frame_function_fixture',
  description: 'Test-only frame evaluate fixture',
  annotations: {
    category: ToolCategory.DATA,
    readOnlyHint: true,
  },
  schema: {},
  handler: async (request, response, context) => {
    const evaluated = await request.page
      .getSelectedFrameOrNull?.()
      ?.evaluate('window.__fixtureValue');
    response.setStructuredContent({
      evaluated,
      received: request.params,
      tooltype: 'frame_function_fixture',
    });
  },
});

export const defineToolFixture = defineTool({
  name: 'define_tool_fixture',
  description: 'Test-only defineTool fixture',
  annotations: {
    category: ToolCategory.DATA,
    readOnlyHint: true,
  },
  schema: {
    value: zod.string().describe('Fixture value'),
  },
  handler: async (request, response, context) => {
    response.setStructuredContent({
      selectedPageAvailable: Boolean(context.getSelectedPage()),
      received: request.params,
      tooltype: 'define_tool_fixture',
    });
  },
});

export const throwingFixture = defineTool({
  name: 'throwing_fixture',
  description: 'Test-only throwing fixture',
  annotations: {
    category: ToolCategory.DATA,
    readOnlyHint: true,
  },
  schema: {},
  handler: async () => {
    throw new Error('fixture failure');
  },
});
