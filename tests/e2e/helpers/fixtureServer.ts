/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import http, {type IncomingMessage, type ServerResponse} from 'node:http';
import type {AddressInfo} from 'node:net';

import {WebSocketServer} from 'ws';

export interface RecordedHttpRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

export interface FixtureServerHandle {
  baseUrl: string;
  wsUrl: string;
  getRequestLog: () => RecordedHttpRequest[];
  clearRequestLog: () => void;
  close: () => Promise<void>;
}

// Valid minimal 52-byte WebAssembly module exporting add(i32, i32) -> i32 and memory ("mem").
const MINIMAL_ADD_WASM = Buffer.from([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x07, 0x01, 0x60, 0x02,
  0x7f, 0x7f, 0x01, 0x7f, 0x03, 0x02, 0x01, 0x00, 0x05, 0x03, 0x01, 0x00, 0x01,
  0x07, 0x0d, 0x02, 0x03, 0x61, 0x64, 0x64, 0x00, 0x00, 0x03, 0x6d, 0x65, 0x6d,
  0x02, 0x00, 0x0a, 0x09, 0x01, 0x07, 0x00, 0x20, 0x00, 0x20, 0x01, 0x6a, 0x0b,
]);

const HOME_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>E2E Fixture Home</title>
  <style>
    .styled-box {
      color: rgb(255, 0, 0);
      font-size: 18px;
      padding: 10px;
      background-color: rgb(240, 240, 240);
    }
  </style>
</head>
<body>
  <h1 id="main-heading">Fixture Home</h1>
  <p id="status-text" class="styled-box">Ready</p>
  <button id="btn-click" onclick="window.__clicked = (window.__clicked || 0) + 1; document.getElementById('status-text').textContent = 'Clicked ' + window.__clicked;">Click Me</button>
  <button id="btn-dbl" ondblclick="document.getElementById('status-text').textContent = 'Double Clicked'">Double Click</button>
  <button id="btn-hover" onmouseover="document.getElementById('status-text').textContent = 'Hovered'">Hover Target</button>
  <button id="btn-log" onclick="console.log('home-log', {ok: true})">Emit Log</button>
  <a id="link-form" href="/form">Go To Form</a>
  <script>
    window.__clicked = 0;
    window.appApi = {
      sign: function(x) { return 'sig_' + String(x); }
    };
    window.secretCompute = function(a, b) {
      return String(a) + ':' + String(b);
    };
    window.__propTarget = { token: 'init' };
  </script>
</body>
</html>`;

const FORM_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>E2E Fixture Form</title>
  <style>
    #drag-source { width: 100px; height: 40px; background: #cde; margin: 8px; }
    #drag-target { width: 140px; height: 60px; border: 2px dashed #333; margin: 8px; }
    #scroll-spacer { height: 1800px; }
  </style>
</head>
<body>
  <h1>Interactive Form</h1>
  <form id="e2e-form">
    <label for="name-input">Name</label>
    <input id="name-input" type="text" placeholder="Enter name" />
    <label for="email-input">Email</label>
    <input id="email-input" type="email" placeholder="Enter email" />
    <label for="agree-checkbox">Agree</label>
    <input id="agree-checkbox" type="checkbox" />
    <label for="role-select">Role</label>
    <select id="role-select">
      <option value="user">User</option>
      <option value="admin">Admin</option>
    </select>
    <label for="file-input">Upload</label>
    <input id="file-input" type="file" multiple />
    <button id="submit-btn" type="button" onclick="document.getElementById('form-result').textContent = document.getElementById('name-input').value + '|' + document.getElementById('email-input').value + '|' + document.getElementById('agree-checkbox').checked + '|' + document.getElementById('role-select').value">Submit Form</button>
  </form>
  <div id="form-result"></div>
  <div id="upload-result"></div>
  <div id="key-result"></div>
  <div id="drag-source">Drag Me</div>
  <div id="drag-target" onmouseup="this.dataset.dropped = 'yes'; this.textContent = 'Dropped';">Drop Zone</div>
  <button id="spawn-delayed" type="button" onclick="setTimeout(function() { var el = document.createElement('div'); el.id = 'delayed-el'; el.textContent = 'Appeared Text'; document.getElementById('delayed-container').appendChild(el); }, 60);">Spawn Delayed</button>
  <div id="delayed-container"></div>
  <div id="scroll-spacer"></div>
  <div id="bottom-marker">Bottom Marker</div>
  <script>
    document.getElementById('file-input').addEventListener('change', function(e) {
      var names = Array.from(e.target.files || []).map(function(f) { return f.name; });
      document.getElementById('upload-result').textContent = names.join(',');
    });
    document.getElementById('name-input').addEventListener('keydown', function(e) {
      document.getElementById('key-result').textContent = 'key:' + e.key;
    });
  </script>
</body>
</html>`;

