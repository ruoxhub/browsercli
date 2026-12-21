/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

export interface ImportReference {
  specifier: string;
  kind: 'import' | 'export-from' | 'dynamic-import';
  line: number;
}

export interface EndpointCandidate {
  value: string;
  kind: 'path' | 'url';
  line: number;
}

export interface VendorFingerprint {
  name: string;
  evidence: string;
}

export interface ScriptScanResult {
  file: string;
  bytes: number;
  lines: number;
  imports: ImportReference[];
  sourceMappingUrl?: string;
  endpoints: EndpointCandidate[];
  fingerprints: VendorFingerprint[];
  counts: {
    imports: number;
    endpoints: number;
    fingerprints: number;
    stringLiterals: number;
  };
  extraction: {
    method: 'lexical-regex';
    confidence: 'medium';
    truncatedEndpoints: boolean;
    notes: string[];
  };
}

export interface ScanOptions {
  maxEndpoints?: number;
}

const DEFAULT_MAX_ENDPOINTS = 300;

const ASSET_EXTENSION_RE =
  /\.(?:css|png|jpe?g|gif|svg|ico|webp|woff2?|ttf|eot|map|mp4|webm|mp3)(?:[?#].*)?$/i;

const VENDOR_FINGERPRINTS: Array<{name: string; pattern: RegExp}> = [
  {
    name: 'react',
    pattern:
      /__REACT_DEVTOOLS_GLOBAL_HOOK__|ReactCurrentDispatcher|react(?:-dom)?(?:\.production)?(?:\.min)?\.js/,
  },
  {
    name: 'vue',
    pattern: /__VUE__|__vue_app__|Vue\.version|vue\.runtime\.(?:global|esm)/,
  },
  {
    name: 'jquery',
    pattern: /jQuery\.fn\.jquery|\$\.fn\.jquery|jquery(?:-\d[\w.-]*)?\.min\.js/,
  },
  {name: 'lodash', pattern: /__lodash_hash_undefined__|lodash(?:\.min)?\.js/},
  {name: 'axios', pattern: /axios(?:\.min)?\.js|AxiosError|isAxiosError/},
  {name: 'webpack', pattern: /__webpack_require__|webpackJsonp|webpackChunk/},
  {name: 'vite', pattern: /__vite__|vite\/client|__vite_ping/},
  {name: 'angular', pattern: /ng-version|angular(?:\.min)?\.js/},
  {name: 'next.js', pattern: /__NEXT_DATA__|_next\/static/},
  {name: 'moment', pattern: /moment\.version|moment(?:\.min)?\.js/},
  {name: 'dayjs', pattern: /dayjs(?:\.min)?\.js/},
  {name: 'echarts', pattern: /echarts(?:\.min)?\.js|__ECHARTS__/},
  {name: 'crypto-js', pattern: /CryptoJS\./},
  {name: 'socket.io', pattern: /socket\.io(?:\.min)?\.js|engine\.io/},
  {name: 'vue-router', pattern: /createRouter|__vueRouter__/},
  {name: 'react-router', pattern: /__reactRouterVersion|createBrowserRouter/},
];

interface StringLiteral {
  value: string;
  line: number;
}

/**
 * 扫描源代码字符串字面量并屏蔽注释（保留换行与偏移）。
 */
function scanLiteralsAndMaskComments(content: string): {
  literals: StringLiteral[];
  masked: string;
} {
  const literals: StringLiteral[] = [];
  let masked = '';
  let line = 1;
  let i = 0;
  const n = content.length;

  while (i < n) {
    const ch = content[i];
    const next = i + 1 < n ? content[i + 1] : '';

    if (ch === '/' && next === '/') {
      // line comment
      while (i < n && content[i] !== '\n') {
        masked += ' ';
        i += 1;
      }
      continue;
    }
    if (ch === '/' && next === '*') {
      masked += '  ';
      i += 2;
      while (i < n && !(content[i] === '*' && content[i + 1] === '/')) {
        if (content[i] === '\n') {
          masked += '\n';
          line += 1;
        } else {
          masked += ' ';
        }
        i += 1;
      }
      if (i < n) {
        masked += '  ';
        i += 2;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch;
      const startLine = line;
      let value = '';
      masked += ch;
      i += 1;
      while (i < n) {
        const c = content[i];
        if (c === '\\') {
          const escaped = i + 1 < n ? content[i + 1] : '';
          value += c + escaped;
          masked += c + escaped;
          i += 2;
          continue;
        }
        if (c === quote) {
          masked += quote;
          i += 1;
          break;
        }
        if (c === '\n') {
          line += 1;
          masked += '\n';
          value += '\n';
          i += 1;
          continue;
        }
        value += c;
        masked += c;
        i += 1;
      }
      if (value.length > 0) {
        literals.push({value, line: startLine});
      }
      continue;
    }
    if (ch === '\n') {
      line += 1;
    }
    masked += ch;
    i += 1;
  }

  return {literals, masked};
}

function lineOfOffset(content: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < content.length; i += 1) {
    if (content[i] === '\n') line += 1;
  }
  return line;
}

function extractImportReferences(masked: string): ImportReference[] {
  const refs: ImportReference[] = [];
  const seen = new Set<string>();
  const push = (
    specifier: string,
    kind: ImportReference['kind'],
    index: number,
  ) => {
    const key = `${kind}:${specifier}:${index}`;
    if (seen.has(key)) return;
    seen.add(key);
    refs.push({specifier, kind, line: lineOfOffset(masked, index)});
  };

  const staticRe = /\bimport\s+(?:[\w*\s{},$]+\s+from\s+)?['"]([^'"]+)['"]/g;
  let match: RegExpExecArray | null;
  while ((match = staticRe.exec(masked)) !== null) {
    push(match[1], 'import', match.index);
  }

  const exportFromRe = /\bexport\s+(?:\*|\{[^}]*\})\s+from\s+['"]([^'"]+)['"]/g;
  while ((match = exportFromRe.exec(masked)) !== null) {
    push(match[1], 'export-from', match.index);
  }

  const dynamicImportRe = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  while ((match = dynamicImportRe.exec(masked)) !== null) {
    push(match[1], 'dynamic-import', match.index);
  }

  return refs.sort((a, b) => a.line - b.line);
}

function classifyEndpoint(value: string): EndpointCandidate['kind'] | null {
  if (value.length < 2 || value.length > 2048) return null;
  if (/^https?:\/\/[^\s]+$/i.test(value)) return 'url';
  if (!value.startsWith('/')) return null;
  if (value.startsWith('//')) return null;
  if (/\s/.test(value)) return null;
  if (ASSET_EXTENSION_RE.test(value)) return null;
  if (!/^\/[\w\-./:@{}%?&=~+]*$/.test(value)) return null;
  return 'path';
}

/**
 * 对单份脚本文本执行零依赖词法扫描。
 */
export function scanScriptContent(
  content: string,
  file: string,
  options: ScanOptions = {},
): ScriptScanResult {
  const maxEndpoints = options.maxEndpoints ?? DEFAULT_MAX_ENDPOINTS;
  const {literals, masked} = scanLiteralsAndMaskComments(content);

  const imports = extractImportReferences(masked);

  const mappingMatch = /\/\/[#@]\s*sourceMappingURL=(\S+)/.exec(content);
  const sourceMappingUrl = mappingMatch ? mappingMatch[1] : undefined;

  const endpointMap = new Map<string, EndpointCandidate>();
  for (const literal of literals) {
    const kind = classifyEndpoint(literal.value);
    if (!kind) continue;
    if (!endpointMap.has(literal.value)) {
      endpointMap.set(literal.value, {
        value: literal.value,
        kind,
        line: literal.line,
      });
    }
  }
  const allEndpoints = Array.from(endpointMap.values());
  const truncatedEndpoints = allEndpoints.length > maxEndpoints;
  const endpoints = truncatedEndpoints
    ? allEndpoints.slice(0, maxEndpoints)
    : allEndpoints;

  const fingerprints: VendorFingerprint[] = [];
  for (const vendor of VENDOR_FINGERPRINTS) {
    const match = vendor.pattern.exec(masked);
    if (match) {
      fingerprints.push({
        name: vendor.name,
        evidence: match[0].slice(0, 60),
      });
    }
  }

  const lines = content.split('\n').length;
  return {
    file,
    bytes: Buffer.byteLength(content, 'utf8'),
    lines,
    imports,
    ...(sourceMappingUrl ? {sourceMappingUrl} : {}),
    endpoints,
    fingerprints,
    counts: {
      imports: imports.length,
      endpoints: allEndpoints.length,
      fingerprints: fingerprints.length,
      stringLiterals: literals.length,
    },
    extraction: {
      method: 'lexical-regex',
      confidence: 'medium',
      truncatedEndpoints,
      notes: [
        '基于词法/正则扫描，不做 AST 求值。',
        '字符串字面量中的端点候选可能包含误报，需结合上下文确认。',
      ],
    },
  };
}
