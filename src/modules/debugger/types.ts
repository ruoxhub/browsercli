/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
export interface BreakpointLocation {
  scriptId?: string;
  url?: string;
  lineNumber: number;
  columnNumber?: number;
}
export interface Location {
  scriptId: string;
  lineNumber: number;
  columnNumber?: number;
}

export interface BreakpointInfo {
  breakpointId: string;
  location: BreakpointLocation;
  requestedLocation?: BreakpointLocation;
  resolvedLocations?: Location[];
  condition?: string;
  enabled: boolean;
  hitCount: number;
  createdAt: number;
}

export interface Scope {
  type:
    | 'global'
    | 'local'
    | 'with'
    | 'closure'
    | 'catch'
    | 'block'
    | 'script'
    | 'eval'
    | 'module'
    | 'wasm-expression-stack';
  object: {
    type: string;
    objectId?: string;
    className?: string;
    description?: string;
  };
  name?: string;
  startLocation?: Location;
  endLocation?: Location;
}

export interface CallFrame {
  callFrameId: string;
  functionName: string;
  location: Location;
  url: string;
  scopeChain: Scope[];
  this: unknown;
}

export interface PausedState {
  callFrames: CallFrame[];
  reason: string;
  data?: unknown;
  hitBreakpoints?: string[];
  timestamp: number;
}
export interface DebuggerPausedEvent {
  callFrames: CallFrame[];
  reason: string;
  data?: unknown;
  hitBreakpoints?: string[];
}
export interface DebuggerBreakpointResolvedEvent {
  breakpointId: string;
  location?: unknown;
}
export interface AutoRecoveryEvent {
  breakpointId: string;
  signature: string;
  hitCount: number;
  timestamp: number;
  actions: string[];
  error?: string;
}
