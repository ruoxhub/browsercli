# Test entry points

- Use `tests/unit/helpers/fakeBrowserFixtures.ts` for SessionContext and BrowserPage fixtures. Pass `request.page` explicitly in handler tests. Exercise selection and missing pages through ToolExecutor in `tests/unit/worker/PageIdRouting.test.ts`.
- For CLI lifecycle and IPC, use `tests/integration/daemonSocket.integration.test.ts`. For real browser sessions, reuse `tests/e2e/helpers/envIsolation.ts` and `browserFixture.ts`.
- After building, run `RUN_BROWSER_TESTS=true CHROME_PATH=/path/to/chrome npm run test:browser:no-build` for the Chromium lifecycle, locator and script recovery suites.
- Register new browser suites in `scripts/browser-tests.ts`. See [browser tests](../docs/reference/browser-tests.md) for CI coverage, browser versions and comparing full runs.
