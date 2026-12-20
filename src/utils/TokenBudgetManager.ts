/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
/* eslint-disable @typescript-eslint/no-explicit-any */

import {logger} from './logger.js';
import {safeStringify} from './safeJson.js';

export interface ToolCallRecord {
  toolName: string;
  timestamp: number;
  requestSize: number;
  responseSize: number;
  estimatedTokens: number;
  cumulativeTokens: number;
}

export interface TokenBudgetStats {
  currentUsage: number;
  maxTokens: number;
  usagePercentage: number;
  toolCallCount: number;
  topTools: Array<{tool: string; tokens: number; percentage: number}>;
  warnings: number[];
  recentCalls: ToolCallRecord[];
  suggestions: string[];
}

export class TokenBudgetManager {
  private readonly MAX_TOKENS = 200000;
  private readonly WARNING_THRESHOLDS = [0.8, 0.9, 0.95];
  private readonly AUTO_CLEANUP_THRESHOLD = 0.9;
  private readonly HISTORY_RETENTION = 5 * 60 * 1000;
  private currentUsage = 0;
  private toolCallHistory: ToolCallRecord[] = [];
  private warnings = new Set<number>();
  private sessionStartTime = Date.now();

  constructor() {
    logger.info('TokenBudgetManager initialized');
  }

  recordToolCall(toolName: string, request: any, response: any): void {
    try {
      const requestSize = safeStringify(request).length;
      const responseSize = safeStringify(response).length;
      const estimatedTokens = Math.ceil((requestSize + responseSize) / 4);
      this.currentUsage += estimatedTokens;
      this.toolCallHistory.push({
        toolName,
        timestamp: Date.now(),
        requestSize,
        responseSize,
        estimatedTokens,
        cumulativeTokens: this.currentUsage,
      });
      this.checkWarnings();
      if (this.shouldAutoCleanup()) this.autoCleanup();
    } catch (error) {
      logger.error('Failed to record tool call:', error);
    }
  }

  getUsagePercentage(): number {
    return Math.round((this.currentUsage / this.MAX_TOKENS) * 100);
  }

  private checkWarnings(): void {
    const ratio = this.currentUsage / this.MAX_TOKENS;
    for (const t of this.WARNING_THRESHOLDS) {
      if (ratio >= t && !this.warnings.has(t)) {
        logger.warn(
          `⚠️  Token Budget Warning: ${Math.round(t * 100)}% used! (${this.currentUsage}/${this.MAX_TOKENS})`,
        );
        this.warnings.add(t);
      }
    }
  }

  private shouldAutoCleanup(): boolean {
    return this.currentUsage / this.MAX_TOKENS >= this.AUTO_CLEANUP_THRESHOLD;
  }

  private autoCleanup(): void {
    const cutoff = Date.now() - this.HISTORY_RETENTION;
    this.toolCallHistory = this.toolCallHistory.filter(
      c => c.timestamp > cutoff,
    );
    this.currentUsage = this.toolCallHistory.reduce(
      (sum, c) => sum + c.estimatedTokens,
      0,
    );
    const ratio = this.currentUsage / this.MAX_TOKENS;
    this.warnings = new Set([...this.warnings].filter(t => ratio >= t));
  }

  getStats(): TokenBudgetStats & {sessionStartTime: number} {
    const byTool = new Map<string, number>();
    for (const c of this.toolCallHistory)
      byTool.set(c.toolName, (byTool.get(c.toolName) ?? 0) + c.estimatedTokens);
    const topTools = [...byTool.entries()]
      .map(([tool, tokens]) => ({
        tool,
        tokens,
        percentage: Math.round((tokens / this.currentUsage) * 100),
      }))
      .sort((a, b) => b.tokens - a.tokens)
      .slice(0, 10);
    return {
      currentUsage: this.currentUsage,
      maxTokens: this.MAX_TOKENS,
      usagePercentage: this.getUsagePercentage(),
      toolCallCount: this.toolCallHistory.length,
      topTools,
      warnings: [...this.warnings].map(t => Math.round(t * 100)),
      recentCalls: this.toolCallHistory.slice(-20),
      suggestions: this.generateSuggestions(topTools),
      sessionStartTime: this.sessionStartTime,
    };
  }

  private generateSuggestions(
    topTools: Array<{tool: string; tokens: number; percentage: number}>,
  ): string[] {
    const out: string[] = [];
    const ratio = this.currentUsage / this.MAX_TOKENS;
    if (ratio >= 0.95)
      out.push(
        '🚨 CRITICAL: Clear all caches immediately or start a new session',
      );
    else if (ratio >= 0.9)
      out.push(
        '⚠️  HIGH: Auto-cleanup triggered. Consider manual cleanup for better control',
      );
    else if (ratio >= 0.8)
      out.push(
        'ℹ️  MODERATE: Monitor usage closely. Use summary modes for large data',
      );
    for (const {tool, percentage} of topTools) {
      if (percentage > 30 && tool.includes('collect_code'))
        out.push(
          `💡 ${tool} uses ${percentage}% tokens. Try smartMode="summary" or "priority"`,
        );
    }
    if (out.length === 0)
      out.push('✅ Token usage is healthy. Continue monitoring.');
    return out;
  }

  manualCleanup(): void {
    this.autoCleanup();
  }
  reset(): void {
    this.currentUsage = 0;
    this.toolCallHistory = [];
    this.warnings.clear();
    this.sessionStartTime = Date.now();
  }
}
