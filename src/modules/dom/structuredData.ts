/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

interface DomReadField {
  key: string;
  selector?: string;
  type: 'text' | 'attribute' | 'checked' | 'value' | 'exists';
  attribute?: string;
}

type Query =
  | {mode: 'fields'; selector: string; fields: DomReadField[]; maxNodes: number}
  | {mode: 'discover' | 'table' | 'list'; selector?: string; maxRows: number};

/** Runs in the selected Frame. Apply the same policy before reading any field or preview. */
export function collectStructuredData(query: Query) {
  const marker =
    /password|passwd|pwd|csrf|xsrf|token|secret|api[-_]?key|credential|auth|one-time-code|cc-|session|nonce|otp/i;
  function marked(element: Element) {
    return (
      element.matches(
        'input[type=password i],input[type=hidden i],input[type=file i],script,style,noscript,template,meta',
      ) ||
      ['name', 'id', 'autocomplete', 'aria-label', 'placeholder'].some(name =>
        marker.test(element.getAttribute(name) ?? ''),
      ) ||
      element.getAttributeNames().some(name => marker.test(name))
    );
  }
  function protectedNode(element: Element) {
    for (
      let parent: Element | null = element;
      parent;
      parent = parent.parentElement
    ) {
      if (marked(parent)) return true;
    }
    return false;
  }
  function visible(element: Element) {
    return (
      element.checkVisibility({
        visibilityProperty: true,
        opacityProperty: true,
      }) && !element.closest('[hidden]')
    );
  }
  const mask = '[REDACTED]';
  function text(element: Element): string {
    if (protectedNode(element)) return mask;
    const walker = document.createTreeWalker(
      element,
      NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
      node => {
        if (node instanceof Element) {
          if (
            node.matches('script,style,noscript,template,[hidden]') ||
            getComputedStyle(node).display === 'none'
          )
            return NodeFilter.FILTER_REJECT;
          if (!marked(node)) return NodeFilter.FILTER_SKIP;
        }
        return NodeFilter.FILTER_ACCEPT;
      },
    );
    let result = '';
    while (walker.nextNode()) {
      if (walker.currentNode instanceof Element) return mask;
      result += walker.currentNode.nodeValue;
    }
    return result.trim();
  }
  if (query.mode === 'fields') {
    const rows = [];
    for (const node of Array.from(document.querySelectorAll(query.selector))) {
      if (rows.length >= query.maxNodes) break;
      const values: Record<string, unknown> = Object.create(null);
      const redacted: string[] = [];
      for (const field of query.fields) {
        const matches = field.selector
          ? node.querySelectorAll(field.selector)
          : [node];
        if (matches.length > 1) return {ambiguous: field.key};
        const target = matches[0];
        let value: unknown = null;
        if (field.type === 'exists') value = Boolean(target);
        else if (target) {
          if (protectedNode(target) || marker.test(field.attribute ?? ''))
            value = mask;
          else if (field.type === 'text') value = text(target);
          else if (field.type === 'attribute' && field.attribute) {
            // Restrict attributes to presentation and control state. URLs and arbitrary data attributes may contain credentials.
            value =
              /^(id|class|title|role|name|type|disabled|checked|aria-label|aria-expanded|aria-selected)$/i.test(
                field.attribute,
              )
                ? (() => {
                    const attributeValue = target.getAttribute(field.attribute);
                    return attributeValue && marker.test(attributeValue)
                      ? mask
                      : attributeValue;
                  })()
                : mask;
          } else if (
            field.type === 'checked' &&
            target instanceof HTMLInputElement
          )
            value = target.checked;
          else if (
            field.type === 'value' &&
            (target instanceof HTMLInputElement ||
              target instanceof HTMLTextAreaElement ||
              target instanceof HTMLSelectElement)
          )
            value = target.value;
        }
        if (value === mask) redacted.push(field.key);
        values[field.key] = value;
      }
      rows.push({values, redacted});
    }
    return {rows};
  }
  const table = 'table,[role="table"],[role="grid"],[role="treegrid"]';
  const list = 'ul,ol,[role="list"]';
  const kind =
    query.mode === 'table'
      ? table
      : query.mode === 'list'
        ? list
        : table + ',' + list;
  const roots = Array.from(
    document.querySelectorAll(query.selector ?? kind),
  ).filter(root => root.matches(kind) && visible(root));
  if (query.mode === 'discover')
    return {
      targets: roots.slice(0, query.maxRows).map(root => ({
        tag: root.localName,
        role: root.getAttribute('role'),
        text: text(root).slice(0, 120),
      })),
      truncated: roots.length > query.maxRows,
    };
  const root = roots[0];
  const isTable = query.mode === 'table';
  const rowSelector = isTable ? 'tr,[role=row]' : 'li,[role=listitem]';
  const items = root
    ? Array.from(root.querySelectorAll(rowSelector)).filter(
        row => row.closest(kind) === root && visible(row),
      )
    : [];
  const cells = (row: Element) =>
    Array.from(
      row.querySelectorAll(
        'th,td,[role=columnheader],[role=gridcell],[role=rowheader],[role=cell]',
      ),
    ).filter(cell => cell.closest(rowSelector) === row && visible(cell));
  const columns: string[] = [];
  const first = items[0];
  if (
    isTable &&
    first &&
    first.querySelector('th,[role=columnheader]') &&
    !first.querySelector('td,[role=gridcell],[role=cell]')
  ) {
    columns.push(...cells(first).map(text));
    items.shift();
  }
  const rows = items
    .slice(0, query.maxRows)
    .map(row => (isTable ? cells(row).map(text) : [text(row)]));
  const truncated = items.length > rows.length;
  return {
    columns,
    rows,
    coverage: {
      rowsReturned: rows.length,
      declaredRows: items.length,
      truncated,
      ...(truncated ? {stopReason: 'maxRows'} : {}),
    },
  };
}
