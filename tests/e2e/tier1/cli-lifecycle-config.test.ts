/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {after, before, describe, it} from 'node:test';
import {pathToFileURL} from 'node:url';

import {decode as decodeToon} from '@toon-format/toon';
import {chromium} from 'patchright';

import {
  pageSnapshot,
  resolveChromiumExecutable,
  startIsolatedBrowserSession,
} from '../helpers/browserFixture.js';
import {runCli, runCliJson} from '../helpers/cliRunner.js';
import {createIsolatedWorkspace, getRepoRoot} from '../helpers/envIsolation.js';
import {
  startFixtureServer,
  type FixtureServerHandle,
} from '../helpers/fixtureServer.js';

interface ManifestToolEntry {
  name: string;
  domain: string;
  profile: string;
  aliases?: string[];
}

interface ToolsManifest {
  version: number;
  count: number;
  tools: ManifestToolEntry[];
}

interface ToolResponseBody {
  structuredContent?: {
    success?: boolean;
    message?: string;
    tooltype?: string;
    result?: string;
    data?: Record<string, unknown> & {value?: unknown};
  };
}

function getEvalValue(res: {json: unknown}): unknown {
  return (res.json as ToolResponseBody).structuredContent?.data?.value;
}

async function runConfigJson(
  args: string[],
  envCtx: ReturnType<typeof createIsolatedWorkspace>,
): Promise<Record<string, unknown>> {
  const res = await runCli(['config', ...args], envCtx);
  assert.equal(
    res.status,
    0,
    `Expected exit 0 for "browsercli config ${args.join(' ')}", got ${res.status}.\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`,
  );
  assert.ok(
    res.json && typeof res.json === 'object',
    `Expected JSON output from config ${args.join(' ')}: ${res.stdout}`,
  );
  return res.json as Record<string, unknown>;
}

const VALID_CONFIG_KEYS = [
  'workerEntry',
  'headless',
  'cloak',
  'jsStealth',
  'fullStealthArgs',
  'minimalStealth',
  'browserUrl',
  'wsEndpoint',
  'executablePath',
  'isolate_workspace',
  'outputFormat',
] as const;

const DEPRECATED_CASES: Array<{cmd: string; expectedReplacement: string}> = [
  {cmd: 'open', expectedReplacement: 'browsercli start'},
  {cmd: 'close', expectedReplacement: 'browsercli stop'},
  {cmd: 'list', expectedReplacement: 'browsercli status'},
  {cmd: 'kill-all', expectedReplacement: 'browsercli stop --all'},
  {cmd: 'browser', expectedReplacement: 'browsercli start'},
  {cmd: 'step_into', expectedReplacement: 'debugger_step --direction into'},
  {cmd: 'step_over', expectedReplacement: 'debugger_step --direction over'},
  {cmd: 'step_out', expectedReplacement: 'debugger_step --direction out'},
  {cmd: 'hook_function', expectedReplacement: 'create_hook'},
  {cmd: 'list_hooks', expectedReplacement: 'list_created_hooks'},
  {cmd: 'unhook_function', expectedReplacement: 'remove_hook'},
  {cmd: 'search_in_scripts', expectedReplacement: 'search_in_sources'},
  {cmd: 'find_in_script', expectedReplacement: 'search_in_sources'},
  {cmd: 'inspect_locals', expectedReplacement: 'get_paused_info'},
  {cmd: 'video', expectedReplacement: 'screencast_start'},
];

