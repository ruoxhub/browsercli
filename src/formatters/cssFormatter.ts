/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * CSS 层叠样式格式化器 — 将 CDP CSS.getMatchedStylesForNode 的原始结构
 * 归约为可读的层叠报告（active/overloaded 状态、分页、文本渲染）。
 *
 * 移植自 chrome-devtools-mcp 的 CssFormatter，但输入是原生 CDP 响应而非
 * DevTools 前端对象模型。
 */

export interface RawCssProperty {
  name: string;
  value?: string;
  text?: string | null;
  important?: boolean;
  disabled?: boolean;
}

interface RawRule {
  selectorList: {text: string};
  origin: string;
  style: {
    cssProperties: RawCssProperty[];
    styleSheetId?: string;
    range?: {startLine: number};
  };
}

interface RawMatchEntry {
  rule: RawRule;
}

export interface RawMatchedStyles {
  inlineStyle?: {cssProperties: RawCssProperty[]};
  matchedCSSRules?: RawMatchEntry[];
  pseudoElements?: Array<{pseudoType: string; matches: RawMatchEntry[]}>;
  inherited?: Array<{
    inlineStyle?: {cssProperties: RawCssProperty[]};
    matchedCSSRules?: RawMatchEntry[];
  }>;
}

export interface CssPropertyLine {
  name: string;
  value: string;
  status: 'active' | 'overloaded';
  resolvedValue?: string;
  important: boolean;
}

export interface CssRuleReport {
  type: 'inline' | 'matched' | 'inherited' | 'pseudo';
  selector: string;
  origin: string;
  source?: string;
  important?: boolean;
  properties: CssPropertyLine[];
}

export interface CssStylesReport {
  elementSelector: string;
  rules: CssRuleReport[];
  totalRules: number;
  page: {pageSize?: number; pageIdx: number; totalPages: number};
}

/** 去掉 longhand 展开（text 为空的重复条目），保留 authored 声明。 */
function dedupeProperties(props: RawCssProperty[]): CssPropertyLine[] {
  const authored = props.filter(p => p.text);
  const source = authored.length > 0 ? authored : props;
  return source.map(p => ({
    name: p.name,
    value: p.value ?? '',
    status: 'active',
    important: p.important === true,
  }));
}

/**
 * 按已排好优先级（高 → 低）的规则列表标注 active/overloaded。
 * 传入独立的 seen 集合，使伪元素等不同层叠组互不干扰。
 *
 * ponytail: 只按来源优先级 + 源码顺序模拟层叠，不处理 !important
 * 反转（低优先级规则里的 !important 应压过高优先级普通声明）与
 * 简写/展开覆盖（margin vs margin-top）。已知局限，升级路径：
 * 组内先按 important 分组排序，或直接用 CDP 的 computed style 验证。
 */
function markCascade(rules: CssRuleReport[], seen: Set<string>): void {
  for (const rule of rules) {
    // 规则内部后声明的胜出，倒序扫描使最后一条声明先被认领为 active。
    for (const p of [...rule.properties].reverse()) {
      if (seen.has(p.name)) {
        p.status = 'overloaded';
      } else {
        seen.add(p.name);
      }
    }
  }
}

function ruleToReport(
  entry: RawMatchEntry,
  type: CssRuleReport['type'],
): CssRuleReport {
  const {rule} = entry;
  const properties = dedupeProperties(rule.style.cssProperties);
  return {
    type,
    selector: rule.selectorList.text,
    origin: rule.origin,
    source: rule.style.styleSheetId ? 'stylesheet' : '<style>',
    important: properties.some(p => p.important),
    properties,
  };
}

/** Compute the names before pagination. Pseudo-elements have separate computed styles. */
export function computedStyleNames(
  raw: RawMatchedStyles,
  extra: string[] = [],
): string[] {
  const names = new Set(['display', 'width', 'height']);
  for (const entry of [raw, ...(raw.inherited ?? [])]) {
    const styles = [
      entry.inlineStyle,
      ...(entry.matchedCSSRules?.map(match => match.rule.style) ?? []),
    ];
    for (const style of styles) {
      for (const prop of style?.cssProperties ?? []) names.add(prop.name);
    }
  }
  for (const name of extra)
    names.add(name.startsWith('--') ? name : name.toLowerCase());
  return [...names];
}

