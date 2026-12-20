/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * EventMonitor — DOM 事件监听安装与卸载领域逻辑（L1）。
 */

import type {Frame} from '../../third_party/index.js';

import type {MonitorWindow} from './ExecutionContext.js';

export const DEFAULT_MONITOR_EVENTS = [
  'click',
  'dblclick',
  'mousedown',
  'mouseup',
  'keydown',
  'keyup',
  'keypress',
  'submit',
  'change',
  'input',
  'focus',
  'blur',
];

const INSTALL_MONITOR_SCRIPT = `
  (target, monitorId, events) => {
    const browserWindow = window;
    browserWindow.__mcp_monitors__ = browserWindow.__mcp_monitors__ || {};
    if (browserWindow.__mcp_monitors__[monitorId]) {
      return { error: 'Monitor already exists: ' + monitorId };
    }
    const listeners = {};
    Array.from(new Set(events)).forEach(eventType => {
      const handler = event => {
        const info = {
          monitor: monitorId,
          event: eventType,
          timestamp: new Date().toISOString(),
          target: (event.target && event.target.tagName) || 'unknown',
        };
        if (event.target && event.target.id) info.targetId = event.target.id;
        if (event.target && event.target.className) info.targetClass = event.target.className;
        if (event.key) info.key = event.key;
        if (event.code) info.code = event.code;
        if (event.clientX !== undefined) {
          info.position = { x: event.clientX, y: event.clientY };
        }
        console.log('[MCP Event]', info);
      };
      target.addEventListener(eventType, handler, true);
      listeners[eventType] = handler;
    });
    browserWindow.__mcp_monitors__[monitorId] = {target, listeners};
    return {success: true, monitorId, eventCount: Object.keys(listeners).length};
  }
`;

export interface EventMonitorResult {
  error?: string;
  monitorId?: string;
  eventCount?: number;
}

export async function installEventMonitor(
  frame: Frame,
  params: {
    selector: string;
    monitorId: string;
    events: string[];
  },
): Promise<EventMonitorResult> {
  const {selector, monitorId, events} = params;

  if (selector === 'window') {
    return await frame.evaluate(
      ({fn, id, evts}) => {
        const installer = eval(fn);
        return installer(window, id, evts);
      },
      {fn: INSTALL_MONITOR_SCRIPT, id: monitorId, evts: events},
    );
  }

  if (selector === 'document') {
    return await frame.evaluate(
      ({fn, id, evts}) => {
        const installer = eval(fn);
        return installer(document, id, evts);
      },
      {fn: INSTALL_MONITOR_SCRIPT, id: monitorId, evts: events},
    );
  }

  const loc = frame.locator(selector);
  const count = await loc.count();
  if (count === 0) {
    return {error: `Element not found: ${selector}`};
  }

  return await loc.evaluate(
    (target, {fn, id, evts}) => {
      const installer = eval(fn);
      return installer(target, id, evts);
    },
    {fn: INSTALL_MONITOR_SCRIPT, id: monitorId, evts: events},
  );
}

export async function stopEventMonitor(
  frame: Frame,
  monitorId: string,
): Promise<{error?: string}> {
  return await frame.evaluate((id: string) => {
    const browserWindow = window as unknown as MonitorWindow;
    if (
      !browserWindow.__mcp_monitors__ ||
      !browserWindow.__mcp_monitors__[id]
    ) {
      return {error: `Monitor not found: ${id}`};
    }

    const {target, listeners} = browserWindow.__mcp_monitors__[id];
    Object.entries(listeners).forEach(([eventType, handler]) => {
      target.removeEventListener(eventType, handler, true);
    });

    delete browserWindow.__mcp_monitors__[id];
    return {};
  }, monitorId);
}