const IFRAME_PARENT_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><title>Iframe Parent</title></head>
<body>
  <h1>Parent Frame</h1>
  <iframe id="child-frame" name="childFrame" src="/iframe-child" width="420" height="220"></iframe>
  <script>window.__frameRole = 'parent';</script>
</body>
</html>`;

const IFRAME_CHILD_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><title>Iframe Child</title></head>
<body>
  <h2>Child Frame</h2>
  <p id="child-text">Inside Child Iframe</p>
  <button id="child-btn" onclick="document.getElementById('child-text').textContent = 'Child Clicked';">Child Click</button>
  <script>window.__frameRole = 'child';</script>
</body>
</html>`;

const DIALOG_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><title>Dialog Fixture</title></head>
<body>
  <h1>Dialog Fixture</h1>
  <button id="btn-alert" onclick="alert('e2e-alert'); document.getElementById('dialog-out').textContent = 'alert-done';">Alert</button>
  <button id="btn-confirm" onclick="var ok = confirm('e2e-confirm'); document.getElementById('dialog-out').textContent = 'confirm:' + ok;">Confirm</button>
  <button id="btn-prompt" onclick="var val = prompt('e2e-prompt', 'fallback'); document.getElementById('dialog-out').textContent = 'prompt:' + val;">Prompt</button>
  <div id="dialog-out"></div>
</body>
</html>`;

const CONSOLE_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><title>Console Fixture</title></head>
<body>
  <h1>Console Fixture</h1>
  <button id="emit-more" onclick="console.log('e2e-extra-log', 42)">Emit More</button>
  <script>
    console.log('e2e-info-msg', {count: 1});
    console.warn('e2e-warn-msg');
    console.error('e2e-error-msg');
  </script>
</body>
</html>`;

const HINT_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><title>Hint Fixture</title></head>
<body>
  <h1>Hint Fixture</h1>
  <svg style="display:none" aria-hidden="true"><symbol id="icon-trash"><path d="M0 0h4v4H0z"></path></symbol><symbol id="icon-edit"><path d="M0 0h4v4H0z"></path></symbol></svg>
  <ul id="hint-rows">
    <li class="row" data-row="1">
      <span class="row-title">Order #123</span>
      <button class="icon-btn" data-testid="del-123" onclick="window.__hinted = 'del-123'"><svg width="16" height="16"><use href="#icon-trash"></use></svg></button>
    </li>
    <li class="row" data-row="2">
      <span class="row-title">Order #456</span>
      <button class="icon-btn" onclick="window.__hinted = 'del-456'"><i class="fa fa-trash"></i></button>
    </li>
  </ul>
  <div id="hint-out"></div>
  <script>window.__hinted = '';</script>
</body>
</html>`;

const OBSERVE_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><title>Observe Fixture</title></head>
<body>
  <h1>Observe Fixture</h1>
  <button id="fire" onclick="fireRequests()">fire</button>
  <div id="status">idle</div>
  <form id="readback-form">
    <input id="plain" name="plain" />
    <input id="short" name="short" maxlength="4" />
    <input id="masked" name="masked" />
    <input id="pwd" name="pwd" type="password" />
    <div id="rich" contenteditable="true"></div>
  </form>
  <script>
    window.__fired = 0;
    window.__masked = '';
    function fireRequests() {
      window.__fired += 1;
      fetch('/api/sign?payload=observe').then(r => r.json()).then(() => {
        document.getElementById('status').textContent = 'fast-done';
      });
      fetch('/api/slow?ms=2500').catch(() => undefined);
      setTimeout(() => { throw new Error('observe fixture page error'); }, 10);
      document.getElementById('status').textContent = 'fired';
    }
    document.getElementById('masked').addEventListener('input', event => {
      const el = event.target;
      window.__masked = el.value;
      el.value = el.value.replace(/[0-9]/g, '*');
    });
    document.getElementById('masked').addEventListener('change', event => {
      const el = event.target;
      if (el.value !== window.__masked) {
        el.value = window.__masked.replace(/[0-9]/g, '*');
      }
    });
  </script>
</body>
</html>`;

