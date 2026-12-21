/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * 声明式场景执行器。
 *
 * 执行器不直接依赖 patchright/daemon 上下文：页面能力由 `ScenarioAdapter` 注入，
 * 便于单测与跨工具复用。
 */

import {withTimeout} from '../../utils/withTimeout.js';

import type {Scenario, ScenarioAction, ScenarioLocator} from './schema.js';
import {
  resolveScenarioValue,
  saveResponseValue,
  ScenarioValueError,
  type ScenarioValueContext,
} from './values.js';

export const DEFAULT_STEP_TIMEOUT_MS = 30_000;

export interface ScenarioLocatorTarget {
  click(): Promise<void>;
  fill(value: string): Promise<void>;
  press(key: string): Promise<void>;
  waitFor(options: {
    state?: 'attached' | 'visible';
    timeout?: number;
  }): Promise<void>;
}

export interface ScenarioNetworkRecord {
  url: string;
  method: string;
  resourceType?: string;
  status?: number;
  timestamp?: number;
  failure?: string;
}

export interface ScenarioConsoleRecord {
  type: string;
  text: string;
  url?: string;
  lineNumber?: number;
  timestamp?: number;
}

export interface ScenarioRequestInput {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: string;
}

export interface ScenarioRequestResponse {
  status: number;
  url: string;
  headers?: Record<string, string>;
  bodyText: string;
  json?: unknown;
}

export interface ScenarioAdapter {
  goto(
    url: string,
    waitUntil: 'commit' | 'domcontentloaded' | 'load',
    timeoutMs: number,
  ): Promise<void>;
  resolveLocator(locator: ScenarioLocator): ScenarioLocatorTarget;
  waitForText(params: {
    text: string[];
    timeoutMs?: number;
    visible?: boolean;
  }): Promise<void>;
  waitForTimeout(ms: number): Promise<void>;
  request(input: ScenarioRequestInput): Promise<ScenarioRequestResponse>;
  getCookies(): Promise<Record<string, string>>;
  setStorage(
    kind: 'local' | 'session',
    entries: Record<string, string>,
  ): Promise<void>;
  getCurrentUrl(): string;
  getTitle(): Promise<string>;
  getNetworkRecords(): Promise<ScenarioNetworkRecord[]>;
  getConsoleRecords(): ScenarioConsoleRecord[];
}

export interface ScenarioStepResult {
  index: number;
  stepId: string;
  action: string;
  status: 'ok' | 'failed' | 'skipped';
  durationMs: number;
  detail?: Record<string, unknown>;
  error?: string;
}

export interface ScenarioResult {
  name?: string;
  startUrl: string;
  finalUrl?: string;
  title?: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  status: 'ok' | 'failed';
  steps: ScenarioStepResult[];
  savedValues: Record<string, string | number>;
  capture?: {
    network?: ScenarioNetworkRecord[];
    console?: ScenarioConsoleRecord[];
  };
  error?: string;
}

export interface RunScenarioOptions {
  stepTimeoutMs?: number;
}

function actionLabel(action: ScenarioAction, index: number): string {
  return action.stepId ?? `${index + 1}:${action.action}`;
}

function describeLocator(locator: ScenarioLocator): string {
  return locator.uid ? `uid=${locator.uid}` : `selector=${locator.selector}`;
}

