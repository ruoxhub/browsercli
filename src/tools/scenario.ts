/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import {readFile} from 'node:fs/promises';

import {
  DEFAULT_STEP_TIMEOUT_MS,
  runScenario,
  type ScenarioResult,
} from '../modules/scenario/runner.js';
import {
  validateScenarioInput,
  type Scenario,
  type ScenarioValidationIssue,
} from '../modules/scenario/schema.js';
import {createSecretRedactor} from '../modules/scenario/values.js';
import {zod} from '../third_party/index.js';
import {createToolError, ErrorCodes} from '../utils/errors.js';

import {ToolCategory} from './categories.js';
import type {DomainManifest} from './manifest.js';
import {createScenarioAdapter} from './shared/scenarioAdapter.js';
import {definePageTool, defineStatelessTool} from './ToolDefinition.js';

const detailSchema = zod
  .enum(['summary', 'full'])
  .optional()
  .describe('输出详细程度：summary 返回摘要，full 返回完整结果（默认 full）。');

const scenarioInputSchema = zod
  .string()
  .min(1)
  .describe('场景 JSON 字符串，或包含场景 JSON 的本地文件路径。');

/**
 * 解析场景输入：内联 JSON 或文件路径。
 */
export async function loadScenarioInput(
  input: string,
): Promise<{value?: unknown; issues: ScenarioValidationIssue[]}> {
  const trimmed = input.trim();
  if (trimmed.startsWith('{')) {
    try {
      return {value: JSON.parse(trimmed), issues: []};
    } catch (error) {
      return {
        issues: [
          {
            path: '',
            message: `场景 JSON 解析失败: ${error instanceof Error ? error.message : String(error)}`,
          },
        ],
      };
    }
  }
  let text: string;
  try {
    text = await readFile(trimmed, 'utf-8');
  } catch (error) {
    return {
      issues: [
        {
          path: '',
          message: `无法读取场景文件: ${trimmed} (${error instanceof Error ? error.message : String(error)})`,
        },
      ],
    };
  }
  try {
    return {value: JSON.parse(text), issues: []};
  } catch (error) {
    return {
      issues: [
        {
          path: '',
          message: `场景文件 JSON 解析失败: ${error instanceof Error ? error.message : String(error)}`,
        },
      ],
    };
  }
}

export function summarizeScenarioResult(result: ScenarioResult) {
  const okSteps = result.steps.filter(step => step.status === 'ok').length;
  const failedStep = result.steps.find(step => step.status === 'failed');
  return {
    name: result.name,
    status: result.status,
    startUrl: result.startUrl,
    finalUrl: result.finalUrl,
    title: result.title,
    durationMs: result.durationMs,
    steps: {
      total: result.steps.length,
      ok: okSteps,
      failed: result.steps.filter(step => step.status === 'failed').length,
      skipped: result.steps.filter(step => step.status === 'skipped').length,
      ...(failedStep
        ? {
            failedStepId: failedStep.stepId,
            failedAction: failedStep.action,
            failedError: failedStep.error,
          }
        : {}),
    },
    savedValueNames: Object.keys(result.savedValues),
    capture: result.capture
      ? {
          network: result.capture.network?.length ?? 0,
          console: result.capture.console?.length ?? 0,
        }
      : undefined,
    error: result.error,
  };
}

