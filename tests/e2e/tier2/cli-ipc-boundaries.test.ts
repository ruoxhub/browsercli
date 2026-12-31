/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {after, before, describe, it} from 'node:test';

import {
  resolveChromiumExecutable,
  startIsolatedBrowserSession,
} from '../helpers/browserFixture.js';
import {runCli, runCliJson} from '../helpers/cliRunner.js';
import {createIsolatedWorkspace} from '../helpers/envIsolation.js';
import {
  startFixtureServer,
  type FixtureServerHandle,
} from '../helpers/fixtureServer.js';
import {
  connectIpc,
  IpcRpcError,
  PROTOCOL_VERSION,
  type IpcEventMessage,
} from '../helpers/ipcClient.js';

interface StatusJson {
  online: boolean;
  session: string;
  current: unknown;
  browser: unknown;
  totalOnline: number;
  sessions: Array<{session: string; pid: number; status: string}>;
}

interface StartJson {
  action: string;
  session: string;
  pid: number;
  socketPath: string;
  browser?: {connected: boolean; mode: string};
}

interface ToolStructuredBody {
  structuredContent?: {
    success?: boolean;
    message?: string;
    data?: Record<string, unknown> & {value?: unknown};
  };
}

const ALL_15_DEPRECATED_CASES: Array<{cmd: string; replacement: string}> = [
  {cmd: 'open', replacement: 'browsercli start'},
  {cmd: 'close', replacement: 'browsercli stop'},
  {cmd: 'list', replacement: 'browsercli status'},
  {cmd: 'kill-all', replacement: 'browsercli stop --all'},
  {cmd: 'browser', replacement: 'browsercli start'},
  {cmd: 'step_into', replacement: 'debugger_step --direction into'},
  {cmd: 'step_over', replacement: 'debugger_step --direction over'},
  {cmd: 'step_out', replacement: 'debugger_step --direction out'},
  {cmd: 'hook_function', replacement: 'create_hook'},
  {cmd: 'list_hooks', replacement: 'list_created_hooks'},
  {cmd: 'unhook_function', replacement: 'remove_hook'},
  {cmd: 'search_in_scripts', replacement: 'search_in_sources'},
  {cmd: 'find_in_script', replacement: 'search_in_sources'},
  {cmd: 'inspect_locals', replacement: 'get_paused_info'},
  {cmd: 'video', replacement: 'screencast_start'},
];

function findSessionDir(daemonDir: string): string {
  const entries = fs.readdirSync(daemonDir, {withFileTypes: true});
  const sub = entries.find(e => e.isDirectory());
  if (sub) {
    return path.join(daemonDir, sub.name);
  }
  return daemonDir;
}

function getEvalValue(res: {json: unknown}): unknown {
  return (res.json as ToolStructuredBody).structuredContent?.data?.value;
}

