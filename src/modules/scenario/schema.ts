/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * 声明式场景脚本 schema（严格模式：未声明字段直接拒绝）。
 *
 * 值来源对齐 rea 语义：
 * - literal: 字面量
 * - cookie: 从当前页面上下文按名读取 cookie
 * - saved: 读取先前步骤 saveResponse 保存的值
 * - secret: 读取场景顶层 secrets 声明的秘密值（输出与落盘证据中脱敏）
 */

import {zod} from '../../third_party/index.js';

export const SCENARIO_ACTIONS = [
  'goto',
  'click',
  'fill',
  'press',
  'wait_for_element',
  'wait_for_text',
  'wait_for_timeout',
  'request',
] as const;

export const SCENARIO_WAIT_UNTIL = [
  'commit',
  'domcontentloaded',
  'load',
] as const;
export const SCENARIO_LOCATOR_STATES = ['attached', 'visible'] as const;
export const SCENARIO_HTTP_METHODS = [
  'GET',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'HEAD',
  'OPTIONS',
] as const;

const stepIdField = zod.string().min(1).optional();

const timeoutMsField = zod.number().int().min(1).max(300_000).optional();

export const scenarioLocatorSchema = zod
  .strictObject({
    uid: zod.string().min(1).optional(),
    selector: zod.string().min(1).optional(),
  })
  .refine(
    value => Boolean(value.uid) !== Boolean(value.selector),
    'locator 必须且只能提供 uid 或 selector 之一',
  );

export const scenarioValueSourceSchema = zod.discriminatedUnion('source', [
  zod.strictObject({
    source: zod.literal('literal'),
    value: zod.union([zod.string(), zod.number(), zod.boolean()]),
  }),
  zod.strictObject({source: zod.literal('cookie'), name: zod.string().min(1)}),
  zod.strictObject({source: zod.literal('saved'), name: zod.string().min(1)}),
  zod.strictObject({source: zod.literal('secret'), name: zod.string().min(1)}),
]);

export const scenarioRequestStepSchema = zod.strictObject({
  stepId: stepIdField,
  action: zod.literal('request'),
  method: zod.enum(SCENARIO_HTTP_METHODS),
  path: zod.string().min(1),
  query: zod
    .array(
      zod.strictObject({
        name: zod.string().min(1),
        value: scenarioValueSourceSchema,
      }),
    )
    .optional(),
  headers: zod
    .array(
      zod.strictObject({
        name: zod.string().min(1),
        value: scenarioValueSourceSchema,
      }),
    )
    .optional(),
  body: zod
    .discriminatedUnion('kind', [
      zod.strictObject({kind: zod.literal('json'), value: zod.any()}),
      zod.strictObject({kind: zod.literal('text'), value: zod.string()}),
      zod.strictObject({
        kind: zod.literal('value'),
        value: scenarioValueSourceSchema,
      }),
    ])
    .optional(),
  saveResponse: zod
    .strictObject({
      as: zod.string().min(1),
      path: zod.string().min(1).optional(),
    })
    .optional(),
});

export const scenarioActionSchema = zod.discriminatedUnion('action', [
  zod.strictObject({
    stepId: stepIdField,
    action: zod.literal('goto'),
    url: zod.string().url(),
    waitUntil: zod.enum(SCENARIO_WAIT_UNTIL).optional(),
  }),
  zod.strictObject({
    stepId: stepIdField,
    action: zod.literal('click'),
    locator: scenarioLocatorSchema,
  }),
  zod.strictObject({
    stepId: stepIdField,
    action: zod.literal('fill'),
    locator: scenarioLocatorSchema,
    value: scenarioValueSourceSchema,
  }),
  zod.strictObject({
    stepId: stepIdField,
    action: zod.literal('press'),
    locator: scenarioLocatorSchema,
    key: zod.string().min(1),
  }),
  zod.strictObject({
    stepId: stepIdField,
    action: zod.literal('wait_for_element'),
    locator: scenarioLocatorSchema,
    state: zod.enum(SCENARIO_LOCATOR_STATES).optional(),
    timeoutMs: timeoutMsField,
  }),
  zod.strictObject({
    stepId: stepIdField,
    action: zod.literal('wait_for_text'),
    text: zod.union([
      zod.string().min(1),
      zod.array(zod.string().min(1)).min(1),
    ]),
    visible: zod.boolean().optional(),
    timeoutMs: timeoutMsField,
  }),
  zod.strictObject({
    stepId: stepIdField,
    action: zod.literal('wait_for_timeout'),
    ms: zod.number().int().min(0).max(300_000),
  }),
  scenarioRequestStepSchema,
]);