const OBFUSCATED_JS = `// Fixture script for debugger, collector, hooks, and network initiator tests
window.DebugTarget = {
  version: '1.0.0',
  secret: {
    key: 'alpha-key',
    rounds: 3
  }
};

function computeToken(input, salt) {
  const combined = String(input) + ':' + String(salt);
  let hash = 0;
  for (let i = 0; i < combined.length; i += 1) {
    hash = (hash * 31 + combined.charCodeAt(i)) >>> 0;
  }
  const token = 'tk_' + hash.toString(16);
  return token;
}

function triggerSignedFetch(payload) {
  const sig = computeToken(payload, 'e2e-salt');
  const targetUrl = '/api/sign?payload=' + encodeURIComponent(payload) + '&sig=' + sig;
  return fetch(targetUrl, {
    headers: {'X-E2E-Sig': sig}
  }).then(function(res) {
    return res.json();
  });
}

function triggerXhrRequest(payload) {
  return new Promise(function(resolve, reject) {
    const xhr = new XMLHttpRequest();
    xhr.open('GET', '/api/sign?via=xhr&payload=' + encodeURIComponent(payload));
    xhr.onload = function() { resolve(xhr.responseText); };
    xhr.onerror = function() { reject(new Error('xhr failed')); };
    xhr.send();
  });
}

function runDynamicEval(expr) {
  return eval(expr);
}

window.computeToken = computeToken;
window.triggerSignedFetch = triggerSignedFetch;
window.triggerXhrRequest = triggerXhrRequest;
window.runDynamicEval = runDynamicEval;
`;

const DEBUG_TARGET_HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Debug Target Fixture</title>
</head>
<body>
  <h1>Debug Target</h1>
  <button id="dbg-btn" onclick="window.__lastEvt = 'dbg'; document.getElementById('dbg-out').textContent = 'dbg-clicked';">Debug Button</button>
  <div id="dbg-out"></div>
  <script src="/obfuscated.js"></script>
  <script>
    localStorage.setItem('e2e_ls_key', 'ls_val');
    sessionStorage.setItem('e2e_ss_key', 'ss_val');
    document.cookie = 'e2e_cookie=ck_val; path=/';
    window.openTestWebSocket = function(wsUrl) {
      return new Promise(function(resolve, reject) {
        var ws = new WebSocket(wsUrl);
        window.__testWs = ws;
        ws.onopen = function() {
          ws.send(JSON.stringify({action: 'ping', seq: 1}));
          var bin = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);
          ws.send(bin.buffer);
          resolve('ws-open');
        };
        ws.onerror = function() { reject(new Error('ws-error')); };
      });
    };
  </script>
</body>
</html>`;

const TRAP_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><title>Debugger Trap</title></head>
<body>
  <h1>Trap Page</h1>
  <script>
    window.__trapEnabled = false;
    window.triggerTrap = function() {
      window.__trapEnabled = true;
      setTimeout(function tick() {
        if (window.__trapEnabled) {
          debugger;
        }
      }, 10);
    };
    window.evalTrap = function() {
      return eval('20 + 22');
    };
  </script>
</body>
</html>`;

const WASM_HTML = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8" /><title>WASM Fixture</title></head>
<body>
  <h1>WASM Fixture</h1>
  <div id="wasm-result">pending</div>
  <script>
    (async function() {
      const resp = await fetch('/add.wasm');
      const result = await WebAssembly.instantiateStreaming(resp);
      window.__wasmExports = result.instance.exports;
      const sum = window.__wasmExports.add(20, 22);
      document.getElementById('wasm-result').textContent = String(sum);
    })();
  </script>