describe('Tier 2: CLI, Config, Dynamic Dispatch, Isolation & IPC v1 Boundaries (F1-F8, F30)', () => {
  let server: FixtureServerHandle;

  before(async () => {
    server = await startFixtureServer();
  });

  after(async () => {
    await server.close();
  });

  it('F1 & F3: handles CLI lifecycle edges (stopped stop/status, daemon-only start, double-start restart, stale .session cleanup, bad start flags)', async () => {
    const envCtx = createIsolatedWorkspace('t2-life');
    try {
      // Bare command without subcommand -> exit 1
      const bareRes = await runCli([], envCtx, {omitSession: true});
      assert.equal(bareRes.status, 1);
      assert.ok(bareRes.stderr.includes('请指定子命令'));

      // status & stop when stopped -> exit 0
      const stoppedStatus = await runCliJson(['status'], envCtx);
      const stoppedJson = stoppedStatus.json as StatusJson;
      assert.equal(stoppedJson.online, false);
      assert.equal(stoppedJson.current, null);
      assert.equal(stoppedJson.browser, null);

      const stoppedStop = await runCliJson(['stop'], envCtx);
      assert.equal((stoppedStop.json as {stopped: boolean}).stopped, false);

      // start without explicit browser flags -> daemon-only start
      const start1 = await runCliJson(['start'], envCtx);
      const start1Json = start1.json as StartJson;
      assert.equal(start1Json.action, 'start');
      assert.equal(start1Json.browser, undefined);
      assert.ok(start1Json.pid > 0);

      const ipc1 = await connectIpc(start1Json.socketPath);
      try {
        const bStatus = await ipc1.call<{connected: boolean; mode: string}>(
          'browser.status',
        );
        assert.equal(bStatus.connected, false);
      } finally {
        ipc1.close();
      }

      // Double start on same session -> restarts with a new PID
      const start2 = await runCliJson(['start'], envCtx);
      const start2Json = start2.json as StartJson;
      assert.equal(start2Json.action, 'restart');
      assert.notEqual(start2Json.pid, start1Json.pid);

      await runCliJson(['stop'], envCtx);

      // Stale .session auto-cleanup via status and stop
      const sessDir = findSessionDir(envCtx.daemonDir);
      fs.mkdirSync(sessDir, {recursive: true});
      const staleFile = path.join(sessDir, `${envCtx.sessionName}.session`);
      fs.writeFileSync(
        staleFile,
        JSON.stringify({
          pid: 999999,
          protocol: PROTOCOL_VERSION,
          socketPath: start2Json.socketPath,
          name: envCtx.sessionName,
        }),
        'utf-8',
      );

      const staleStatus = await runCliJson(['status'], envCtx);
      const staleStatusJson = staleStatus.json as StatusJson;
      assert.equal(staleStatusJson.online, false);
      assert.ok(
        staleStatusJson.sessions.some(
          s => s.session === envCtx.sessionName && s.status === 'closed-stale',
        ),
      );
      assert.equal(fs.existsSync(staleFile), false);

      fs.writeFileSync(
        staleFile,
        JSON.stringify({
          pid: 999998,
          protocol: PROTOCOL_VERSION,
          socketPath: start2Json.socketPath,
          name: envCtx.sessionName,
        }),
        'utf-8',
      );
      const staleStop = await runCliJson(['stop'], envCtx);
      assert.equal((staleStop.json as {stopped: boolean}).stopped, true);
      assert.equal(fs.existsSync(staleFile), false);

      // start --config <missing-file> -> exit 1
      const missingCfg = path.join(envCtx.workspaceDir, 'missing-config.json');
      const badCfgStart = await runCli(
        ['start', '--config', missingCfg],
        envCtx,
      );
      assert.equal(badCfgStart.status, 1);
      assert.match(badCfgStart.stderr, /ENOENT|daemon 启动失败|Invalid JSON/i);

      // Conflicting target flags & invalid browserUrl / viewport -> exit 1
      const conflictStart = await runCli(
        [
          'start',
          '--browserUrl',
          'http://127.0.0.1:9222',
          '--wsEndpoint',
          'ws://127.0.0.1:9222/devtools/browser/abc',
        ],
        envCtx,
      );
      assert.equal(conflictStart.status, 1);
      assert.ok(conflictStart.stderr.includes('互斥'));

      const badUrlStart = await runCli(
        ['start', '--browserUrl', 'not-a-valid-url'],
        envCtx,
      );
      assert.equal(badUrlStart.status, 1);
      assert.ok(badUrlStart.stderr.includes('不是合法 URL'));

      const badViewportStart = await runCli(
        ['start', '--viewport', 'invalid-vp'],
        envCtx,
      );
      assert.equal(badViewportStart.status, 1);
      assert.ok(badViewportStart.stderr.includes('宽x高'));
    } finally {
      await envCtx.cleanup();
    }
  });

  it('F3: enforces config validation edges, config path fallthrough, and config precedence (CLI > env > config > defaults)', async () => {
    const envCtx = createIsolatedWorkspace('t2-cfg', {
      BROWSERCLI_NO_CONFIG_DISCOVERY: undefined,
    });
    try {
      const listBefore = await runCli(['config', 'list'], envCtx);
      assert.equal(listBefore.status, 0);
      assert.equal((listBefore.json as {exists: boolean}).exists, false);

      // config has no `path` subcommand — falls through to `show`
      const pathFallback = await runCli(['config', 'path'], envCtx);
      assert.equal(pathFallback.status, 0);
      assert.equal((pathFallback.json as {action: string}).action, 'show');

      const initRes = await runCli(['config', 'init'], envCtx);
      assert.equal(initRes.status, 0);
      assert.equal((initRes.json as {created: boolean}).created, true);

      // unset missing valid key -> deleted: false
      const unsetMissing = await runCli(
        ['config', 'unset', 'browserUrl'],
        envCtx,
      );
      assert.equal(unsetMissing.status, 0);
      assert.equal((unsetMissing.json as {deleted: boolean}).deleted, false);

      // Invalid keys & syntax
      for (const badArgs of [
        ['config', 'get', 'unknownKey'],
        ['config', 'unset', 'unknownKey'],
        ['config', 'set', 'unknownKey=1'],
        ['config', 'set', 'noEqualsSign'],
        ['config', 'set', 'outputFormat=yaml'],
      ]) {
        const res = await runCli(badArgs, envCtx);
        assert.equal(res.status, 1);
        assert.ok(
          res.stderr.includes('VALIDATION_ERROR'),
          `Expected VALIDATION_ERROR for ${badArgs.join(' ')}, got: ${res.stderr}`,
        );
      }

      // Non-outputFormat keys accept raw strings in config set
      const rawBoolSet = await runCli(
        ['config', 'set', 'headless=invalidBool'],
        envCtx,
      );
      assert.equal(rawBoolSet.status, 0);
      await runCli(['config', 'unset', 'headless'], envCtx);

      // Start daemon-only to verify outputFormat & ServerConfig precedence
      await runCliJson(['start'], envCtx);
      await runCli(['config', 'set', 'outputFormat=md'], envCtx);

      // Config file md < env json < CLI --output-format toon
      const fromConfig = await runCli(['diagnose_environment'], envCtx);
      assert.equal(fromConfig.status, 0);
      assert.ok(fromConfig.stdout.includes('```json'));

      const fromEnv = await runCli(['diagnose_environment'], envCtx, {
        envOverrides: {BROWSERCLI_OUTPUT_FORMAT: 'json'},
      });
      assert.equal(fromEnv.status, 0);
      assert.notEqual(fromEnv.json, undefined);

      const fromCli = await runCli(
        ['diagnose_environment', '--output-format', 'toon'],
        envCtx,
        {envOverrides: {BROWSERCLI_OUTPUT_FORMAT: 'json'}},
      );
      assert.equal(fromCli.status, 0);
      assert.ok(fromCli.stdout.includes('# diagnose_environment'));
      assert.equal(fromCli.stdout.includes('```json'), false);

      // Invalid BROWSERCLI_OUTPUT_FORMAT & invalid config.outputFormat on disk
      const badEnvFmt = await runCli(['diagnose_environment'], envCtx, {
        envOverrides: {BROWSERCLI_OUTPUT_FORMAT: 'yaml'},
      });
      assert.equal(badEnvFmt.status, 1);
      assert.ok(badEnvFmt.stderr.includes('VALIDATION_ERROR'));

      const cfgPath = (listBefore.json as {path: string}).path;
      fs.writeFileSync(
        cfgPath,
        JSON.stringify({outputFormat: 'yaml'}),
        'utf-8',
      );
      const badFileFmt = await runCli(['diagnose_environment'], envCtx);
      assert.equal(badFileFmt.status, 1);
      assert.ok(badFileFmt.stderr.includes('VALIDATION_ERROR'));

      // Explicit --config overrides BROWSERCLI_NO_CONFIG_DISCOVERY=true & env/CLI overrides apply
      const exe = resolveChromiumExecutable();
      const explicitCfgPath = path.join(envCtx.workspaceDir, 'explicit.json');
      fs.writeFileSync(
        explicitCfgPath,
        JSON.stringify({
          browser: {
            headless: true,
            isolated: true,
            executablePath: '/nonexistent/from-config-chrome',
          },
        }),
        'utf-8',
      );
      const overrideStart = await runCliJson(
        ['start', '--config', explicitCfgPath, '--executablePath', exe],
        envCtx,
        {envOverrides: {BROWSERCLI_NO_CONFIG_DISCOVERY: 'true'}},
      );
      assert.equal((overrideStart.json as StartJson).browser?.connected, true);
    } finally {
      await envCtx.cleanup();
    }
  });

  it('F4: verifies --data/--file/--stdin boundaries, --output-format errors, and * substring fallback disambiguation', async () => {
    const session = await startIsolatedBrowserSession('t2-disp', {
      profile: 'full',
      initialUrl: `${server.baseUrl}/`,
    });
    const envCtx = session.envCtx;

    try {
      // --data empty / malformed / non-object
      for (const badData of ['', '{bad', '[1,2]', '"str"']) {
        const res = await runCli(
          ['evaluate_script', '--data', badData],
          envCtx,
        );
        assert.equal(res.status, 1);
        assert.ok(
          res.stderr.includes('VALIDATION_ERROR'),
          `Expected VALIDATION_ERROR for --data ${badData}, got ${res.stderr}`,
        );
      }

      // --file nonexistent / malformed JSON / empty JSON / empty JS
      const missingJson = path.join(envCtx.workspaceDir, 'missing.json');
      const missingRes = await runCli(
        ['evaluate_script', '--file', missingJson],
        envCtx,
      );
      assert.equal(missingRes.status, 1);
      assert.ok(missingRes.stderr.includes('ENOENT'));

      const badJsonPath = path.join(envCtx.workspaceDir, 'bad.json');
      fs.writeFileSync(badJsonPath, '{not valid json', 'utf-8');
      const badJsonRes = await runCli(
        ['evaluate_script', '--file', badJsonPath],
        envCtx,
      );
      assert.equal(badJsonRes.status, 1);
      assert.ok(badJsonRes.stderr.includes('VALIDATION_ERROR'));

      const emptyJsonPath = path.join(envCtx.workspaceDir, 'empty.json');
      fs.writeFileSync(emptyJsonPath, '', 'utf-8');
      const emptyJsonRes = await runCli(
        ['evaluate_script', '--file', emptyJsonPath],
        envCtx,
      );
      assert.equal(emptyJsonRes.status, 1);
      assert.ok(emptyJsonRes.stderr.includes('VALIDATION_ERROR'));

      const emptyJsPath = path.join(envCtx.workspaceDir, 'empty.js');
      fs.writeFileSync(emptyJsPath, '', 'utf-8');
      const emptyJsRes = await runCli(
        ['evaluate_script', '--file', emptyJsPath],
        envCtx,
      );
      assert.equal(emptyJsRes.status, 1);
      assert.match(emptyJsRes.stderr, /VALIDATION|不能为空|empty/i);

      // --stdin empty or malformed JSON silently yields {} in buildToolArgs
      const stdinListEmpty = await runCliJson(
        ['list_pages', '--stdin'],
        envCtx,
        {stdin: ''},
      );
      assert.equal(stdinListEmpty.status, 0);

      const stdinListBad = await runCliJson(['list_pages', '--stdin'], envCtx, {
        stdin: '{bad json',
      });
      assert.equal(stdinListBad.status, 0);

      const stdinEvalBad = await runCli(
        ['evaluate_script', '--stdin'],
        envCtx,
        {stdin: '{bad json'},
      );
      assert.equal(stdinEvalBad.status, 1);
      assert.ok(stdinEvalBad.stderr.includes('VALIDATION'));

      // Precedence: CLI flags > --data > --file
      const okJsonFile = path.join(envCtx.workspaceDir, 'ok.json');
      fs.writeFileSync(
        okJsonFile,
        JSON.stringify({function: '() => "file-val"'}),
        'utf-8',
      );
      const dataWins = await runCliJson(
        [
          'evaluate_script',
          '--file',
          okJsonFile,
          '--data',
          JSON.stringify({function: '() => "data-val"'}),
        ],
        envCtx,
      );
      assert.equal(getEvalValue(dataWins), 'data-val');

      const flagWins = await runCliJson(
        [
          'evaluate_script',
          '--file',
          okJsonFile,
          '--data',
          JSON.stringify({function: '() => "data-val"'}),
          '--function',
          '() => "flag-val"',
        ],
        envCtx,
      );
      assert.equal(getEvalValue(flagWins), 'flag-val');

      // --output-format validation & precedence
      const badYargsFmt = await runCli(
        ['diagnose_environment', '--output-format', 'yaml'],
        envCtx,
      );
      assert.equal(badYargsFmt.status, 1);
      assert.match(badYargsFmt.stderr, /Invalid values|yaml/i);

      const conflictJsonToon = await runCli(
        ['diagnose_environment', '--json', '--toon'],
        envCtx,
      );
      assert.equal(conflictJsonToon.status, 1);
      assert.ok(conflictJsonToon.stderr.includes('VALIDATION_ERROR'));

      const fmtOverridesJson = await runCli(
        [
          'evaluate_script',
          '() => ({ok: 1})',
          '--output-format',
          'md',
          '--json',
        ],
        envCtx,
      );
      assert.equal(fmtOverridesJson.status, 0);
      assert.ok(fmtOverridesJson.stdout.includes('# evaluate_script'));
      assert.ok(fmtOverridesJson.stdout.includes('```json'));

      // * substring fallback: unique match, flag-disambiguated match, ambiguous tie, 0 matches
      const diagFallback = await runCliJson(['diagnose'], envCtx);
      assert.equal(
        (diagFallback.json as ToolStructuredBody).structuredContent?.success,
        true,
      );

      const shotFallback = await runCliJson(['screenshot'], envCtx);
      assert.equal(
        (shotFallback.json as ToolStructuredBody).structuredContent?.success,
        true,
      );

      const evalDisambig = await runCliJson(
        ['eval', '--function', '() => 19 + 23'],
        envCtx,
      );
      assert.equal(getEvalValue(evalDisambig), 42);

      const evalAmbiguous = await runCli(['eval'], envCtx);
      assert.equal(evalAmbiguous.status, 1);
      assert.ok(evalAmbiguous.stderr.includes('UNKNOWN_TOOL'));
      assert.ok(evalAmbiguous.stderr.includes('evaluate_script'));
      assert.ok(evalAmbiguous.stderr.includes('evaluate_on_callframe'));

      const zeroMatch = await runCli(['nonexistent_xyz'], envCtx);
      assert.equal(zeroMatch.status, 1);
      assert.ok(zeroMatch.stderr.includes('UNKNOWN_TOOL'));
    } finally {
      await session.stop();
    }
  });

  it('F4: covers all 18 OVERRIDE_SLOT_BUILDERS positional boundary errors, shieldLiteralArgs, and all 15 COMMAND_DEPRECATED hints', async () => {
    const session = await startIsolatedBrowserSession('t2-slots', {
      profile: 'full',
      initialUrl: `${server.baseUrl}/form`,
    });
    const envCtx = session.envCtx;

    try {
      // All 15 canonical COMMAND_DEPRECATED hints + kebab-case variant
      for (const dep of ALL_15_DEPRECATED_CASES) {
        const res = await runCli([dep.cmd], envCtx);
        assert.equal(res.status, 1, `Expected exit 1 for ${dep.cmd}`);
        assert.ok(
          res.stderr.includes('COMMAND_DEPRECATED'),
          `Missing COMMAND_DEPRECATED for ${dep.cmd}: ${res.stderr}`,
        );
        assert.ok(
          res.stderr.includes(dep.replacement),
          `Missing "${dep.replacement}" for ${dep.cmd}: ${res.stderr}`,
        );
      }
      const kebabDep = await runCli(['step-over'], envCtx);
      assert.equal(kebabDep.status, 1);
      assert.ok(kebabDep.stderr.includes('COMMAND_DEPRECATED'));

      // shieldLiteralArgs: `--`, lone `-`, negative numbers, unfilled `-*` slots, trailing unknown flags
      const litDoubleDash = await runCliJson(
        ['evaluate_script', '--', "() => '--json'"],
        envCtx,
      );
      assert.equal(getEvalValue(litDoubleDash), '--json');

      const litMultiPos = await runCliJson(
        ['evaluate_script', '--', '() =>', "'--toon'"],
        envCtx,
      );
      assert.equal(getEvalValue(litMultiPos), '--toon');

      const litSingleDash = await runCli(['evaluate_script', '-'], envCtx);
      assert.equal(litSingleDash.status, 1);
      assert.match(litSingleDash.stderr, /VALIDATION|RUNTIME/i);

      const extraUnknownFlag = await runCli(
        ['evaluate_script', '() => 1', '--unknownFlag', 'val'],
        envCtx,
      );
      assert.equal(extraUnknownFlag.status, 1);
      assert.ok(extraUnknownFlag.stderr.includes('VALIDATION'));

      const negScroll = await runCliJson(
        ['scroll_by', 'down', '--pixels', '-50'],
        envCtx,
      );
      assert.equal(
        (negScroll.json as ToolStructuredBody).structuredContent?.success,
        true,
      );

      // 18 OVERRIDE_SLOT_BUILDERS positional boundary cases
      const slotBoundaryCases: Array<{
        name: string;
        args: string[];
        stderrRe: RegExp;
      }> = [
        {
          name: '1.select_page missing',
          args: ['select_page'],
          stderrRe: /VALIDATION/,
        },
        {
          name: '2.close_page missing',
          args: ['close_page'],
          stderrRe: /VALIDATION/,
        },
        {
          name: '3.evaluate_script missing',
          args: ['evaluate_script'],
          stderrRe: /VALIDATION/,
        },
        {
          name: '4.navigate_page missing',
          args: ['navigate_page'],
          stderrRe: /VALIDATION/,
        },
        {
          name: '4b.navigate_page bad url',
          args: ['navigate_page', 'not-a-valid-url'],
          stderrRe: /RUNTIME|VALIDATION/,
        },
        {name: '5.click missing', args: ['click'], stderrRe: /VALIDATION/},
        {
          name: '5b.click unfilled -slot',
          args: ['click', '--weird-selector', '--timeoutMs', '150'],
          stderrRe: /VALIDATION|TIMEOUT/,
        },
        {name: '6.hover missing', args: ['hover'], stderrRe: /VALIDATION/},
        {
          name: '7.get_css_styles missing',
          args: ['get_css_styles'],
          stderrRe: /VALIDATION/,
        },
        {
          name: '8.fill missing value',
          args: ['fill', '#name-input'],
          stderrRe: /VALIDATION/,
        },
        {
          name: '9.upload_file missing files',
          args: ['upload_file', '#file-input'],
          stderrRe: /VALIDATION/,
        },
        {
          name: '9b.upload_file missing local file',
          args: ['upload_file', '#file-input', '/no/such/file.txt'],
          stderrRe: /RUNTIME|VALIDATION/,
        },
        {
          name: '10.drag missing target',
          args: ['drag', '#drag-source'],
          stderrRe: /VALIDATION/,
        },
        {
          name: '11.click_at missing y',
          args: ['click_at', '10'],
          stderrRe: /VALIDATION/,
        },
        {
          name: '11b.click_at non-num y',
          args: ['click_at', '10', 'abc'],
          stderrRe: /VALIDATION/,
        },
        {
          name: '12.get_network_request non-num',
          args: ['get_network_request', 'abc'],
          stderrRe: /VALIDATION/,
        },
        {
          name: '12b.get_network_request 999999',
          args: ['get_network_request', '999999'],
          stderrRe: /TOOL_FAILURE/,
        },
        {
          name: '13.get_script_source missing',
          args: ['get_script_source'],
          stderrRe: /RUNTIME|VALIDATION/,
        },
        {
          name: '13b.get_script_source 999999',
          args: ['get_script_source', '999999'],
          stderrRe: /RUNTIME|NOT_FOUND/,
        },
        {
          name: '14.break_on_xhr bad pageId',
          args: ['break_on_xhr', '/api', '--pageId', '999'],
          stderrRe: /PAGE_NOT_FOUND/,
        },
        {
          name: '15.remove_xhr_breakpoint bad pageId',
          args: ['remove_xhr_breakpoint', '/api', '--pageId', '999'],
          stderrRe: /PAGE_NOT_FOUND/,
        },
        {
          name: '16.mock_network invalid route',
          args: ['mock_network', 'not://valid['],
          stderrRe: /VALIDATION/,
        },
        {
          name: '17.remove_network_mock relative route',
          args: ['remove_network_mock', '/relative'],
          stderrRe: /VALIDATION/,
        },
        {
          name: '18.wasm_dump non-num',
          args: ['wasm_dump', 'abc'],
          stderrRe: /VALIDATION/,
        },
        {
          name: '18b.wasm_dump negative',
          args: ['wasm_dump', '-1'],
          stderrRe: /VALIDATION/,
        },
        {
          name: '18c.wasm_dump float',
          args: ['wasm_dump', '1.5'],
          stderrRe: /VALIDATION/,
        },
      ];

      for (const tc of slotBoundaryCases) {
        const res = await runCli(tc.args, envCtx);
        assert.notEqual(
          res.status,
          0,
          `Expected non-zero exit for ${tc.name} (${tc.args.join(' ')})`,
        );
        assert.match(
          res.stderr,
          tc.stderrRe,
          `Unexpected stderr for ${tc.name}: ${res.stderr}`,
        );
      }

      // click_at <selector> single-arg element conversion succeeds
      const clickAtSel = await runCliJson(['click_at', '#submit-btn'], envCtx);
      assert.equal(
        (clickAtSel.json as ToolStructuredBody).structuredContent?.success,
        true,
      );
    } finally {
      await session.stop();
    }
  });

  it('F5: enforces invalid -s/--session regex validation, workspaceDirHash isolation across workspaces, and concurrent spawn lock', async () => {
    const ws1 = createIsolatedWorkspace('t2-iso1');
    const ws2 = createIsolatedWorkspace('t2-iso2');
    const lockWs = createIsolatedWorkspace('t2-lock');

    try {
      // Invalid session names rejected at yargs coerce
      for (const badSess of ['bad/name', 'bad.name', 'bad space']) {
        const badRes = await runCli(['-s', badSess, 'status'], ws1);
        assert.equal(badRes.status, 1);
        assert.ok(
          badRes.stderr.includes('Invalid session name'),
          `Expected Invalid session name for "${badSess}", got ${badRes.stderr}`,
        );
      }

      // Two distinct workspaces using the SAME session name do not collide
      const sharedSess = 'shared_e2e_sess';
      const [s1, s2] = await Promise.all([
        runCliJson(['-s', sharedSess, 'start'], ws1),
        runCliJson(['-s', sharedSess, 'start'], ws2),
      ]);
      const j1 = s1.json as StartJson;
      const j2 = s2.json as StartJson;
      assert.notEqual(j1.socketPath, j2.socketPath);

      const st1 = await runCliJson(['-s', sharedSess, 'status'], ws1);
      const st2 = await runCliJson(['-s', sharedSess, 'status'], ws2);
      assert.equal((st1.json as StatusJson).totalOnline, 1);
      assert.equal((st2.json as StatusJson).totalOnline, 1);

      // Concurrent ensureDaemon calls on the same workspace + session share spawn lock & single daemon
      const [c1, c2] = await Promise.all([
        runCliJson(['diagnose_environment'], lockWs),
        runCliJson(['diagnose_environment'], lockWs),
      ]);
      assert.equal(
        (c1.json as ToolStructuredBody).structuredContent?.success,
        true,
      );
      assert.equal(
        (c2.json as ToolStructuredBody).structuredContent?.success,
        true,
      );
      const lockStatus = await runCliJson(['status'], lockWs);
      assert.equal((lockStatus.json as StatusJson).totalOnline, 1);
    } finally {
      await lockWs.cleanup();
      await ws2.cleanup();
      await ws1.cleanup();
    }
  });

  it('F6 & F7: enforces workflow (64) vs full (107) gating and NDJSON IPC v1 boundaries (malformed NDJSON, UNKNOWN_METHOD, INVALID_CHANNEL, WORKER_BUSY, stop)', async () => {
    const wfSession = await startIsolatedBrowserSession('t2-ipc-wf', {
      profile: 'workflow',
      initialUrl: `${server.baseUrl}/`,
    });

    try {
      const ipc = await connectIpc(wfSession.socketPath);
      try {
        // workflow profile = 64 tools; full-only tools absent
        const listRes = await ipc.call<{
          tools: Array<{name: string; domain: string; profile: string}>;
        }>('tools.list');
        assert.equal(listRes.tools.length, 64);
        for (const fullOnly of [
          'reveal_in_devtools',
          'set_breakpoint',
          'wasm_dump',
          'emulate',
          'install_extension',
          'bypass_debugger',
        ]) {
          assert.equal(
            listRes.tools.some(t => t.name === fullOnly),
            false,
            `Expected workflow profile to exclude ${fullOnly}`,
          );
          await assert.rejects(
            async () => {
              await ipc.call('tool.invoke', {tool: fullOnly, params: {}});
            },
            err => {
              assert.ok(err instanceof IpcRpcError);
              assert.equal(err.code, 'TOOL_NOT_FOUND');
              return true;
            },
          );
        }

        // CLI check on workflow-excluded tool
        const cliBlocked = await runCli(
          ['reveal_in_devtools', '#main-heading'],
          wfSession.envCtx,
        );
        assert.equal(cliBlocked.status, 1);
        assert.ok(cliBlocked.stderr.includes('TOOL_NOT_FOUND'));

        // hello returns protocol: 1; extra protocolVersion field on request is tolerated
        const hello = await ipc.call<{protocol: number}>('hello', {
          protocolVersion: 99,
        });
        assert.equal(hello.protocol, PROTOCOL_VERSION);

        // Unknown RPC method -> UNKNOWN_METHOD
        await assert.rejects(
          async () => {
            await ipc.call('no_such_rpc_method');
          },
          err => {
            assert.ok(err instanceof IpcRpcError);
            assert.equal(err.code, 'UNKNOWN_METHOD');
            return true;
          },
        );

        // tool.invoke missing tool string -> VALIDATION
        await assert.rejects(
          async () => {
            await ipc.call('tool.invoke', {});
          },
          err => {
            assert.ok(err instanceof IpcRpcError);
            assert.equal(err.code, 'VALIDATION');
            return true;
          },
        );

        // subscribe with invalid channel resolves {subscribed} AND emits async INVALID_CHANNEL frame
        const events: IpcEventMessage[] = [];
        const subRes = await ipc.subscribe(
          ['tool.invoke', 'bogus.channel'],
          ev => {
            events.push(ev);
          },
        );
        assert.deepEqual(subRes.subscribed, ['tool.invoke', 'bogus.channel']);
        await new Promise(resolve => setTimeout(resolve, 100));
        const invalidChErr = events.find(
          e =>
            e.type === 'error' &&
            e.code === 'INVALID_CHANNEL' &&
            e.channel === 'bogus.channel',
        );
        assert.ok(
          invalidChErr,
          `Expected async INVALID_CHANNEL frame, got: ${JSON.stringify(events)}`,
        );

        // Concurrent tool.invoke -> WORKER_BUSY on second call
        const pSlow = ipc.call<{
          structuredContent?: {data?: {value?: unknown}};
        }>('tool.invoke', {
          tool: 'evaluate_script',
          params: {
            function:
              '() => new Promise(r => setTimeout(() => r("slow-done"), 600))',
          },
        });
        await new Promise(resolve => setTimeout(resolve, 80));
        await assert.rejects(
          async () => {
            await ipc.call('tool.invoke', {
              tool: 'list_pages',
              params: {},
            });
          },
          err => {
            assert.ok(err instanceof IpcRpcError);
            assert.equal(err.code, 'WORKER_BUSY');
            assert.ok(
              err.details &&
                typeof (err.details as {jobId?: unknown}).jobId === 'string',
            );
            return true;
          },
        );
        const slowRes = await pSlow;
        assert.equal(slowRes.structuredContent?.data?.value, 'slow-done');
      } finally {
        ipc.close();
      }

      // Raw NDJSON socket resilience: malformed JSON, empty line, and missing id/method do not poison socket
      const rawReply = await new Promise<Record<string, unknown>>(
        (resolve, reject) => {
          const sock = net.connect(wfSession.socketPath);
          let buf = '';
          const timer = setTimeout(() => {
            sock.destroy();
            reject(new Error('Raw NDJSON socket check timed out'));
          }, 5000);
          sock.once('error', err => {
            clearTimeout(timer);
            reject(err);
          });
          sock.on('data', chunk => {
            buf += chunk.toString('utf-8');
            const nl = buf.indexOf('\n');
            if (nl !== -1) {
              const line = buf.slice(0, nl).trim();
              if (line) {
                clearTimeout(timer);
                sock.destroy();
                resolve(JSON.parse(line) as Record<string, unknown>);
              }
            }
          });
          sock.once('connect', () => {
            sock.write('\n');
            sock.write('{malformed json\n');
            sock.write('{"foo":"missing-id-and-method"}\n');
            sock.write('{"id":777,"method":"hello"}\n');
          });
        },
      );
      assert.equal(rawReply.id, 777);
      assert.equal(
        (rawReply.result as {protocol?: number}).protocol,
        PROTOCOL_VERSION,
      );

      // stop RPC cleans up session and exits daemon
      const stopClient = await connectIpc(wfSession.socketPath);
      try {
        const stopOk = await stopClient.call<string>('stop');
        assert.equal(stopOk, 'ok');
      } finally {
        stopClient.close();
      }
      await new Promise(resolve => setTimeout(resolve, 400));
      const postStopStatus = await runCliJson(['status'], wfSession.envCtx);
      assert.equal((postStopStatus.json as StatusJson).online, false);
    } finally {
      await wfSession.stop();
    }
  });
});