export const scenarioSchema = zod.strictObject({
  name: zod.string().min(1).optional(),
  startUrl: zod.string().url(),
  secrets: zod.record(zod.string(), zod.string()).optional(),
  storage: zod
    .strictObject({
      local: zod.record(zod.string(), zod.string()).optional(),
      session: zod.record(zod.string(), zod.string()).optional(),
    })
    .optional(),
  capture: zod
    .strictObject({
      network: zod.boolean().optional(),
      console: zod.boolean().optional(),
    })
    .optional(),
  actions: zod.array(scenarioActionSchema).min(1),
});

export type ScenarioLocator = zod.infer<typeof scenarioLocatorSchema>;
export type ScenarioValueSource = zod.infer<typeof scenarioValueSourceSchema>;
export type ScenarioRequestStep = zod.infer<typeof scenarioRequestStepSchema>;
export type ScenarioAction = zod.infer<typeof scenarioActionSchema>;
export type Scenario = zod.infer<typeof scenarioSchema>;

export interface ScenarioValidationIssue {
  path: string;
  message: string;
}

export interface ScenarioValidationResult {
  valid: boolean;
  scenario?: Scenario;
  warnings: ScenarioValidationIssue[];
  issues: ScenarioValidationIssue[];
}

function collectValueSources(
  action: ScenarioAction,
): Array<{path: string; value: ScenarioValueSource}> {
  switch (action.action) {
    case 'fill':
      return [{path: 'value', value: action.value}];
    case 'request': {
      const out: Array<{path: string; value: ScenarioValueSource}> = [];
      action.query?.forEach((item, index) =>
        out.push({path: `query[${index}]`, value: item.value}),
      );
      action.headers?.forEach((item, index) =>
        out.push({path: `headers[${index}]`, value: item.value}),
      );
      if (action.body?.kind === 'value') {
        out.push({path: 'body', value: action.body.value});
      }
      return out;
    }
    default:
      return [];
  }
}

/**
 * 校验场景输入并生成静态告警（不执行任何浏览器操作）。
 */
export function validateScenarioInput(
  input: unknown,
): ScenarioValidationResult {
  const parsed = scenarioSchema.safeParse(input);
  if (!parsed.success) {
    return {
      valid: false,
      warnings: [],
      issues: parsed.error.issues.map(issue => ({
        path: issue.path.join('.') || '(root)',
        message: issue.message,
      })),
    };
  }

  const scenario = parsed.data;
  const warnings: ScenarioValidationIssue[] = [];
  const seenStepIds = new Set<string>();
  const knownSaved = new Set<string>();
  const secretNames = new Set(Object.keys(scenario.secrets ?? {}));

  scenario.actions.forEach((action, index) => {
    const prefix = `actions[${index}]`;
    if (action.stepId) {
      if (seenStepIds.has(action.stepId)) {
        warnings.push({
          path: `${prefix}.stepId`,
          message: `重复的 stepId: ${action.stepId}`,
        });
      }
      seenStepIds.add(action.stepId);
    }

    for (const {path, value} of collectValueSources(action)) {
      if (value.source === 'saved' && !knownSaved.has(value.name)) {
        warnings.push({
          path: `${prefix}.${path}`,
          message: `引用了尚未保存的 saved 值: ${value.name}`,
        });
      }
      if (value.source === 'secret' && !secretNames.has(value.name)) {
        warnings.push({
          path: `${prefix}.${path}`,
          message: `引用了未在 secrets 中声明的 secret: ${value.name}`,
        });
      }
    }

    if (action.action === 'request' && action.saveResponse) {
      knownSaved.add(action.saveResponse.as);
    }
  });

  return {valid: true, scenario, warnings, issues: []};
}