export async function runScenario(
  scenario: Scenario,
  adapter: ScenarioAdapter,
  options: RunScenarioOptions = {},
): Promise<ScenarioResult> {
  const stepTimeoutMs = options.stepTimeoutMs ?? DEFAULT_STEP_TIMEOUT_MS;
  const startedAt = new Date();
  const valueContext: ScenarioValueContext = {
    cookies: {},
    saved: new Map(),
    secrets: {...(scenario.secrets ?? {})},
  };

  const steps: ScenarioStepResult[] = [];
  const networkBaseline = (await adapter.getNetworkRecords()).length;
  const consoleBaseline = adapter.getConsoleRecords().length;

  const cookiesLoaded = {value: false};
  const ensureCookies = async (): Promise<void> => {
    if (cookiesLoaded.value) return;
    valueContext.cookies = await adapter.getCookies();
    cookiesLoaded.value = true;
  };

  const resolveValue = async (
    source: Parameters<typeof resolveScenarioValue>[0],
  ): Promise<string> => {
    if (source.source === 'cookie') await ensureCookies();
    return resolveScenarioValue(source, valueContext);
  };

  let failureMessage: string | undefined;
  let finalUrl: string | undefined;
  let title: string | undefined;

  try {
    await withTimeout(
      adapter.goto(scenario.startUrl, 'domcontentloaded', stepTimeoutMs),
      stepTimeoutMs,
      `初始导航超时 (${stepTimeoutMs}ms)`,
    );

    if (scenario.storage?.local) {
      await adapter.setStorage('local', scenario.storage.local);
    }
    if (scenario.storage?.session) {
      await adapter.setStorage('session', scenario.storage.session);
    }
  } catch (error) {
    failureMessage = error instanceof Error ? error.message : String(error);
  }

  let aborted = failureMessage !== undefined;

  for (let index = 0; index < scenario.actions.length; index++) {
    const action = scenario.actions[index];
    const stepId = actionLabel(action, index);
    if (aborted) {
      steps.push({
        index,
        stepId,
        action: action.action,
        status: 'skipped',
        durationMs: 0,
      });
      continue;
    }

    const stepStart = Date.now();
    try {
      const detail = await executeStep(action, {
        adapter,
        resolveValue,
        ensureCookies,
        valueContext,
        stepTimeoutMs,
      });
      steps.push({
        index,
        stepId,
        action: action.action,
        status: 'ok',
        durationMs: Date.now() - stepStart,
        detail,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      steps.push({
        index,
        stepId,
        action: action.action,
        status: 'failed',
        durationMs: Date.now() - stepStart,
        error: message,
      });
      if (!failureMessage) failureMessage = `步骤 ${stepId} 失败: ${message}`;
      aborted = true;
    }
  }

  try {
    finalUrl = adapter.getCurrentUrl();
  } catch {
    finalUrl = undefined;
  }
  try {
    title = await adapter.getTitle();
  } catch {
    title = undefined;
  }

  const capture: ScenarioResult['capture'] = {};
  if (scenario.capture?.network) {
    capture.network = (await adapter.getNetworkRecords()).slice(
      networkBaseline,
    );
  }
  if (scenario.capture?.console) {
    capture.console = adapter.getConsoleRecords().slice(consoleBaseline);
  }

  const finishedAt = new Date();
  const savedValues: Record<string, string | number> = {};
  for (const [key, value] of valueContext.saved) {
    savedValues[key] = value;
  }

  return {
    ...(scenario.name ? {name: scenario.name} : {}),
    startUrl: scenario.startUrl,
    ...(finalUrl ? {finalUrl} : {}),
    ...(title ? {title} : {}),
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    durationMs: finishedAt.getTime() - startedAt.getTime(),
    status: failureMessage ? 'failed' : 'ok',
    steps,
    savedValues,
    ...(capture.network || capture.console ? {capture} : {}),
    ...(failureMessage ? {error: failureMessage} : {}),
  };
}

interface StepContext {
  adapter: ScenarioAdapter;
  resolveValue: (
    source: Parameters<typeof resolveScenarioValue>[0],
  ) => Promise<string>;
  ensureCookies: () => Promise<void>;
  valueContext: ScenarioValueContext;
  stepTimeoutMs: number;
}

async function executeStep(
  action: ScenarioAction,
  ctx: StepContext,
): Promise<Record<string, unknown> | undefined> {
  const {adapter, stepTimeoutMs} = ctx;

  switch (action.action) {
    case 'goto':
      await withTimeout(
        adapter.goto(
          action.url,
          action.waitUntil ?? 'domcontentloaded',
          stepTimeoutMs,
        ),
        stepTimeoutMs,
        `goto 超时 (${stepTimeoutMs}ms)`,
      );
      return {url: action.url};

    case 'click': {
      const target = adapter.resolveLocator(action.locator);
      await withTimeout(
        target.click(),
        stepTimeoutMs,
        `click 超时 (${stepTimeoutMs}ms)`,
      );
      return {locator: describeLocator(action.locator)};
    }

    case 'fill': {
      const value = await ctx.resolveValue(action.value);
      const target = adapter.resolveLocator(action.locator);
      await withTimeout(
        target.fill(value),
        stepTimeoutMs,
        `fill 超时 (${stepTimeoutMs}ms)`,
      );
      return {
        locator: describeLocator(action.locator),
        valueSource: action.value.source,
      };
    }

    case 'press': {
      const target = adapter.resolveLocator(action.locator);
      await withTimeout(
        target.press(action.key),
        stepTimeoutMs,
        `press 超时 (${stepTimeoutMs}ms)`,
      );
      return {locator: describeLocator(action.locator), key: action.key};
    }

    case 'wait_for_element': {
      const timeout = action.timeoutMs ?? stepTimeoutMs;
      const target = adapter.resolveLocator(action.locator);
      await withTimeout(
        target.waitFor({state: action.state ?? 'visible', timeout}),
        timeout + 1000,
        `wait_for_element 超时 (${timeout}ms)`,
      );
      return {
        locator: describeLocator(action.locator),
        state: action.state ?? 'visible',
      };
    }

    case 'wait_for_text': {
      const timeout = action.timeoutMs ?? stepTimeoutMs;
      const text = Array.isArray(action.text) ? action.text : [action.text];
      await withTimeout(
        adapter.waitForText({
          text,
          timeoutMs: timeout,
          visible: action.visible ?? false,
        }),
        timeout + 1000,
        `wait_for_text 超时 (${timeout}ms)`,
      );
      return {text, visible: action.visible ?? false};
    }

    case 'wait_for_timeout':
      await adapter.waitForTimeout(action.ms);
      return {ms: action.ms};

    case 'request': {
      const currentUrl = adapter.getCurrentUrl() || 'http://localhost/';
      const url = buildRequestUrl(action.path, currentUrl);
      const headers: Record<string, string> = {};
      for (const header of action.headers ?? []) {
        headers[header.name] = await ctx.resolveValue(header.value);
      }
      for (const item of action.query ?? []) {
        const value = await ctx.resolveValue(item.value);
        url.searchParams.append(item.name, value);
      }

      let body: string | undefined;
      if (action.body) {
        if (action.body.kind === 'json') {
          body = JSON.stringify(action.body.value);
          if (
            !Object.keys(headers).some(
              key => key.toLowerCase() === 'content-type',
            )
          ) {
            headers['content-type'] = 'application/json';
          }
        } else if (action.body.kind === 'text') {
          body = action.body.value;
        } else {
          body = await ctx.resolveValue(action.body.value);
        }
      }

      const response = await withTimeout(
        adapter.request({
          method: action.method,
          url: url.toString(),
          headers,
          ...(body !== undefined ? {body} : {}),
        }),
        stepTimeoutMs,
        `request 超时 (${stepTimeoutMs}ms)`,
      );

      const detail: Record<string, unknown> = {
        method: action.method,
        url: url.toString(),
        status: response.status,
        bytes: response.bodyText.length,
      };

      if (action.saveResponse) {
        let jsonValue = response.json;
        if (jsonValue === undefined) {
          try {
            jsonValue = JSON.parse(response.bodyText);
          } catch {
            throw new ScenarioValueError(
              `saveResponse(${action.saveResponse.as}) 需要 JSON 响应`,
            );
          }
        }
        const saved = saveResponseValue(
          ctx.valueContext,
          action.saveResponse.as,
          jsonValue,
          action.saveResponse.path,
        );
        detail['saved'] = {name: action.saveResponse.as, type: typeof saved};
      }

      return detail;
    }
  }
}

export function buildRequestUrl(rawPath: string, baseUrl: string): URL {
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(rawPath)) {
    return new URL(rawPath);
  }
  return new URL(rawPath, baseUrl);
}
