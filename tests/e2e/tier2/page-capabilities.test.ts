/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFile} from 'node:fs/promises';
import {createServer} from 'node:http';
import path from 'node:path';
import {test} from 'node:test';

import {startIsolatedBrowserSession} from '../helpers/browserFixture.js';
import {runCli, runCliJson} from '../helpers/cliRunner.js';

const enabled = process.env.RUN_BROWSER_TESTS === 'true';

async function startSite() {
  const seen: string[] = [];
  const server = createServer((req, res) => {
    seen.push(req.method + ' ' + req.url);
    res.writeHead(200, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,PUT,OPTIONS',
      'Content-Type': 'text/html',
    });
    res.end(
      '<style>body{margin:0;height:2200px;color:teal;--Box:33px}div{width:var(--Box);height:80px}span{display:block;width:12px;height:12px;background:red}</style>' +
        '<div id="box" style="width:44px"><span></span></div>' +
        '<script>window.events=[]; for (const type of ["focus","blur","visibilitychange"]) addEventListener(type,()=>events.push([type,document.visibilityState,document.hasFocus()]))</script>',
    );
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return {url: 'http://127.0.0.1:' + address.port, seen, server};
}

function decode(bytes: Buffer) {
  const dimensions = execFileSync(
    'ffprobe',
    [
      '-v',
      'error',
      '-select_streams',
      'v',
      '-show_entries',
      'stream=codec_name,width,height',
      '-of',
      'csv=p=0',
      'pipe:0',
    ],
    {input: bytes, encoding: 'utf8'},
  );
  const [format, width, height] = dimensions.trim().split(',');
  const pixels = execFileSync(
    'ffmpeg',
    [
      '-v',
      'error',
      '-i',
      'pipe:0',
      '-vf',
      'format=rgba,crop=24:24:0:0',
      '-frames:v',
      '1',
      '-f',
      'rawvideo',
      'pipe:1',
    ],
    {input: bytes},
  );
  return {
    format,
    width: Number(width),
    height: Number(height),
    red: pixels[0],
    alpha: pixels[3],
    background: pixels.at(-1),
  };
}

test(
  'page tools preserve selection, distinguish computed CSS and classify CORS/prefetch traffic',
  {skip: !enabled, timeout: 90000},
  async t => {
    const site = await startSite();
    t.after(() => {
      site.server.close();
    });
    const other = await startSite();
    t.after(() => {
      other.server.close();
    });
    const session = await startIsolatedBrowserSession('page-tools', {
      profile: 'full',
    });
    t.after(session.stop);
    const {envCtx} = session;
    const invoke = async <T>(...args: string[]): Promise<T> => {
      const result = await runCliJson(args, envCtx);
      return (result.json as {structuredContent: {data: T}}).structuredContent
        .data;
    };
    const first = await invoke<{pageId: string; backgroundMode: string}>(
      'new_page',
      site.url,
      '--background',
    );
    if (!session.baselinePageIds.length)
      assert.equal(first.backgroundMode, 'firstPage');
    const pageId = first.pageId;
    if (session.baselinePageIds.length)
      await invoke('select_page', '--pageId', pageId, '--bringToFront');

    await t.test(
      'computed properties and resolved variables are independent of pagination',
      async () => {
        const css = await invoke<{
          computedStyles: Record<string, string>;
          rules: Array<{
            properties: Array<{
              name: string;
              value: string;
              resolvedValue?: string;
            }>;
          }>;
          totalRules: number;
        }>(
          'get_css_styles',
          '--selector',
          '#box',
          '--computedProperties',
          'opacity',
        );
        const width = css.rules
          .flatMap(rule => rule.properties)
          .find(p => p.value === 'var(--Box)');
        assert.equal(width?.resolvedValue, '33px');
        assert.equal(css.computedStyles.width, '44px');
        assert.equal(css.computedStyles.opacity, '1');
        assert.equal(css.computedStyles.color, 'rgb(0, 128, 128)');
        const next = await invoke<typeof css>(
          'get_css_styles',
          '--selector',
          '#box',
          '--pageIdx',
          '1',
          '--pageSize',
          '1',
          '--computedProperties',
          'opacity',
        );
        assert.equal(next.rules.length, 1);
        assert.equal(next.totalRules, css.totalRules);
        assert.deepEqual(next.computedStyles, css.computedStyles);
      },
    );

    await t.test(
      'native and restored background tabs keep the CLI selected page',
      async () => {
        for (const [mode, ...flags] of [
          ['native'],
          ['restored', '--isolatedContext', 'A'],
          ['native', '--isolatedContext', 'A'],
        ]) {
          const result = await invoke<typeof first>(
            'new_page',
            site.url + '/next',
            '--background',
            ...flags,
          );
          assert.equal(result.backgroundMode, mode);
          const selected = await invoke<{selectedPageId: string}>('list_pages');
          assert.equal(selected.selectedPageId, pageId);
        }
        const state = await invoke<{value: [unknown[], boolean, string]}>(
          'evaluate_script',
          '()=>[events,document.hasFocus(),document.visibilityState]',
        );
        assert.equal(state.value[1], true);
        assert.equal(state.value[2], 'visible');
      },
    );

    await t.test(
      'mock hits, list, detail and removal use the same resource type',
      async () => {
        const trigger = (id: number) =>
          invoke<{value: number}>(
            'evaluate_script',
            'async()=>{document.head.append(Object.assign(document.createElement("link"),{rel:"prefetch",href:"/pre' +
              id +
              '"}));return fetch("' +
              other.url +
              '/cors' +
              id +
              '",{method:"PUT"}).then(r=>r.status).catch(()=>0)}',
          );
        assert.equal((await trigger(1)).value, 200);
        const types = ['preflight', 'prefetch'];
        for (const type of types) {
          const list = await invoke<{
            requests: Array<{reqid: number; resourceType: string}>;
          }>('list_network_requests', '--resourceTypes', type);
          assert.equal(list.requests.length, 1);
          const record = list.requests[0]!;
          assert.equal(record.resourceType, type);
          const detail = await invoke<{resourceType: string}>(
            'get_network_request',
            '--reqid',
            String(record.reqid),
          );
          assert.equal(detail.resourceType, type);
          await invoke('mock_network', '--resourceType', type, '--abort');
        }
        assert.ok(other.seen.includes('OPTIONS /cors1'));
        assert.ok(site.seen.includes('GET /pre1'));
        assert.equal((await trigger(2)).value, 0);
        for (const type of types) {
          const rules = await invoke<{
            mocks: Array<{diagnostics: {hits: number; errors: number}}>;
          }>('mock_network', '--resourceType', type);
          assert.equal(rules.mocks.length, 1);
          assert.equal(rules.mocks[0]!.diagnostics.hits, 1);
          assert.equal(rules.mocks[0]!.diagnostics.errors, 0);
          const result = await invoke<{removedCount: number}>(
            'remove_network_mock',
            '--resourceType',
            type,
          );
          assert.equal(result.removedCount, 1);
        }
        assert.ok(!other.seen.includes('OPTIONS /cors2'));
        assert.ok(!other.seen.includes('PUT /cors2'));
        assert.ok(!site.seen.includes('GET /pre2'));
        assert.equal((await trigger(3)).value, 200);
        assert.ok(other.seen.includes('OPTIONS /cors3'));
      },
    );

    await t.test(
      'FFmpeg decodes transparent viewport, page and element captures',
      async () => {
        const shot = (...args: string[]) =>
          invoke<{base64: string; fileSize: number}>(
            'take_screenshot',
            ...args,
          );
        const viewport = await invoke<{value: number[]}>(
          'evaluate_script',
          '()=>[innerWidth,innerHeight]',
        );
        for (const format of ['png', 'webp']) {
          for (const [scope, args, width, height] of [
            ['viewport', [], ...viewport.value],
            ['element', ['--selector', '#box'], 44, 80],
            ['full', ['--fullPage'], viewport.value[0], 2200],
          ] as const) {
            const filePath = path.join(envCtx.workspaceDir, 'page.' + format);
            const image = await shot(
              '--format',
              format,
              '--omitBackground',
              ...args,
              ...(scope === 'full' ? ['--filePath', filePath] : []),
            );
            const bytes =
              scope === 'full'
                ? await readFile(filePath)
                : Buffer.from(image.base64, 'base64');
            const pixel = decode(bytes);
            assert.equal(pixel.format, format);
            assert.equal(pixel.width, width);
            assert.equal(pixel.height, height);
            assert.equal(pixel.background, 0);
            assert.equal(pixel.alpha, 255);
            assert.ok(pixel.red! > 200);
          }
        }
        const low = await shot('--format', 'webp', '--quality', '5');
        const high = await shot('--format', 'webp', '--quality', '95');
        assert.notEqual(low.base64, high.base64);
        const invalid = await runCli(
          ['take_screenshot', '--format', 'jpeg', '--omitBackground', '--json'],
          envCtx,
        );
        assert.notEqual(invalid.status, 0);
        assert.match(invalid.stdout + invalid.stderr, /VALIDATION/);
        const normal = await shot();
        assert.equal(
          decode(Buffer.from(normal.base64, 'base64')).background,
          255,
        );
      },
    );
  },
);
