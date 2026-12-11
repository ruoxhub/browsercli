/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
/* eslint-disable @typescript-eslint/no-explicit-any */

export interface PaginationOptions {
  pageSize?: number;
  pageIdx?: number;
}

export interface CollectCodeOptions {
  url: string;
  depth?: number;
  timeout?: number;
  includeInline?: boolean;
  includeExternal?: boolean;
  includeDynamic?: boolean;
  includeServiceWorker?: boolean;
  includeWebWorker?: boolean;
  filterRules?: string[];
  smartMode?: 'summary' | 'priority' | 'incremental' | 'full';
  compress?: boolean;
  streaming?: boolean;
  maxTotalSize?: number;
  maxFileSize?: number;
  priorities?: string[];
  dynamicWaitMs?: number;
}

export interface CodeFile {
  url: string;
  content: string;
  size: number;
  type: 'inline' | 'external' | 'dynamic' | 'service-worker' | 'web-worker';
  loadTime?: number;
  metadata?: Record<string, unknown>;
}

export interface DependencyNode {
  id: string;
  url: string;
  type: string;
}
export interface DependencyEdge {
  from: string;
  to: string;
  type: 'import' | 'require' | 'script';
}
export interface DependencyGraph {
  nodes: DependencyNode[];
  edges: DependencyEdge[];
}

export interface CollectCodeResult {
  files: CodeFile[];
  dependencies: DependencyGraph;
  totalSize: number;
  collectTime: number;
  summaries?: Array<{
    url: string;
    size: number;
    type: string;
    hasEncryption: boolean;
    hasAPI: boolean;
    hasObfuscation: boolean;
    functions: string[];
    imports: string[];
    preview: string;
  }>;
  error?: string;
  message?: string;
  warning?: string;
}

export interface ScopeVariable {
  name: string;
  value: any;
  type: string;
  scope:
    | 'global'
    | 'local'
    | 'with'
    | 'closure'
    | 'catch'
    | 'block'
    | 'script'
    | 'eval'
    | 'module';
  writable?: boolean;
  configurable?: boolean;
  enumerable?: boolean;
  objectId?: string;
}

export interface ReverseTaskDescriptor {
  taskId: string;
  slug: string;
  targetUrl: string;
  goal: string;
  currentStage?: string;
  currentSummary?: string;
  successCriteria?: Record<string, unknown>;
  targetContext?: Record<string, unknown>;
  tags?: string[];
  archivedAt?: number;
  createdAt: number;
  updatedAt: number;
}

export interface ReverseTaskEvent {
  stage: string;
  action: string;
  status: string;
  [key: string]: unknown;
}

export interface ReverseTaskHandle {
  taskId: string;
  taskDir: string;
  descriptor: ReverseTaskDescriptor;
  appendTimeline(event: ReverseTaskEvent): Promise<void>;
  appendLog(name: string, value: Record<string, unknown>): Promise<void>;
  writeSnapshot(name: string, value: unknown): Promise<void>;
}
