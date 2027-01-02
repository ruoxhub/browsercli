/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import {fillControl} from '../../modules/dom/formControl.js';
import type {
  ScenarioAdapter,
  ScenarioConsoleRecord,
  ScenarioNetworkRecord,
  ScenarioRequestInput,
  ScenarioRequestResponse,
} from '../../modules/scenario/runner.js';
import {createToolError, ErrorCodes} from '../../utils/errors.js';
import type {ContextPage} from '../ToolDefinition.js';

import {resolveTargetLocator} from './elementLocator.js';

/**
 * 基于 daemon 已连接页面构造场景执行适配器。
 */
export function createScenarioAdapter(page: ContextPage): ScenarioAdapter {
  const rawPage = page.rawPage;

  return {
    async goto(url, waitUntil, timeoutMs) {
      await rawPage.goto(url, {waitUntil, timeout: timeoutMs});
    },

    resolveLocator(locator) {
      const target = () =>
        resolveTargetLocator(page, {
          uid: locator.uid,
          selector: locator.selector,
          toolName: 'run_scenario',
        });
      return {
        async click() {
          const {locator: resolved} = await target();
          await resolved.click();
        },
        async fill(value: string) {
          const {locator: resolved, targetDescription} = await target();
          // 与 fill 工具同一控件分类：select / checkbox / ARIA toggle 不走裸 fill
          await resolved.waitFor?.({state: 'attached'});
          const {found} = await fillControl(resolved, value);
          if (!found) {
            throw createToolError(
              ErrorCodes.NOT_FOUND,
              `Element not found: ${targetDescription}`,
              {toolName: 'run_scenario', target: targetDescription},
            );
          }
        },
        async press(key: string) {
          const {locator: resolved} = await target();
          await resolved.press(key);
        },
        async waitFor(options) {
          const {locator: resolved} = await target();
          await resolved.waitFor(options);
        },
      };
    },

    async waitForText({text, timeoutMs, visible}) {
      await page.waitForTextOnPage({
        text,
        ...(timeoutMs !== undefined ? {timeout: timeoutMs} : {}),
        ...(visible !== undefined ? {visible} : {}),
      });
    },

    async waitForTimeout(ms) {
      await new Promise(resolve => setTimeout(resolve, ms));
    },

    async request(
      input: ScenarioRequestInput,
    ): Promise<ScenarioRequestResponse> {
      const result = await rawPage.evaluate(
        async params => {
          const response = await fetch(params.url, {
            method: params.method,
            headers: params.headers,
            ...(params.body !== null ? {body: params.body} : {}),
            credentials: 'include',
          });
          const bodyText = await response.text();
          const headers: Record<string, string> = {};
          response.headers.forEach((value, key) => {
            headers[key] = value;
          });
          return {
            status: response.status,
            url: response.url,
            headers,
            bodyText,
          };
        },
        {
          method: input.method,
          url: input.url,
          headers: input.headers,
          body: input.body ?? null,
        },
      );

      let json: unknown;
      try {
        json = JSON.parse(result.bodyText);
      } catch {
        json = undefined;
      }

      return {
        status: result.status,
        url: result.url,
        headers: result.headers,
        bodyText: result.bodyText,
        ...(json !== undefined ? {json} : {}),
      };
    },

    async getCookies() {
      const cookies = await rawPage.context().cookies(rawPage.url());
      const result: Record<string, string> = {};
      for (const cookie of cookies) {
        result[cookie.name] = cookie.value;
      }
      return result;
    },

    async setStorage(kind, entries) {
      await rawPage.evaluate(
        params => {
          const store =
            params.kind === 'local'
              ? window.localStorage
              : window.sessionStorage;
          for (const [key, value] of Object.entries(params.entries)) {
            store.setItem(key, value);
          }
        },
        {kind, entries},
      );
    },

    getCurrentUrl() {
      return rawPage.url();
    },

    async getTitle() {
      return await rawPage.title();
    },

    async getNetworkRecords(): Promise<ScenarioNetworkRecord[]> {
      const requests = page.getNetworkRequests();
      const records: ScenarioNetworkRecord[] = [];
      for (const request of requests) {
        const record: ScenarioNetworkRecord = {
          url: request.url(),
          method: request.method(),
          resourceType: request.resourceType(),
        };
        const failure = request.failure();
        if (failure) {
          record.failure = failure.errorText;
        }
        const response = await request
          .response()
          .then(res => res)
          .catch(() => null);
        if (response) {
          record.status = response.status();
        }
        records.push(record);
      }
      return records;
    },

    getConsoleRecords(): ScenarioConsoleRecord[] {
      const messages = page.getConsoleData();
      return messages.map(message => {
        if (message instanceof Error) {
          return {type: 'error', text: message.message};
        }
        const location = message.location();
        return {
          type: message.type(),
          text: message.text(),
          ...(location?.url ? {url: location.url} : {}),
          ...(location?.lineNumber !== undefined
            ? {lineNumber: location.lineNumber}
            : {}),
        };
      });
    },
  };
}