</body>
</html>`;

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise(resolve => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
    req.on('error', () => resolve(''));
  });
}

function sendText(
  res: ServerResponse,
  status: number,
  contentType: string,
  body: string | Buffer,
): void {
  res.writeHead(status, {'Content-Type': contentType});
  res.end(body);
}

export async function startFixtureServer(): Promise<FixtureServerHandle> {
  const requestLog: RecordedHttpRequest[] = [];

  const server = http.createServer((req, res) => {
    void (async () => {
      const reqUrl = req.url ?? '/';
      const parsed = new URL(reqUrl, 'http://127.0.0.1');
      const body = await readBody(req);

      requestLog.push({
        method: req.method ?? 'GET',
        url: reqUrl,
        headers: req.headers,
        body,
      });

      switch (parsed.pathname) {
        case '/':
          sendText(res, 200, 'text/html; charset=utf-8', HOME_HTML);
          return;
        case '/form':
          sendText(res, 200, 'text/html; charset=utf-8', FORM_HTML);
          return;
        case '/iframe':
          sendText(res, 200, 'text/html; charset=utf-8', IFRAME_PARENT_HTML);
          return;
        case '/iframe-child':
          sendText(res, 200, 'text/html; charset=utf-8', IFRAME_CHILD_HTML);
          return;
        case '/dialog':
          sendText(res, 200, 'text/html; charset=utf-8', DIALOG_HTML);
          return;
        case '/console':
          sendText(res, 200, 'text/html; charset=utf-8', CONSOLE_HTML);
          return;
        case '/hints':
          sendText(res, 200, 'text/html; charset=utf-8', HINT_HTML);
          return;
        case '/observe':
          sendText(res, 200, 'text/html; charset=utf-8', OBSERVE_HTML);
          return;
        case '/debug-target':
          sendText(res, 200, 'text/html; charset=utf-8', DEBUG_TARGET_HTML);
          return;
        case '/obfuscated.js':
          sendText(
            res,
            200,
            'application/javascript; charset=utf-8',
            OBFUSCATED_JS,
          );
          return;
        case '/trap':
          sendText(res, 200, 'text/html; charset=utf-8', TRAP_HTML);
          return;
        case '/wasm':
          sendText(res, 200, 'text/html; charset=utf-8', WASM_HTML);
          return;
        case '/add.wasm':
          sendText(res, 200, 'application/wasm', MINIMAL_ADD_WASM);
          return;
        case '/api/sign': {
          const payload = parsed.searchParams.get('payload') ?? 'empty';
          const query = Object.fromEntries(parsed.searchParams.entries());
          sendText(
            res,
            200,
            'application/json; charset=utf-8',
            JSON.stringify({
              ok: true,
              method: req.method ?? 'GET',
              query,
              headers: req.headers,
              body,
              signature: `srv_${payload}`,
            }),
          );
          return;
        }
        case '/api/slow': {
          const ms = Number(parsed.searchParams.get('ms') ?? '2500');
          await new Promise(resolve => setTimeout(resolve, ms));
          sendText(
            res,
            200,
            'application/json; charset=utf-8',
            JSON.stringify({ok: true, slow: ms}),
          );
          return;
        }
        case '/api/large': {
          const items = Array.from({length: 300}, (_, i) => ({
            id: i,
            token: `tok_${'x'.repeat(60)}_${i}`,
          }));
          sendText(
            res,
            200,
            'application/json; charset=utf-8',
            JSON.stringify({ok: true, count: items.length, items}),
          );
          return;
        }
        default:
          sendText(
            res,
            404,
            'application/json; charset=utf-8',
            JSON.stringify({error: 'Not Found', path: parsed.pathname}),
          );
      }
    })();
  });

  const wss = new WebSocketServer({server, path: '/ws'});
  wss.on('connection', ws => {
    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        const buf = Buffer.isBuffer(data)
          ? data
          : Buffer.from(data as ArrayBuffer);
        ws.send(buf, {binary: true});
      } else {
        const text = typeof data === 'string' ? data : data.toString('utf-8');
        ws.send(JSON.stringify({echo: true, received: text}));
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const wsUrl = `ws://127.0.0.1:${addr.port}/ws`;

  return {
    baseUrl,
    wsUrl,
    getRequestLog: () => [...requestLog],
    clearRequestLog: () => {
      requestLog.length = 0;
    },
    close: async () => {
      for (const client of wss.clients) {
        client.terminate();
      }
      await new Promise<void>(resolve => {
        wss.close(() => {
          server.close(() => resolve());
        });
      });
    },
  };
}