export const validateScenario = defineStatelessTool({
  name: 'validate_scenario',
  description:
    '校验声明式场景脚本（内联 JSON 或文件路径），返回规范化结果、警告与问题清单。',
  annotations: {
    category: ToolCategory.REVERSE_ENGINEERING,
    readOnlyHint: true,
  },
  schema: {
    scenario: scenarioInputSchema,
  },
  handler: async (request, response) => {
    const loaded = await loadScenarioInput(request.params.scenario);
    if (loaded.issues.length > 0) {
      throw createToolError(
        ErrorCodes.VALIDATION,
        `场景校验失败: ${loaded.issues[0]?.message ?? '输入无法解析'}`,
        {toolName: 'validate_scenario'},
        {details: {valid: false, issues: loaded.issues}},
      );
    }

    const validated = validateScenarioInput(loaded.value);
    if (!validated.valid) {
      throw createToolError(
        ErrorCodes.VALIDATION,
        `场景校验失败: ${validated.issues[0]?.message ?? '场景不符合 schema'}`,
        {toolName: 'validate_scenario'},
        {details: {valid: false, issues: validated.issues}},
      );
    }

    const scenario = validated.scenario as Scenario;
    response.setStructuredContent({
      success: true,
      message: `场景校验通过（${scenario.actions.length} 个步骤）`,
      tooltype: 'validate_scenario',
      data: {
        valid: true,
        scenario: {
          name: scenario.name,
          startUrl: scenario.startUrl,
          actions: scenario.actions.map((action, index) => ({
            index,
            stepId: action.stepId ?? `${index + 1}:${action.action}`,
            action: action.action,
          })),
          hasSecrets: Object.keys(scenario.secrets ?? {}).length > 0,
          capture: scenario.capture ?? {},
        },
        warnings: validated.warnings,
      },
    });
  },
});

export const runScenarioTool = definePageTool({
  name: 'run_scenario',
  description:
    '在已连接的当前页面执行声明式场景脚本：导航、点击、填写、按键、等待、页面内 fetch 请求与值保存，可选采集网络/console 证据。',
  annotations: {
    category: ToolCategory.REVERSE_ENGINEERING,
    readOnlyHint: false,
    requirements: {browser: 'connected', page: 'selected'},
  },
  schema: {
    scenario: scenarioInputSchema,
    detail: detailSchema,
    stepTimeoutMs: zod
      .number()
      .int()
      .min(1)
      .max(300_000)
      .optional()
      .describe(`单步超时毫秒数，默认 ${DEFAULT_STEP_TIMEOUT_MS}。`),
  },
  handler: async (request, response) => {
    const loaded = await loadScenarioInput(request.params.scenario);
    if (loaded.issues.length > 0) {
      throw createToolError(
        ErrorCodes.VALIDATION,
        loaded.issues.map(issue => issue.message).join('; '),
        {toolName: 'run_scenario'},
      );
    }

    const validated = validateScenarioInput(loaded.value);
    if (!validated.valid) {
      throw createToolError(
        ErrorCodes.VALIDATION,
        `场景校验失败: ${validated.issues
          .map(issue => `${issue.path || '<root>'}: ${issue.message}`)
          .join('; ')}`,
        {toolName: 'run_scenario'},
      );
    }

    const scenario = validated.scenario as Scenario;
    const adapter = createScenarioAdapter(request.page);
    const rawResult = await runScenario(scenario, adapter, {
      ...(request.params.stepTimeoutMs !== undefined
        ? {stepTimeoutMs: request.params.stepTimeoutMs}
        : {}),
    });

    const redact = createSecretRedactor(scenario.secrets ?? {});
    const result = redact(rawResult) as ScenarioResult;
    const detail = request.params.detail ?? 'full';

    if (detail === 'summary') {
      response.setStructuredContent({
        success: result.status === 'ok',
        message:
          result.status === 'ok'
            ? `场景执行完成（${result.steps.length} 步）`
            : `场景执行失败: ${result.error ?? '未知错误'}`,
        tooltype: 'run_scenario',
        data: summarizeScenarioResult(result),
      });
      return;
    }

    response.setStructuredContent({
      success: result.status === 'ok',
      message:
        result.status === 'ok'
          ? `场景执行完成（${result.steps.length} 步）`
          : `场景执行失败: ${result.error ?? '未知错误'}`,
      tooltype: 'run_scenario',
      data: {
        ...result,
        ...(validated.warnings.length > 0
          ? {warnings: validated.warnings}
          : {}),
      },
    });
  },
});

export const manifest = {
  name: 'scenario',
  description: 'Declarative browser scenario validation and execution tools.',
  profile: 'workflow',
  tools: [
    {
      modulePath: './scenario.js',
      handlerName: 'validateScenario',
    },
    {
      modulePath: './scenario.js',
      handlerName: 'runScenarioTool',
    },
  ],
} satisfies DomainManifest;
