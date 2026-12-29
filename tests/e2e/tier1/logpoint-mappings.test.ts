/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */
import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import {join} from 'node:path';
import {it} from 'node:test';

import type {Logpoint} from '../../../src/modules/debugger/LogpointManager.js';
import {startIsolatedBrowserSession} from '../helpers/browserFixture.js';
import {runCli, runCliJson} from '../helpers/cliRunner.js';

it('binds original TypeScript positions to the current bundle and rebinds after rebuild', async t => {
  // tsc app.ts --sourceMap --sourceRoot /src --target es2020
  // function increment(value: number) {
  //   const total = value + 1;
  //   return total;
  // }
  const bundle = [
    'function increment(value) {',
    '    const total = value + 1;',
    '    return total;',
    '}',
    '//# sourceMappingURL=app.js.map',
  ].join('\n');
  const map = {
    version: 3,
    file: 'app.js',
    sourceRoot: '/src/',
    sources: ['app.ts'],
    names: [] as string[],
    mappings:
      'AAAA,SAAS,SAAS,CAAC,KAAa;IAC9B,MAAM,KAAK,GAAG,KAAK,GAAG,CAAC,CAAC;IACxB,OAAO,KAAK,CAAC;AACf,CAAC',
  };
  let requests = 0;
  let padding = '';
  let ref = 'app.js.map';
  const server = createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.url === '/app.js.map') {
      requests++;
      res.end(
        JSON.stringify({
          ...map,
          mappings: ';'.repeat(padding.length) + map.mappings,
        }),
      );
    } else if (req.url === '/app.js') {
      res.setHeader('Content-Type', 'text/javascript');
      res.end(padding + bundle.replace('app.js.map', ref));
    } else {
      res.setHeader('Content-Type', 'text/html');
      res.end('<script src="/app.js"></script>');
    }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.close();
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = 'http://127.0.0.1:' + address.port;
  const session = await startIsolatedBrowserSession('logpoint-map', {
    profile: 'full',
    initialUrl: url,
  });
  t.after(() => session.stop());
  const invoke = async (...args: string[]) => {
    const result = await runCliJson(args, session.envCtx);
    return (
      result.json as {
        structuredContent: {
          data: {
            logpoints: Logpoint[];
            messages: Array<{message: string}>;
          };
        };
      }
    ).structuredContent.data;
  };
  const direct = await invoke('set_logpoints', url + "/app.js:3 'direct'");
  assert.equal(direct.logpoints[0].bound, true);
  assert.equal(requests, 0);
  const pending = await invoke('set_logpoints', url + "/later.js:1 'later'");
  assert.equal(pending.logpoints[0].bound, false);
  assert.equal(pending.logpoints[0].status, 'pending');
  const missing = await runCli(
    ['set_logpoints', "missing.js:1 'missing'", '--json'],
    session.envCtx,
  );
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /No loaded script/);
  const result = await invoke('set_logpoints', "src/app.ts:3:3 'mapped',total");
  assert.equal(result.logpoints[0].status, 'bound');
  assert.equal(result.logpoints[0].generatedLocations[0].lineNumber, 3);
  await invoke('evaluate_script', '() => increment(10)');
  assert.ok(
    (await invoke('list_console_messages')).messages.some(m =>
      m.message.includes('mapped 11'),
    ),
  );
  padding = '\n\n\n';
  await invoke('navigate_page', url);
  await invoke('evaluate_script', '() => increment(20)');
  assert.ok(
    (await invoke('list_console_messages')).messages.some(m =>
      m.message.includes('mapped 21'),
    ),
  );
  assert.ok(requests >= 2);
  const rebound = await invoke(
    'set_logpoints',
    "src/app.ts:3:3 'mapped',total",
  );
  assert.equal(rebound.logpoints[0].generatedLocations.length, 1);
  assert.equal(rebound.logpoints[0].generatedLocations[0].lineNumber, 6);
  assert.equal(
    rebound.logpoints[0].generatedLocations[0].columnNumber,
    direct.logpoints[0].generatedLocations[0].columnNumber,
  );

  const clear = async () =>
    invoke('set_logpoints', '--data', '{"logpoints":[]}');
  await clear();
  padding = '';
  ref =
    'data:application/json;base64,' +
    Buffer.from(JSON.stringify(map)).toString('base64');
  await invoke('navigate_page', url);
  const inline = await invoke('set_logpoints', "app.ts:3 'inline',total");
  assert.equal(inline.logpoints[0].bound, true);
  await invoke('evaluate_script', '() => increment(30)');
  assert.ok(
    (await invoke('list_console_messages')).messages.some(m =>
      m.message.includes('inline 31'),
    ),
  );
  await clear();

  ref = 'https://example.invalid/other.map';
  await invoke('navigate_page', url);
  const failed = await runCli(
    ['set_logpoints', "app.ts:3 'other'", '--json'],
    session.envCtx,
  );
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /same-origin/);
  const local = join(session.envCtx.workspaceDir, 'local.map');
  const setLocal = (line: string) => [
    'set_logpoints',
    line,
    '--sourceMaps',
    JSON.stringify({[url + '/app.js']: local}),
  ];
  await writeFile(local, JSON.stringify({...map, sources: ['src/app.js']}));
  const collision = await runCli(
    [...setLocal("app.js:3 'collision'"), '--json'],
    session.envCtx,
  );
  assert.equal(collision.status, 1, collision.stdout);
  assert.match(collision.stderr, /Ambiguous path/);
  assert.equal(
    JSON.parse(collision.stderr).error.details.logpoints[0].status,
    'failed',
  );
  await writeFile(
    local,
    JSON.stringify({...map, sources: ['one/app.ts', 'two/app.ts']}),
  );
  const ambiguous = await runCli(
    [...setLocal("app.ts:3 'ambiguous'"), '--json'],
    session.envCtx,
  );
  assert.notEqual(ambiguous.status, 0, ambiguous.stdout);
  assert.match(ambiguous.stderr, /one\/app.ts.*two\/app.ts/);
  const omitted = await runCli(
    [...setLocal("one/app.ts:10 'missing'"), '--json'],
    session.envCtx,
  );
  assert.notEqual(omitted.status, 0);
  assert.match(omitted.stderr, /No mapped position/);
  const loaded = await invoke(...setLocal("one/app.ts:3 'local',total"));
  assert.equal(loaded.logpoints[0].bound, true);
  await invoke('evaluate_script', '() => increment(40)');
  assert.ok(
    (await invoke('list_console_messages')).messages.some(m =>
      m.message.includes('local 41'),
    ),
  );
  await writeFile(local, '{');
  const corrupt = await runCli(
    [...setLocal("app.ts:3 'broken'"), '--json'],
    session.envCtx,
  );
  assert.notEqual(corrupt.status, 0);
  assert.match(corrupt.stderr, /JSON/);
  const fallback = await invoke(...setLocal("app.js:3 'fallback',total"));
  assert.equal(fallback.logpoints[0].bound, true);
  assert.deepEqual((await clear()).logpoints, []);
});