describe('Tier 1: CLI Lifecycle, Config, Formats, Isolation & Shims (F1, F3, F4, F5, F8, F30)', () => {
  let server: FixtureServerHandle;

  before(async () => {
    server = await startFixtureServer();
  });

  after(async () => {
    await server.close();
  });

  it('F1 & F30: verifies package binaries, tools-manifest.json parity (107 tools, 28 domains), and chrome-devtools-frontend runtime shims', async () => {
    const repoRoot = getRepoRoot();
    const pkg = JSON.parse(
      fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf-8'),
    ) as {
      version: string;
      main: string;
      bin: Record<string, string>;
    };

    assert.equal(pkg.bin.browsercli, 'build/src/cli/bin/browsercli.js');
    assert.equal(pkg.bin['js-reverse-worker'], 'build/src/index.js');
    assert.equal(pkg.main, './build/src/index.js');
    assert.equal(
      fs.existsSync(path.join(repoRoot, 'build/src/cli/bin/browsercli.js')),
      true,
    );
    assert.equal(
      fs.existsSync(path.join(repoRoot, 'build/src/index.js')),
      true,
    );

    const manifestPath = path.join(
      repoRoot,
      'build/src/tools/tools-manifest.json',
    );
    const manifest = JSON.parse(
      fs.readFileSync(manifestPath, 'utf-8'),
    ) as ToolsManifest;

    assert.equal(manifest.version, 1);
    assert.equal(manifest.count, 107);
    assert.equal(manifest.tools.length, 107);

    const domains = new Set(manifest.tools.map(t => t.domain));
    assert.equal(domains.size, 28);

    const workflowTools = manifest.tools.filter(t => t.profile === 'workflow');
    const fullTools = manifest.tools.filter(t => t.profile === 'full');
    assert.equal(workflowTools.length, 64);
    assert.equal(fullTools.length, 43);

    const revealTool = manifest.tools.find(
      t => t.name === 'reveal_in_devtools',
    );
    assert.ok(revealTool);
    assert.equal(revealTool.domain, 'dom');
    assert.equal(revealTool.profile, 'full');

    const envCtx = createIsolatedWorkspace('f1-bin');
    try {
      const verRes = await runCli(['--version'], envCtx, {omitSession: true});
      assert.equal(verRes.status, 0);
      assert.ok(verRes.stdout.includes(pkg.version));

      const helpRes = await runCli(['--help'], envCtx, {omitSession: true});
      assert.equal(helpRes.status, 0);
      for (const topCmd of ['start', 'stop', 'status', 'config']) {
        assert.ok(
          helpRes.stdout.includes(topCmd),
          `Expected --help to include ${topCmd}`,
        );
      }

      const wfSession = await startIsolatedBrowserSession('f1-wf', {
        profile: 'workflow',
        initialUrl: `${server.baseUrl}/`,
      });
      try {
        const wfToolBlocked = await runCli(
          ['reveal_in_devtools', '#main-heading', '--durationMs', '200'],
          wfSession.envCtx,
        );
        assert.notEqual(wfToolBlocked.status, 0);
        assert.ok(
          wfToolBlocked.stderr.includes('TOOL_NOT_FOUND') ||
            wfToolBlocked.stderr.includes('未知工具') ||
            wfToolBlocked.stderr.includes('not found'),
          `Expected workflow profile to block full-only tool, got stderr: ${wfToolBlocked.stderr}`,
        );
      } finally {
        await wfSession.stop();
      }
    } finally {
      await envCtx.cleanup();
    }

    const cdpShimRoot = path.join(
      repoRoot,
      'build/node_modules/chrome-devtools-frontend',
    );
    const mcpUrl = pathToFileURL(path.join(cdpShimRoot, 'mcp/mcp.js')).href;
    const localesUrl = pathToFileURL(
      path.join(cdpShimRoot, 'front_end/core/i18n/locales.js'),
    ).href;
    const runtimeUrl = pathToFileURL(
      path.join(cdpShimRoot, 'front_end/core/root/Runtime.js'),
    ).href;
    const cmUrl = pathToFileURL(
      path.join(
        cdpShimRoot,
        'front_end/third_party/codemirror.next/codemirror.next.js',
      ),
    ).href;

    const mcpMod = (await import(mcpUrl)) as {
      PerformanceTraceFormatter: new () => {formatTraceSummary: () => string};
      PerformanceInsightFormatter: new (
        parsed: unknown,
        insight: {name: string},
      ) => {formatInsight: () => string};
    };
    const traceSummary =
      new mcpMod.PerformanceTraceFormatter().formatTraceSummary();
    assert.ok(traceSummary.length > 0);
    const insightText = new mcpMod.PerformanceInsightFormatter(
      {},
      {name: 'LCPBreakdown'},
    ).formatInsight();
    assert.ok(insightText.includes('LCPBreakdown'));

    const localesMod = (await import(localesUrl)) as {LOCALES: string[]};
    assert.ok(Array.isArray(localesMod.LOCALES));
    assert.ok(localesMod.LOCALES.includes('en-US'));

    const runtimeMod = (await import(runtimeUrl)) as {
      getChromeVersion: () => string;
    };
    assert.equal(typeof runtimeMod.getChromeVersion(), 'string');

    const cmMod = (await import(cmUrl)) as {default: Record<string, unknown>};
    assert.equal(typeof cmMod.default, 'object');
  });

  it('F3: exercises config subcommands (init/set/get/unset/list/show) across all 11 VALID_CONFIG_KEYS and validation errors', async () => {
    const envCtx = createIsolatedWorkspace('f3-cfg', {
      BROWSERCLI_NO_CONFIG_DISCOVERY: undefined,
    });
    try {
      const init1Json = (await runConfigJson(['--init'], envCtx)) as {
        action: string;
        created: boolean;
      };
      assert.equal(init1Json.action, 'init');
      assert.equal(init1Json.created, true);

      const init2Json = (await runConfigJson(['init'], envCtx)) as {
        action: string;
        created: boolean;
      };
      assert.equal(init2Json.created, false);

      const keyValues: Record<
        (typeof VALID_CONFIG_KEYS)[number],
        {raw: string; expected: string | boolean}
      > = {
        workerEntry: {raw: envCtx.daemonEntry, expected: envCtx.daemonEntry},
        headless: {raw: 'true', expected: true},
        cloak: {raw: 'false', expected: false},
        jsStealth: {raw: 'true', expected: true},
        fullStealthArgs: {raw: 'false', expected: false},
        minimalStealth: {raw: 'true', expected: true},
        browserUrl: {
          raw: 'http://127.0.0.1:9222',
          expected: 'http://127.0.0.1:9222',
        },
        wsEndpoint: {
          raw: 'ws://127.0.0.1:9222/devtools/browser/abc',
          expected: 'ws://127.0.0.1:9222/devtools/browser/abc',
        },
        executablePath: {raw: '/custom/chrome', expected: '/custom/chrome'},
        isolate_workspace: {raw: 'true', expected: true},
        outputFormat: {raw: 'json', expected: 'json'},
      };

      for (const key of VALID_CONFIG_KEYS) {
        const {raw, expected} = keyValues[key];
        const setJson = (await runConfigJson(
          ['set', `${key}=${raw}`],
          envCtx,
        )) as {
          action: string;
          key: string;
          value: string | boolean;
        };
        assert.equal(setJson.action, 'set');
        assert.equal(setJson.key, key);
        assert.equal(setJson.value, expected);

        const getJson = (await runConfigJson(['--get', key], envCtx)) as {
          action: string;
          key: string;
          value: string | boolean | null;
        };
        assert.equal(getJson.action, 'get');
        assert.equal(getJson.key, key);
        assert.equal(getJson.value, expected);
      }

      for (const fmt of ['md', 'json', 'toon']) {
        const fmtSet = (await runConfigJson(
          ['--set', `outputFormat=${fmt}`],
          envCtx,
        )) as {value: string};
        assert.equal(fmtSet.value, fmt);
      }

      const badFmt = await runCli(
        ['config', '--set', 'outputFormat=yaml'],
        envCtx,
      );
      assert.notEqual(badFmt.status, 0);
      assert.ok(badFmt.stderr.includes('VALIDATION_ERROR'));

      const badKey = await runCli(
        ['config', '--set', 'unknownKey=123'],
        envCtx,
      );
      assert.notEqual(badKey.status, 0);
      assert.ok(badKey.stderr.includes('VALIDATION_ERROR'));

      const badEq = await runCli(['config', 'set', 'headless'], envCtx);
      assert.notEqual(badEq.status, 0);
      assert.ok(badEq.stderr.includes('VALIDATION_ERROR'));

      const listJson = (await runConfigJson(['--list'], envCtx)) as {
        action: string;
        exists: boolean;
      };
      assert.equal(listJson.action, 'list');
      assert.equal(listJson.exists, true);

      const showJson = (await runConfigJson([], envCtx)) as {
        action: string;
        resolved: Record<string, unknown>;
      };
      assert.equal(showJson.action, 'show');
      assert.equal(showJson.resolved.outputFormat, 'toon');

      const unsetJson = (await runConfigJson(
        ['--unset', 'browserUrl'],
        envCtx,
      )) as {
        action: string;
        key: string;
        deleted: boolean;
      };
      assert.equal(unsetJson.action, 'unset');
      assert.equal(unsetJson.deleted, true);

      const afterUnset = (await runConfigJson(
        ['get', 'browserUrl'],
        envCtx,
      )) as {value: unknown};
      assert.equal(afterUnset.value, null);
    } finally {
      await envCtx.cleanup();
    }
  });

  it('reuses the foreground tab and applies --viewport when attaching to a configured browser', async () => {
    const workspace = createIsolatedWorkspace('remote-viewport', {
      BROWSER_AUTO_CONNECT: undefined,
      BROWSER_CHANNEL: undefined,
      BROWSER_URL: undefined,
      BROWSER_WS_ENDPOINT: undefined,
      BROWSER_ISOLATED: undefined,
    });
    const profile = path.join(workspace.rootDir, 'profile');
    try {
      const context = await chromium.launchPersistentContext(profile, {
        executablePath: resolveChromiumExecutable(),
        headless: true,
        viewport: null,
        args: ['--remote-debugging-port=0'],
      });
      try {
        const first = context.pages()[0]!;
        const second = await context.newPage();
        const foreground = await context.newPage();
        await foreground.goto(server.baseUrl + '/#foreground');
        await foreground.evaluate(() =>
          localStorage.setItem('test-key', 'shared'),
        );
        await foreground.bringToFront();
        const cdp = await context.newCDPSession(foreground);
        const pageWindows = async () => {
          const {targetInfos} = await cdp.send('Target.getTargets');
          const tabs = targetInfos.filter(target => target.type === 'page');
          return Promise.all(
            tabs.map(async ({targetId}) => {
              const {windowId} = await cdp.send('Browser.getWindowForTarget', {
                targetId,
              });
              return {targetId, windowId};
            }),
          );
        };
        const originalWindows = new Set(await pageWindows());
        const [port] = fs
          .readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8')
          .split('\n');
        const config = path.join(workspace.configDir, 'remote.json');
        fs.writeFileSync(
          config,
          JSON.stringify({browserUrl: 'http://127.0.0.1:' + port}),
        );

        await runCliJson(
          ['start', '--config', config, '--viewport=1103x719'],
          workspace,
        );
        const dimensions = await runCliJson(
          [
            'evaluate_script',
            '() => [location.hash, window.innerWidth, window.innerHeight]',
          ],
          workspace,
        );
        assert.deepEqual(getEvalValue(dimensions), ['#foreground', 1103, 719]);
        assert.equal((await pageSnapshot(workspace)).ids.length, 3);
        assert.deepEqual(new Set(await pageWindows()), originalWindows);
        await cdp.detach();
        await second.bringToFront();
        const readHash = async () =>
          getEvalValue(
            await runCliJson(
              ['evaluate_script', '() => location.hash'],
              workspace,
            ),
          );
        assert.equal(await readHash(), '#foreground');
        await second.goto(server.baseUrl + '/#second');
        await foreground.close();
        assert.equal(await readHash(), '#second');
        await runCliJson(['new_page', server.baseUrl], workspace);
        const stored = await runCliJson(
          ['evaluate_script', '() => localStorage.getItem("test-key")'],
          workspace,
        );
        assert.equal(getEvalValue(stored), 'shared');
        await runCliJson(['stop'], workspace);
        assert.equal(first.isClosed(), false);
        assert.equal(second.isClosed(), false);
      } finally {
        await context.close();
      }
    } finally {
      await workspace.cleanup();
    }
  });

  it('F3 & F5: manages multi-session registry, workspace isolation, and targeted stop -s', async () => {
    const exe = resolveChromiumExecutable();
    const envCtx = createIsolatedWorkspace('f5-multi');
    const sessA = `${envCtx.sessionName}-a`;
    const sessB = `${envCtx.sessionName}-b`;

    const unisolatedCtx = createIsolatedWorkspace('f5-global', {
      BROWSERCLI_WORKSPACE: undefined,
      BROWSERCLI_ISOLATE_WORKSPACE: undefined,
    });

    try {
      const startA = await runCliJson(
        [
          '-s',
          sessA,
          'start',
          '--headless',
          '--isolated',
          '--executablePath',
          exe,
        ],
        envCtx,
      );
      const aJson = startA.json as {
        action: string;
        session: string;
        socketPath: string;
        browser: {connected: boolean; mode: string};
      };
      assert.equal(aJson.action, 'start');
      assert.equal(aJson.session, sessA);
      assert.equal(aJson.browser.connected, true);
      assert.equal(aJson.socketPath.includes('-global-'), false);

      const startB = await runCliJson(
        [
          '-s',
          sessB,
          'start',
          '--headless',
          '--isolated',
          '--executablePath',
          exe,
        ],
        envCtx,
      );
      const bJson = startB.json as {session: string; socketPath: string};
      assert.equal(bJson.session, sessB);
      assert.notEqual(aJson.socketPath, bJson.socketPath);

      const statusRes = await runCliJson(['-s', sessA, 'status'], envCtx);
      const statusJson = statusRes.json as {
        online: boolean;
        totalOnline: number;
        sessions: Array<{session: string; status: string}>;
      };
      assert.equal(statusJson.online, true);
      assert.equal(statusJson.totalOnline, 2);
      const openNames = statusJson.sessions
        .filter(s => s.status === 'open')
        .map(s => s.session);
      assert.ok(openNames.includes(sessA));
      assert.ok(openNames.includes(sessB));

      const stopA = await runCliJson(['-s', sessA, 'stop'], envCtx);
      assert.equal((stopA.json as {stopped: boolean}).stopped, true);

      const statusAfterA = await runCliJson(['-s', sessB, 'status'], envCtx);
      const afterAJson = statusAfterA.json as {
        online: boolean;
        totalOnline: number;
      };
      assert.equal(afterAJson.online, true);
      assert.equal(afterAJson.totalOnline, 1);

      const stopB = await runCliJson(['-s', sessB, 'stop'], envCtx);
      assert.equal((stopB.json as {stopped: boolean}).stopped, true);

      const unisoStart = await runCliJson(
        ['start', '--headless', '--isolated', '--executablePath', exe],
        unisolatedCtx,
      );
      const unisoJson = unisoStart.json as {socketPath: string};
      const expectedGlobalSocketHash = crypto
        .createHash('sha1')
        .update(path.resolve(unisolatedCtx.daemonDir))
        .digest('hex')
        .slice(0, 16);
      assert.ok(
        fs.existsSync(
          path.join(
            unisolatedCtx.daemonDir,
            'global',
            `${unisolatedCtx.sessionName}.session`,
          ),
        ),
        `Expected global session registry entry under ${path.join(unisolatedCtx.daemonDir, 'global')}`,
      );
      assert.ok(
        unisoJson.socketPath.includes(
          `browsercli-${expectedGlobalSocketHash}-`,
        ),
        `Expected custom-daemon global pipe/socket path with hash ${expectedGlobalSocketHash}, got ${unisoJson.socketPath}`,
      );
      await runCliJson(['stop'], unisolatedCtx);
    } finally {
      await unisolatedCtx.cleanup();
      await envCtx.cleanup();
    }
  });

  it('F8: launches with stealth options (--jsStealth, --fullStealthArgs, --minimalStealth)', async () => {
    const exe = resolveChromiumExecutable();
    for (const flag of [
      '--jsStealth',
      '--fullStealthArgs',
      '--minimalStealth',
    ]) {
      const session = await startIsolatedBrowserSession('f8-stealth', {
        initialUrl: `${server.baseUrl}/`,
        extraStartFlags: [flag],
      });
      try {
        assert.equal(session.executablePath, exe);
        const evalRes = await runCliJson(
          [
            'evaluate_script',
            '() => ({webdriver: navigator.webdriver, languages: navigator.languages, plugins: navigator.plugins.length})',
          ],
          session.envCtx,
        );
        const val = getEvalValue(evalRes) as {
          webdriver: boolean;
          languages: string[];
          plugins: number;
        };
        assert.equal(val.webdriver, false);
        assert.ok(Array.isArray(val.languages));
        assert.ok(val.languages.length > 0);
      } finally {
        await session.stop();
      }
    }
  });

  it('F4: covers output formats, input precedence, positional overrides, aliases, * fallback, and all 15 deprecated hints', async () => {
    const session = await startIsolatedBrowserSession('f4-cli', {
      initialUrl: `${server.baseUrl}/`,
      envOverrides: {BROWSERCLI_NO_CONFIG_DISCOVERY: undefined},
    });
    const envCtx = session.envCtx;

    try {
      // Output formats & precedence
      await runConfigJson(['--set', 'outputFormat=md'], envCtx);

      const cfgMdRes = await runCli(
        ['evaluate_script', '() => ({fmt: "cfg-md"})'],
        envCtx,
      );
      assert.equal(cfgMdRes.status, 0);
      assert.ok(cfgMdRes.stdout.includes('# evaluate_script'));
      assert.ok(cfgMdRes.stdout.includes('```json'));

      const envToonRes = await runCli(
        ['evaluate_script', '() => ({fmt: "env-toon"})'],
        envCtx,
        {envOverrides: {BROWSERCLI_OUTPUT_FORMAT: 'toon'}},
      );
      assert.equal(envToonRes.status, 0);
      assert.ok(envToonRes.stdout.includes('# evaluate_script'));
      assert.equal(envToonRes.stdout.includes('```json'), false);

      const flagJsonRes = await runCli(
        ['evaluate_script', '() => ({fmt: "flag-json"})', '--json'],
        envCtx,
        {envOverrides: {BROWSERCLI_OUTPUT_FORMAT: 'toon'}},
      );
      assert.equal(flagJsonRes.status, 0);
      assert.equal(
        (getEvalValue(flagJsonRes) as {fmt: string}).fmt,
        'flag-json',
      );

      const explicitToonRes = await runCli(
        [
          'evaluate_script',
          '() => ({fmt: "explicit-toon", n: 7})',
          '--output-format',
          'toon',
        ],
        envCtx,
      );
      assert.equal(explicitToonRes.status, 0);
      const toonAllLines = explicitToonRes.stdout.split(/\r?\n/);
      const toonStartIdx = toonAllLines.findIndex(l =>
        /^[a-zA-Z_][a-zA-Z0-9_]*:/.test(l),
      );
      assert.ok(
        toonStartIdx >= 0,
        `Expected TOON key-value payload in stdout:\n${explicitToonRes.stdout}`,
      );
      const toonLines = toonAllLines.slice(toonStartIdx).join('\n');
      const decoded = decodeToon(toonLines) as {
        value?: {fmt?: string; n?: number};
      };
      assert.equal(decoded.value?.fmt, 'explicit-toon');
      assert.equal(decoded.value?.n, 7);

      const conflictFmt = await runCli(
        ['evaluate_script', '() => 1', '--json', '--toon'],
        envCtx,
      );
      assert.notEqual(conflictFmt.status, 0);
      assert.ok(conflictFmt.stderr.includes('VALIDATION_ERROR'));

      // Input precedence: --flag > --data > --file (.json & .js) > --stdin
      const jsonFile = path.join(envCtx.workspaceDir, 'args.json');
      fs.writeFileSync(
        jsonFile,
        JSON.stringify({function: '() => "from-json-file"'}),
        'utf-8',
      );
      const jsFile = path.join(envCtx.workspaceDir, 'script.js');
      fs.writeFileSync(jsFile, '() => "from-js-file"', 'utf-8');

      const fromStdin = await runCliJson(
        ['evaluate_script', '--stdin'],
        envCtx,
        {stdin: JSON.stringify({function: '() => "from-stdin"'})},
      );
      assert.equal(getEvalValue(fromStdin), 'from-stdin');

      const fileOverStdin = await runCliJson(
        ['evaluate_script', '--stdin', '--file', jsonFile],
        envCtx,
        {stdin: JSON.stringify({function: '() => "from-stdin"'})},
      );
      assert.equal(getEvalValue(fileOverStdin), 'from-json-file');

      const jsFileRes = await runCliJson(
        ['evaluate_script', '--file', jsFile],
        envCtx,
      );
      assert.equal(getEvalValue(jsFileRes), 'from-js-file');

      const dataOverFile = await runCliJson(
        [
          'evaluate_script',
          '--file',
          jsFile,
          '--data',
          JSON.stringify({function: '() => "from-data"'}),
        ],
        envCtx,
      );
      assert.equal(getEvalValue(dataOverFile), 'from-data');

      const flagOverData = await runCliJson(
        [
          'evaluate_script',
          '--data',
          JSON.stringify({function: '() => "from-data"'}),
          '--function',
          '() => "from-flag"',
        ],
        envCtx,
      );
      assert.equal(getEvalValue(flagOverData), 'from-flag');

      // Positional overrides, kebab-case & aliases
      const posEval = await runCliJson(
        ['evaluate_script', '() => 6 * 7'],
        envCtx,
      );
      assert.equal(getEvalValue(posEval), 42);

      const kebabEval = await runCliJson(
        ['evaluate-script', '() => "kebab-ok"'],
        envCtx,
      );
      assert.equal(getEvalValue(kebabEval), 'kebab-ok');

      const aliasListBp = await runCliJson(
        ['debugger_list_breakpoints'],
        envCtx,
      );
      assert.ok(
        Array.isArray(
          (
            (aliasListBp.json as ToolResponseBody).structuredContent?.data as {
              breakpoints?: unknown[];
            }
          )?.breakpoints,
        ),
      );

      await runCliJson(['click', '#btn-click'], envCtx);
      const afterClick = await runCliJson(
        ['evaluate_script', '() => window.__clicked'],
        envCtx,
      );
      assert.equal(getEvalValue(afterClick), 1);

      await runCliJson(['get_css_styles', '#status-text'], envCtx);
      await runCliJson(['click_at', '10', '10'], envCtx);
      await runCliJson(['navigate_page', `${server.baseUrl}/form`], envCtx);
      await runCliJson(['fill', '#name-input', 'PosAlice'], envCtx);
      await runCliJson(['navigate_page', 'reload'], envCtx);

      // * fallback for unknown tool & bare command error
      const unknownCmd = await runCli(['evaluate_nonexistent'], envCtx);
      assert.notEqual(unknownCmd.status, 0);
      assert.ok(unknownCmd.stderr.includes('UNKNOWN_TOOL'));

      const bareCmd = await runCli([], envCtx, {omitSession: true});
      assert.notEqual(bareCmd.status, 0);

      // All 15 deprecated hints (COMMAND_DEPRECATED)
      for (const dep of DEPRECATED_CASES) {
        const depRes = await runCli([dep.cmd], envCtx);
        assert.notEqual(
          depRes.status,
          0,
          `Expected non-zero exit for deprecated command ${dep.cmd}`,
        );
        assert.ok(
          depRes.stderr.includes('COMMAND_DEPRECATED'),
          `Expected COMMAND_DEPRECATED for ${dep.cmd}, got stderr: ${depRes.stderr}`,
        );
        assert.ok(
          depRes.stderr.includes(dep.expectedReplacement),
          `Expected replacement "${dep.expectedReplacement}" for ${dep.cmd}, got stderr: ${depRes.stderr}`,
        );
      }
    } finally {
      await session.stop();
    }
  });
});
