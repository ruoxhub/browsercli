/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * hookScriptTemplates — HookTypeRegistry 内置插件共用的浏览器脚本模板辅助函数。
 */

import type {
  BuilderConfig,
  CaptureOptions,
  HookCodeBuilder,
} from './HookCodeBuilder.js';

export interface HookScriptContext {
  readonly config: BuilderConfig;
  readonly hookId: string;
  readonly storeKey: string;
  readonly maxRecords: number;
}

export function createHookScriptContext(
  builder: HookCodeBuilder,
): HookScriptContext {
  const config = builder.getConfig();
  return {
    config,
    hookId: config.hookId,
    storeKey: config.store.globalKey || '__hookStore',
    maxRecords: config.store.maxRecords || 500,
  };
}

export function buildStackFieldLine(
  stack: CaptureOptions['stack'],
  indent: string,
): string | null {
  if (!stack) return null;
  const maxFrames = typeof stack === 'number' ? stack : 10;
  return `${indent}stack: new Error().stack.split('\\n').slice(2, ${2 + maxFrames}).join('\\n'),`;
}

export function buildPushRecordLines(
  ctx: HookScriptContext,
  recordExpr: string,
  indent: string,
): string[] {
  return [
    `${indent}const __records = window.${ctx.storeKey}['${ctx.hookId}'];`,
    `${indent}if (__records.length >= ${ctx.maxRecords}) __records.shift();`,
    `${indent}__records.push(${recordExpr});`,
  ];
}

export function buildStoreHelperLines(
  ctx: HookScriptContext,
  consoleLabel: string,
  indent: string,
): string[] {
  const lines = [
    `${indent}const __store = function(data) {`,
    ...buildPushRecordLines(ctx, 'data', `${indent}  `),
  ];
  if (ctx.config.store.console) {
    lines.push(
      `${indent}  console.log('[${ctx.hookId}] ${consoleLabel}', data);`,
    );
  }
  lines.push(`${indent}};`);
  return lines;
}

export function buildRestoreRegistrationLines(
  hookId: string,
  target: string,
  restoreBody: string,
  indent = '  ',
): string[] {
  return [
    `${indent}window.__mcp_hooks__ = window.__mcp_hooks__ || {};`,
    `${indent}window.__mcp_hooks__[${JSON.stringify(hookId)}] = { target: ${JSON.stringify(target)}, restore: function() { ${restoreBody} } };`,
  ];
}

export function wrapHookIIFE(
  ctx: HookScriptContext,
  options: {
    headerComment: string;
    readyMessage: string;
    bodyLines: string[];
    restore?: {target: string; body: string};
  },
): string {
  const lines: string[] = [
    `// ${options.headerComment}`,
    `// ID: ${ctx.hookId}`,
    `(function() {`,
    `  'use strict';`,
    `  if (!window.${ctx.storeKey}) window.${ctx.storeKey} = {};`,
    `  if (!window.${ctx.storeKey}['${ctx.hookId}']) window.${ctx.storeKey}['${ctx.hookId}'] = [];`,
    ...options.bodyLines,
  ];
  if (options.restore) {
    lines.push(
      ...buildRestoreRegistrationLines(
        ctx.hookId,
        options.restore.target,
        options.restore.body,
      ),
    );
  }
  lines.push(
    `  console.log(${JSON.stringify(options.readyMessage)});`,
    `})();`,
  );
  return lines.join('\n');
}
