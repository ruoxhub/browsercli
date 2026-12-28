/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {after, before, describe, it} from 'node:test';

import {chromium, type Browser, type Page} from 'patchright';

import {listEventListenersTool} from '../../../src/tools/coverage.js';
import {monitorEvents} from '../../../src/tools/debugger.js';
import {queryDom} from '../../../src/tools/dom.js';
import {click} from '../../../src/tools/input.js';
import {waitForElement} from '../../../src/tools/page.js';
import {ErrorCodes, ToolError} from '../../../src/utils/errors.js';
import {createFakeResponse} from '../helpers/fakeBrowserFixtures.js';

// 真实浏览器依赖：与 BrowserManager.test.ts 一致，需显式开启 RUN_BROWSER_TESTS=true
const runBrowserTests = process.env.RUN_BROWSER_TESTS === 'true';

describe(
  'locator layer and element error classification e2e',
  {skip: !runBrowserTests},
  () => {
    let browser: Browser;
    let page: Page;

    function makeHarness() {
      const output = createFakeResponse();
      return {
        response: output.response,
        get content() {
          return output.content;
        },
        page: {
          rawPage: page,
          getSelectedFrameOrNull: () => page.mainFrame(),
        },
      };
    }

    before(async () => {
      browser = await chromium.launch({
        headless: true,
        executablePath: process.env.CHROME_PATH,
      });
      page = await browser.newPage();
    });

    after(async () => {
      await browser.close();
    });

    it('successfully clicks with .btn, role=, and text= locators', async () => {
      await page.setContent(`
      <!DOCTYPE html>
      <html>
        <body>
          <button id="target" class="btn">Submit</button>
        </body>
      </html>
    `);
      await page.evaluate(() => {
        (window as unknown as {clicked: number}).clicked = 0;
        document.querySelector('#target')?.addEventListener('click', () => {
          (window as unknown as {clicked: number}).clicked += 1;
        });
      });

      const harness = makeHarness();

      // 1. CSS
      await click.handler(
        {page: harness.page, params: {selector: '.btn'}} as never,
        harness.response as never,
        {} as never,
      );
      let clicked = await page.evaluate(
        () => (window as unknown as {clicked: number}).clicked,
      );
      assert.equal(clicked, 1);

      // 2. role=
      await click.handler(
        {
          page: harness.page,
          params: {selector: 'role=button[name="Submit"]'},
        } as never,
        harness.response as never,
        {} as never,
      );
      clicked = await page.evaluate(
        () => (window as unknown as {clicked: number}).clicked,
      );
      assert.equal(clicked, 2);

      // 3. text=
      await click.handler(
        {page: harness.page, params: {selector: 'text=Submit'}} as never,
        harness.response as never,
        {} as never,
      );
      clicked = await page.evaluate(
        () => (window as unknown as {clicked: number}).clicked,
      );
      assert.equal(clicked, 3);
    });

    it('counts all listeners on the located element before limiting details', async () => {
      await page.setContent(`<button id="listen">Listen</button>
        <script>
          for (const type of ['click', 'constructor', '__proto__']) {
            document.querySelector('#listen').addEventListener(type, () => {});
          }
        </script>`);
      const harness = makeHarness();
      await listEventListenersTool.handler(
        {
          page: harness.page,
          params: {selector: '#listen', maxListeners: 1},
        } as never,
        harness.response,
        {} as never,
      );
      const {summary, listeners, truncated} = harness.content.data;
      assert.equal(listeners.length, 1);
      assert.equal(truncated, true);
      assert.equal(summary.total, 3);
      assert.equal(summary.byType.constructor, 1);
      assert.equal(summary.byType['__proto__'], 1);
    });

    it('throws ELEMENT_LOCATOR_AMBIGUOUS with retryable=false on multi-match', async () => {
      await page.setContent(`
      <!DOCTYPE html>
      <html>
        <body>
          <button class="dup">Save</button>
          <button class="dup">Save</button>
        </body>
      </html>
    `);

      const harness = makeHarness();

      await assert.rejects(
        async () => {
          await click.handler(
            {
              page: harness.page,
              params: {selector: 'role=button[name="Save"]', timeoutMs: 500},
            } as never,
            harness.response as never,
            {} as never,
          );
        },
        (error: unknown) => {
          assert.equal(error instanceof ToolError, true);
          const toolErr = error as ToolError;
          assert.equal(toolErr.code, ErrorCodes.ELEMENT_LOCATOR_AMBIGUOUS);
          assert.equal(toolErr.retryable, false);
          assert.equal(toolErr.context?.candidatesCount, 2);
          return true;
        },
      );
    });

    it('successfully disambiguates multi-match using >> nth=1', async () => {
      await page.setContent(`
      <!DOCTYPE html>
      <html>
        <body>
          <button id="b0">Save</button>
          <button id="b1">Save</button>
        </body>
      </html>
    `);
      await page.evaluate(() => {
        document.querySelector('#b0')?.addEventListener('click', () => {
          (window as unknown as {which: string}).which = 'b0';
        });
        document.querySelector('#b1')?.addEventListener('click', () => {
          (window as unknown as {which: string}).which = 'b1';
        });
      });

      const harness = makeHarness();

      await click.handler(
        {
          page: harness.page,
          params: {selector: 'role=button[name="Save"] >> nth=1'},
        } as never,
        harness.response as never,
        {} as never,
      );

      const which = await page.evaluate(
        () => (window as unknown as {which: string}).which,
      );
      assert.equal(which, 'b1');
    });

    it('query_dom returns null without auto-waiting or throwing on 0 matches', async () => {
      await page.setContent(`<html><body><p>Hello</p></body></html>`);
      const harness = makeHarness();

      const start = Date.now();
      await queryDom.handler(
        {
          page: harness.page,
          params: {selector: 'role=button[name="NonExistent"]', all: false},
        } as never,
        harness.response as never,
        {} as never,
      );
      const elapsed = Date.now() - start;

      assert.equal(harness.content?.success, true);
      assert.equal(harness.content?.data, null);
      assert.equal(
        elapsed < 2000,
        true,
        'query_dom should return fast on 0 matches',
      );
    });

    it('wait_for_element returns TIMEOUT with retryable=true on non-existent element', async () => {
      await page.setContent(`<html><body><p>Empty</p></body></html>`);
      const harness = makeHarness();

      await assert.rejects(
        async () => {
          await waitForElement.handler(
            {
              page: harness.page,
              params: {selector: '#not-there', timeout: 100},
            } as never,
            harness.response as never,
            {} as never,
          );
        },
        (error: unknown) => {
          assert.equal(error instanceof ToolError, true);
          const toolErr = error as ToolError;
          assert.equal(toolErr.code, ErrorCodes.TIMEOUT);
          assert.equal(toolErr.retryable, true);
          return true;
        },
      );
    });

    it('monitor_events with default window selector continues to work', async () => {
      await page.setContent(
        `<html><body><div id="box">Click me</div></body></html>`,
      );
      const harness = makeHarness();

      await monitorEvents.handler(
        {
          page: harness.page,
          params: {selector: 'window', events: ['click']},
        } as never,
        harness.response as never,
        {} as never,
      );

      assert.equal(harness.content?.success, true);
    });
  },
);
