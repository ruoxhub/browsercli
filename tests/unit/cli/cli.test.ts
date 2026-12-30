/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {after, before, describe, it} from 'node:test';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';

import {preprocessArgv, runCli} from '../../../src/cli/cli.js';
import {CLI_VERSION, type DaemonLike} from '../../../src/cli/daemonClient.js';
import {
  normalizeBrowserConnectPatch,
  SessionConfig,
} from '../../../src/config/SessionConfig.js';
import {buildDaemonArgPlan} from '../../../src/ipc/daemonArgs.js';
import {
  makePipePath,
  type SessionRegistryEntry,
} from '../../../src/ipc/registry.js';

function createCapture() {
  const out: string[] = [];
  const err: string[] = [];
  let exitCode: number | undefined;
  return {
    out,
    err,
    get exitCode() {
      return exitCode;
    },
    deps: {
      stdout: (m: string) => out.push(m),
      stderr: (m: string) => err.push(m),
      exit: (code: number) => {
        exitCode = code;
      },
    },
  };
}

describe('yargs CLI entry (chrome-devtools style)', () => {
  it('routes call through the same tool schema and emits JSON failures on stderr', async () => {
    for (const prefix of [[], ['call']]) {
      const cap = createCapture();
      const requests: unknown[] = [];
      const code = await runCli(
        ['-s', 'work', ...prefix, 'evaluate-script', '() => 1', '--json'],
        {
          ...cap.deps,
          connect: async () => ({
            async request<T>(method: string, params?: Record<string, unknown>) {
              requests.push({method, params});
              return {isError: true} as T;
            },
            onEvent: () => () => undefined,
            close: () => undefined,
          }),
        },
      );
      assert.deepEqual(requests, [
        {
          method: 'tool.invoke',
          params: {tool: 'evaluate_script', params: {function: '() => 1'}},
        },
      ]);
      assert.equal(code, 1);
      assert.equal(JSON.parse(cap.err.join('')).error.code, 'TOOL_FAILURE');
    }
  });

  it('preprocessArgv shields `--` / lone `-`', () => {
    const shielded = preprocessArgv([
      'evaluate_script',
      '--',
      '() => --not-a-flag',
      '-x',
    ]);
    assert.equal(shielded.restore(shielded.argv[1]), '() => --not-a-flag');
    assert.equal(shielded.restore(shielded.argv[2]), '-x');

    const loneDash = preprocessArgv(['evaluate_script', '-']);
    assert.equal(loneDash.restore(loneDash.argv[1]), '-');
  });

  it('dispatches direct top-level tool commands with leading `-s`', async () => {
    const calls: Array<{
      session: string;
      method: string;
      params?: Record<string, unknown>;
    }> = [];
    const cap = createCapture();

    const makeFakeConnect = (session: string): Promise<DaemonLike> =>
      Promise.resolve({
        async request<T>(
          method: string,
          params?: Record<string, unknown>,
        ): Promise<T> {
          calls.push({session, method, params});
          return {
            structuredContent: {success: true, message: 'done', data: {ok: 1}},
          } as T;
        },
        onEvent: () => () => undefined,
        close: () => undefined,
      });

    const code1 = await runCli(
      [
        '-s=work',
        'evaluate_script',
        '--function',
        '() => 1',
        '--output-format',
        'md',
      ],
      {...cap.deps, connect: s => makeFakeConnect(s)},
    );
    assert.equal(code1, 0);
    assert.match(cap.out.join('\n'), /# evaluate_script/);
    assert.equal(calls[0]?.session, 'work');
    assert.deepEqual(calls[0]?.params, {
      tool: 'evaluate_script',
      params: {function: '() => 1'},
    });

    const code2 = await runCli(
      ['evaluate-script', '--', '() => --x', '--json'],
      {...cap.deps, connect: s => makeFakeConnect(s)},
    );
    assert.equal(code2, 0);
    assert.deepEqual(calls[1]?.params, {
      tool: 'evaluate_script',
      params: {function: '() => --x --json'},
    });

    const capDefault = createCapture();
    const code3 = await runCli(['evaluate_script', '--function', '() => 1'], {
      ...capDefault.deps,
      connect: s => makeFakeConnect(s),
    });
    assert.equal(code3, 0);
    assert.match(capDefault.out.join('\n'), /# evaluate_script/);
    assert.match(capDefault.out.join('\n'), /ok: 1/);
    assert.doesNotMatch(capDefault.out.join('\n'), /```json/);

    const capToonFlag = createCapture();
    const code4 = await runCli(
      ['evaluate_script', '--function', '() => 1', '--toon'],
      {...capToonFlag.deps, connect: s => makeFakeConnect(s)},
    );
    assert.equal(code4, 0);
    assert.match(capToonFlag.out.join('\n'), /ok: 1/);
  });

  it('supports chrome-devtools style positional args alongside backward-compatible flags', async () => {
    const calls: Array<{
      session: string;
      method: string;
      params?: Record<string, unknown>;
    }> = [];

    const makeFakeConnect = (session: string): Promise<DaemonLike> =>
      Promise.resolve({
        async request<T>(
          method: string,
          params?: Record<string, unknown>,
        ): Promise<T> {
          calls.push({session, method, params});
          return {
            structuredContent: {success: true, message: 'ok', data: {ok: 1}},
          } as T;
        },
        onEvent: () => () => undefined,
        close: () => undefined,
      });

    const cases: Array<{
      argv: string[];
      tool: string;
      params: Record<string, unknown>;
      session?: string;
    }> = [
      {argv: ['select_page', '1'], tool: 'select_page', params: {pageId: '1'}},
      {
        argv: ['-s', 'work', 'select_page', '2', '--bringToFront', 'false'],
        tool: 'select_page',
        params: {pageId: '2', bringToFront: false},
        session: 'work',
      },
      {
        argv: ['select_page', '--pageIdx', '3'],
        tool: 'select_page',
        params: {pageIdx: 3},
      },
      {
        argv: ['close_page', '2'],
        tool: 'close_page',
        params: {pageId: '2'},
      },
      {
        argv: ['close_page', 'page-5'],
        tool: 'close_page',
        params: {pageId: 'page-5'},
      },
      {
        argv: ['new_page', 'https://example.com', '--background', 'true'],
        tool: 'new_page',
        params: {url: 'https://example.com', background: true},
      },
      {
        argv: ['new_page', '--url', 'https://example.com'],
        tool: 'new_page',
        params: {url: 'https://example.com'},
      },
      {
        argv: ['resize_page', '1280', '720'],
        tool: 'resize_page',
        params: {width: 1280, height: 720},
      },
      {
        argv: ['resize_page', '1280', '720', '--pageId', '2'],
        tool: 'resize_page',
        params: {width: 1280, height: 720, pageId: '2'},
      },
      {
        argv: ['click', '1_4', '--dblClick', 'true'],
        tool: 'click',
        params: {uid: '1_4', dblClick: true},
      },
      {
        argv: ['click', '1_4', '--pageId', '2'],
        tool: 'click',
        params: {uid: '1_4', pageId: '2'},
      },
      {
        argv: ['navigate_page', 'https://example.com', '--pageId', '2'],
        tool: 'navigate_page',
        params: {url: 'https://example.com', pageId: '2'},
      },
      {
        argv: ['take_snapshot', '--pageId', '2'],
        tool: 'take_snapshot',
        params: {pageId: '2'},
      },
      {
        argv: ['take_snapshot', '--pageId', 'page-2'],
        tool: 'take_snapshot',
        params: {pageId: 'page-2'},
      },
      {
        argv: ['click', 'button#submit'],
        tool: 'click',
        params: {selector: 'button#submit'},
      },
      {
        argv: ['fill', '1_4', '--not-a-flag'],
        tool: 'fill',
        params: {uid: '1_4', value: '--not-a-flag'},
      },
      {
        argv: ['fill', '--uid', '1_4', 'hello'],
        tool: 'fill',
        params: {uid: '1_4', value: 'hello'},
      },
      {
        argv: ['drag', '1_2', '1_5'],
        tool: 'drag',
        params: {fromUid: '1_2', toUid: '1_5'},
      },
      {
        argv: ['click_at', '100', '200'],
        tool: 'click_at',
        params: {x: 100, y: 200},
      },
      {
        argv: ['click_at', '1_4'],
        tool: 'click_at',
        params: {uid: '1_4'},
      },
      {
        argv: ['upload_file', '1_4', './a.png'],
        tool: 'upload_file',
        params: {uid: '1_4', filePath: './a.png'},
      },
      {
        argv: ['upload_file', '1_4', './a.png', './b.png'],
        tool: 'upload_file',
        params: {uid: '1_4', filePaths: ['./a.png', './b.png']},
      },
      {
        argv: ['navigate_page', 'https://example.com'],
        tool: 'navigate_page',
        params: {url: 'https://example.com'},
      },
      {
        argv: ['navigate_page', 'reload', '--ignoreCache', 'true'],
        tool: 'navigate_page',
        params: {type: 'reload', ignoreCache: true},
      },
      {
        argv: [
          'call',
          'set_logpoints',
          '--data',
          '{"logpoints":["app.ts:3 value"]}',
        ],
        tool: 'set_logpoints',
        params: {logpoints: ['app.ts:3 value']},
      },
      {
        argv: ['wait_for', 'Hello', 'World', '--timeout', '3000'],
        tool: 'wait_for',
        params: {text: ['Hello', 'World'], timeout: 3000},
      },
      {
        argv: ['wait_for', '--text', '["Hello","World"]'],
        tool: 'wait_for',
        params: {text: ['Hello', 'World']},
      },
      {
        argv: ['get_network_request', '12'],
        tool: 'get_network_request',
        params: {reqid: 12},
      },
      {
        argv: ['get_script_source', '42', '--filePath', '/tmp/s.js'],
        tool: 'get_script_source',
        params: {scriptId: '42', filePath: '/tmp/s.js'},
      },
    ];

    for (const tc of cases) {
      calls.length = 0;
      const cap = createCapture();
      const code = await runCli(tc.argv, {
        ...cap.deps,
        connect: s => makeFakeConnect(s),
      });
      assert.equal(
        code,
        0,
        `expected exit 0 for ${JSON.stringify(tc.argv)}, stderr=${cap.err.join('\n')}`,
      );
      if (tc.session) {
        assert.equal(calls[0]?.session, tc.session);
      }
      assert.deepEqual(
        calls[0]?.params,
        {tool: tc.tool, params: tc.params},
        `mismatch for ${JSON.stringify(tc.argv)}`,
      );
    }
  });

  it('honors output format precedence for deprecated commands and early validation errors', async t => {
    const dir = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'cli-errors-'),
    );
    t.after(() => fs.promises.rm(dir, {recursive: true, force: true}));
    await fs.promises.writeFile(
      path.join(dir, 'config.json'),
      '{"outputFormat":"json"}',
    );
    const cli = fileURLToPath(
      new URL('../../../src/cli/bin/browsercli.js', import.meta.url),
    );
    const failure = async (args: string[], format?: string) => {
      const env = {
        ...process.env,
        BROWSERCLI_CONFIG_DIR: dir,
        BROWSERCLI_NO_CONFIG_DISCOVERY: 'false',
        BROWSERCLI_OUTPUT_FORMAT: format,
      };
      return promisify(execFile)(process.execPath, [cli, ...args], {env}).then(
        () => assert.fail('Expected CLI failure'),
        error => {
          assert.equal(error.code, 1);
          return String(error.stderr);
        },
      );
    };
    for (const args of [['step_into'], ['call', 'step_into']]) {
      const stderr = await failure(args, 'json');
      assert.equal(JSON.parse(stderr).error.code, 'COMMAND_DEPRECATED');
    }
    const invalid = ['--session', 'invalid/session', 'list_pages'];
    assert.match(
      JSON.parse(await failure(invalid)).error.message,
      /Invalid session/,
    );
    assert.match(await failure(invalid, 'md'), /^Error/);
    const badFormat = await failure(
      ['list_pages', '--output-format', 'bad'],
      'json',
    );
    assert.equal(JSON.parse(badFormat).error.code, 'VALIDATION_ERROR');
    assert.match(await failure(['step_into', '--toon'], 'json'), /^Error/);
    assert.match(
      JSON.parse(await failure([...invalid, '--json'], 'md')).error.message,
      /Invalid session/,
    );
  });

  it('reports COMMAND_DEPRECATED for retired commands (open/close/list/kill-all/browser)', async () => {
    for (const [cmd, expected] of [
      ['open', 'browsercli start'],
      ['close', 'browsercli stop'],
      ['list', 'browsercli status'],
      ['kill-all', 'browsercli stop --all'],
      ['browser', 'browsercli start'],
    ] as const) {
      const cap = createCapture();
      const code = await runCli([cmd], cap.deps);
      assert.equal(code, 1);
      assert.match(cap.err.join('\n'), /COMMAND_DEPRECATED/);
      assert.ok(cap.err.join('\n').includes(expected));
    }
  });

  describe('lifecycle commands against a live fake daemon socket', () => {
    const daemonDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bcli-cli-live-'));
    const session = `live-${process.pid}`;
    let server: net.Server;
    let socketPath: string;
    let connectBody: Record<string, unknown>;
    let transientBrowserConnectFailures = 0;
    let browserConnectAttempts = 0;

    before(async () => {
      socketPath = makePipePath(crypto.randomBytes(8).toString('hex'), session);
      server = net.createServer(sock => {
        let buf = '';
        sock.on('data', chunk => {
          buf += chunk.toString();
          let idx = buf.indexOf('\n');
          while (idx !== -1) {
            const line = buf.slice(0, idx);
            buf = buf.slice(idx + 1);
            if (line) {
              const msg = JSON.parse(line) as {
                id: number;
                method: string;
                params?: {body: Record<string, unknown>};
              };
              if (msg.method === 'browser.connect') {
                connectBody = msg.params!.body;
                browserConnectAttempts++;
                if (browserConnectAttempts <= transientBrowserConnectFailures) {
                  sock.write(
                    `${JSON.stringify({
                      id: msg.id,
                      error: {
                        code: 'BROWSER_CONNECT_FAILED',
                        message:
                          'failed to connect browser: browserType.connectOverCDP: Timeout 10000ms exceeded',
                      },
                    })}\n`,
                  );
                  idx = buf.indexOf('\n');
                  continue;
                }
              }
              const result =
                msg.method === 'browser.connect' ||
                msg.method === 'browser.status'
                  ? {connected: true, mode: 'launch', pages: 2}
                  : msg.method === 'stop'
                    ? {stopped: true}
                    : {protocol: 1, version: CLI_VERSION, pid: 999_999};
              sock.write(`${JSON.stringify({id: msg.id, result})}\n`);
            }
            idx = buf.indexOf('\n');
          }
        });
      });
      await new Promise<void>(r => server.listen(socketPath, r));
      fs.writeFileSync(
        path.join(daemonDir, `${session}.session`),
        JSON.stringify({
          name: session,
          version: CLI_VERSION,
          protocol: 1,
          timestamp: Date.now(),
          socketPath,
          pid: 999_999,
        } satisfies SessionRegistryEntry),
      );
    });

    after(async () => {
      server.close();
      if (process.platform !== 'win32') {
        await fs.promises.unlink(socketPath).catch(() => undefined);
      }
      fs.rmSync(daemonDir, {recursive: true, force: true});
    });

    it('start leaves omitted browser options to the explicit --config in DaemonSession', async () => {
      const defaults = path.join(daemonDir, 'config.json');
      const explicit = path.join(daemonDir, 'explicit.json');
      const entry = path.join(daemonDir, 'start.cjs');
      fs.writeFileSync(defaults, '{"channel":"beta"}');
      fs.writeFileSync(explicit, '{"channel":"dev","headless":false}');
      // Publish the existing fake socket and record the real daemon arguments.
      fs.writeFileSync(
        entry,
        `
        const fs = require('node:fs');
        const path = require('node:path');
        fs.writeFileSync(path.join(__dirname, 'args.json'), JSON.stringify(process.argv.slice(2)));
        const name = process.argv[process.argv.indexOf('--session') + 1];
        fs.writeFileSync(path.join(__dirname, 'global', name + '.session'), JSON.stringify({
          name, version: '0.0.0', protocol: 1, timestamp: Date.now(),
          socketPath: ${JSON.stringify(socketPath)}, pid: process.pid
        }));
        console.log('Daemon listening on ' + ${JSON.stringify(socketPath)});
      `,
      );
      const env = {
        ...process.env,
        BROWSERCLI_DAEMON_DIR: daemonDir,
        BROWSERCLI_ISOLATE_WORKSPACE: 'false',
        BROWSERCLI_WORKSPACE: undefined,
        PROXYCLI_WORKSPACE: undefined,
        BROWSERCLI_CONFIG_DIR: daemonDir,
        BROWSERCLI_NO_CONFIG_DISCOVERY: 'false',
        BROWSERCLI_ENTRY: entry,
        BROWSER_ISOLATED: 'false',
      };
      const cli = fileURLToPath(
        new URL('../../../src/cli/bin/browsercli.js', import.meta.url),
      );
      const start = (name: string, ...flags: string[]) =>
        promisify(execFile)(
          process.execPath,
          [cli, '-s', name, 'start', '--config', explicit, '--json', ...flags],
          {cwd: daemonDir, env},
        );
      await start('cfg', '--headless', '--viewport=1280x720', '--force');
      const args = JSON.parse(
        fs.readFileSync(path.join(daemonDir, 'args.json'), 'utf8'),
      ) as string[];
      const cfg = SessionConfig.fromDaemonPlan(buildDaemonArgPlan(args), {
        env: {BROWSERCLI_CONFIG_DIR: daemonDir, BROWSER_ISOLATED: 'false'},
      });
      assert.equal(cfg.toBrowserManagerConfig().viewport, undefined);
      const viewport = {width: 1280, height: 720};
      assert.deepEqual(connectBody, {headless: true, viewport, force: true});
      const {force: _force, ...body} = connectBody;
      cfg.previewBrowserPatch(normalizeBrowserConnectPatch(body)).commit();
      const manager = cfg.toBrowserManagerConfig();
      assert.equal(manager.channel, 'dev');
      assert.equal(manager.headless, true);
      assert.equal(manager.isolated, false);
      assert.deepEqual(manager.viewport, viewport);
      await start('force-only', '--force');
      assert.deepEqual(connectBody, {force: true});
      assert.equal(fs.readFileSync(defaults, 'utf8'), '{"channel":"beta"}');
      assert.equal(
        fs.readFileSync(explicit, 'utf8'),
        '{"channel":"dev","headless":false}',
      );
    });

    it('retries a transient CDP handshake timeout during start', async () => {
      const retrySession = `retry-${process.pid}`;
      const entry = path.join(daemonDir, 'retry-start.cjs');
      fs.writeFileSync(
        entry,
        `
        const fs = require('node:fs');
        const path = require('node:path');
        const name = process.argv[process.argv.indexOf('--session') + 1];
        fs.writeFileSync(path.join(${JSON.stringify(daemonDir)}, name + '.session'), JSON.stringify({
          name, version: ${JSON.stringify(CLI_VERSION)}, protocol: 1, timestamp: Date.now(),
          socketPath: ${JSON.stringify(socketPath)}, pid: process.pid
        }));
        console.log('Daemon listening on ' + ${JSON.stringify(socketPath)});
        process.on('SIGTERM', () => process.exit(0));
        setInterval(() => {}, 1000);
      `,
      );
      const previousEntry = process.env.BROWSERCLI_ENTRY;
      transientBrowserConnectFailures = 2;
      browserConnectAttempts = 0;
      process.env.BROWSERCLI_ENTRY = entry;
      const cap = createCapture();
      try {
        const code = await runCli(
          [
            '-s',
            retrySession,
            'start',
            '--browser-url',
            'http://127.0.0.1:9222',
            '--json',
          ],
          {...cap.deps, daemonDir},
        );
        assert.equal(code, 0, cap.err.join('\n'));
        assert.equal(browserConnectAttempts, 3);
        assert.equal(JSON.parse(cap.out.join('\n')).browser.connected, true);
      } finally {
        if (previousEntry === undefined) {
          delete process.env.BROWSERCLI_ENTRY;
        } else {
          process.env.BROWSERCLI_ENTRY = previousEntry;
        }
        transientBrowserConnectFailures = 0;
        await runCli(['-s', retrySession, 'stop'], {
          stdout: () => undefined,
          stderr: () => undefined,
          daemonDir,
        });
      }
    });

    it('status --json returns live session and browser status', async () => {
      const cap = createCapture();
      const code = await runCli(['-s', session, 'status', '--json'], {
        ...cap.deps,
        daemonDir,
      });
      assert.equal(code, 0);
      const data = JSON.parse(cap.out.join('\n')) as {
        online: boolean;
        browser: {connected: boolean; pages: number};
      };
      assert.equal(data.online, true);
      assert.equal(data.browser.connected, true);
      assert.equal(data.browser.pages, 2);
    });

    it('stop stops the running session cleanly', async () => {
      const cap = createCapture();
      const code = await runCli(['-s', session, 'stop', '--json'], {
        ...cap.deps,
        daemonDir,
      });
      assert.equal(code, 0);
      const data = JSON.parse(cap.out.join('\n')) as {stopped: boolean};
      assert.equal(data.stopped, true);
    });
  });

  it('sanitizes untrusted error messages, yargs failures, and JSON stdout while preserving CLI-owned styling', async () => {
    const FORBIDDEN_TERMINAL_RE =
      // eslint-disable-next-line no-control-regex
      /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202A-\u202E\u2066-\u2069]/;
    const isWellFormed = (s: string): boolean =>
      (s as string & {isWellFormed(): boolean}).isWellFormed();

    // 1. Tool failure error (reportError CliError path)
    const capToolErr = createCapture();
    const failCode = await runCli(
      ['evaluate_script', '--function', '() => 1'],
      {
        ...capToolErr.deps,
        connect: async () => ({
          async request<T>(): Promise<T> {
            return {
              structuredContent: {
                success: false,
                message:
                  '\x1b[31mPAGE_ERR\x1b[0m\x1b]52;c;YWJj\x07\x9b31mC1\x9b0m\u202E\uD800\x1b',
              },
            } as T;
          },
          onEvent: () => () => undefined,
          close: () => undefined,
        }),
      },
    );
    assert.equal(failCode, 1);
    const errText = capToolErr.err.join('\n');
    assert.equal(isWellFormed(errText), true);
    assert.equal(FORBIDDEN_TERMINAL_RE.test(errText), false);
    assert.equal(errText.includes('\x1b'), false);
    assert.match(errText, /PAGE_ERR/);

    // 2. Unexpected thrown Error (reportError non-CliError path) + CLI-owned ANSI styling preserved
    const styledErrs: string[] = [];
    const throwCode = await runCli(
      ['evaluate_script', '--function', '() => 1'],
      {
        stdout: () => undefined,
        stderr: msg => styledErrs.push(`\x1b[31m${msg}\x1b[0m`),
        exit: () => undefined,
        connect: async () => ({
          async request<T>(): Promise<T> {
            throw new Error('\x1b]0;hijack\x1b\\boom\x1bP+q\x1b\\\u202E\uDC00');
          },
          onEvent: () => () => undefined,
          close: () => undefined,
        }),
      },
    );
    assert.equal(throwCode, 1);
    assert.equal(styledErrs.length, 1);
    // CLI-owned red color wrapper is intact, while inner payload has zero untrusted escapes
    assert.ok(styledErrs[0].startsWith('\x1b[31mError: '));
    assert.ok(styledErrs[0].endsWith('\x1b[0m'));
    const inner = styledErrs[0].slice('\x1b[31m'.length, -'\x1b[0m'.length);
    assert.equal(isWellFormed(inner), true);
    assert.equal(FORBIDDEN_TERMINAL_RE.test(inner), false);
    assert.equal(inner.includes('\x1b'), false);
    assert.match(inner, /boom/);

    // 3. yargs .fail() validation error path
    const capYargs = createCapture();
    const yargsCode = await runCli(
      ['evaluate_script', '--output-format', '\x1b[31mbad\x1b[0m\u202E\uD800'],
      capYargs.deps,
    );
    assert.equal(yargsCode, 1);
    const yargsErr = capYargs.err.join('\n');
    assert.equal(isWellFormed(yargsErr), true);
    assert.equal(FORBIDDEN_TERMINAL_RE.test(yargsErr), false);
    assert.equal(yargsErr.includes('\x1b'), false);

    // 4. JSON stdout path
    const capJson = createCapture();
    const jsonCode = await runCli(
      ['evaluate_script', '--function', '() => 1', '--json'],
      {
        ...capJson.deps,
        connect: async () => ({
          async request<T>(): Promise<T> {
            return {
              structuredContent: {
                success: true,
                data: {raw: 'a\x7fb\x9bc\uD800'},
              },
            } as T;
          },
          onEvent: () => () => undefined,
          close: () => undefined,
        }),
      },
    );
    assert.equal(jsonCode, 0);
    const jsonOut = capJson.out.join('\n');
    assert.equal(isWellFormed(jsonOut), true);
    // eslint-disable-next-line no-control-regex
    assert.equal(/[\x1b\x7f-\x9f]/.test(jsonOut), false);
    assert.deepEqual(JSON.parse(jsonOut), {
      structuredContent: {
        success: true,
        data: {raw: 'a\x7fb\x9bc\uFFFD'},
      },
    });
  });
});