export function formatMatchedStyles(
  raw: RawMatchedStyles,
  options: {elementSelector: string; pageSize?: number; pageIdx?: number},
): CssStylesReport {
  const inlineRules: CssRuleReport[] = [];
  if (raw.inlineStyle) {
    const properties = dedupeProperties(raw.inlineStyle.cssProperties);
    inlineRules.push({
      type: 'inline',
      selector: 'inline style',
      origin: 'inline',
      source: 'style attribute',
      important: properties.some(p => p.important),
      properties,
    });
  }
  const matchedRules = (raw.matchedCSSRules ?? []).map(entry =>
    ruleToReport(entry, 'matched'),
  );
  const pseudoGroups = (raw.pseudoElements ?? []).map(pseudo =>
    (pseudo.matches ?? []).map(match => ruleToReport(match, 'pseudo')),
  );
  // inherited[] 按最近祖先优先排列（immediate parent 在 index 0），
  // 组内 matchedCSSRules 仍为 CDP 升序（后者胜出）。
  const inheritedGroups = (raw.inherited ?? []).map(inh => {
    const group = (inh.matchedCSSRules ?? []).map(entry =>
      ruleToReport(entry, 'inherited'),
    );
    if (inh.inlineStyle?.cssProperties.length) {
      group.push({
        type: 'inherited',
        selector: 'inline style',
        origin: 'inline',
        source: 'style attribute',
        properties: dedupeProperties(inh.inlineStyle.cssProperties),
      });
    }
    return group;
  });

  // 扁平输出保持 CDP payload 顺序：inline → matched → pseudo → inherited。
  const rules: CssRuleReport[] = [
    ...inlineRules,
    ...matchedRules,
    ...pseudoGroups.flat(),
    ...inheritedGroups.flat(),
  ];

  // 宿主层叠：inline > matched（升序，后者胜）> inherited
  //（按祖先由近到远，组内升序）。
  const seen = new Set<string>();
  markCascade(inlineRules, seen);
  markCascade([...matchedRules].reverse(), seen);
  for (const group of inheritedGroups) {
    markCascade([...group].reverse(), seen);
  }
  // 伪元素是独立元素，各自使用独立的 seen 集合。
  for (const group of pseudoGroups) {
    markCascade([...group].reverse(), new Set<string>());
  }

  const totalRules = rules.length;
  const pageSize = options.pageSize;
  const pageIdx = options.pageIdx ?? 0;
  const totalPages = pageSize
    ? Math.max(1, Math.ceil(totalRules / pageSize))
    : 1;

  const paginated = pageSize
    ? rules.slice(pageIdx * pageSize, (pageIdx + 1) * pageSize)
    : rules;

  return {
    elementSelector: options.elementSelector,
    rules: paginated,
    totalRules,
    page: {pageSize, pageIdx, totalPages},
  };
}

export function renderCssStylesReport(report: CssStylesReport): string {
  const lines: string[] = [];
  lines.push(`### CSS styles for \`${report.elementSelector}\``);
  lines.push(
    `(${report.totalRules} rule(s), page ${report.page.pageIdx + 1}/${report.page.totalPages})`,
  );
  for (const rule of report.rules) {
    lines.push('');
    const suffix = rule.origin === 'user-agent' ? ' [user-agent]' : '';
    lines.push(`* ${rule.selector}${suffix}`);
    for (const p of rule.properties) {
      const marker = p.status === 'overloaded' ? '[overloaded] ' : '';
      const bang = p.important ? ' !important' : '';
      lines.push(`  - ${marker}${p.name}: ${p.value}${bang}`);
    }
  }
  return lines.join('\n');
}
