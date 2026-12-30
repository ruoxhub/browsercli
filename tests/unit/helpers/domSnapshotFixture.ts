/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

import type {RawSnapshot} from '../../../src/modules/dom/SnapshotReader.js';

export interface DomSnapshotSpec {
  backendNodeId: number;
  nodeType?: number;
  tagName?: string;
  parentIndex?: number;
  attributes?: Record<string, string>;
  text?: string;
  bounds?: [number, number, number, number];
  styles?: Record<string, string>;
  paintOrder?: number;
}

/** 拼装 CDP `DOMSnapshot.captureSnapshot` 的列式返回，测试无需浏览器。 */
export function buildDomSnapshot(specs: DomSnapshotSpec[]): RawSnapshot {
  const strings: string[] = [];
  const intern = (value: string): number => {
    const existing = strings.indexOf(value);
    if (existing >= 0) return existing;
    strings.push(value);
    return strings.length - 1;
  };
  const nodeType: number[] = [];
  const nodeName: number[] = [];
  const nodeValue: number[] = [];
  const backendNodeId: number[] = [];
  const parentIndex: number[] = [];
  const attributes: number[][] = [];
  const textValueIndex: number[] = [];
  const textValueValues: number[] = [];
  const layoutNodeIndex: number[] = [];
  const bounds: number[][] = [];
  const styles: number[][] = [];
  const paintOrders: number[] = [];
  for (const [index, spec] of specs.entries()) {
    nodeType.push(spec.nodeType ?? (spec.tagName ? 1 : 3));
    nodeName.push(intern((spec.tagName ?? '#text').toUpperCase()));
    nodeValue.push(intern(spec.text ?? ''));
    backendNodeId.push(spec.backendNodeId);
    parentIndex.push(spec.parentIndex ?? -1);
    const flat: number[] = [];
    for (const [k, v] of Object.entries(spec.attributes ?? {})) {
      flat.push(intern(k), intern(v));
    }
    attributes.push(flat);
    if (spec.text !== undefined && spec.tagName) {
      textValueIndex.push(index);
      textValueValues.push(intern(spec.text));
    }
    if (spec.bounds) {
      layoutNodeIndex.push(index);
      bounds.push([...spec.bounds]);
      styles.push(
        [
          'display',
          'visibility',
          'opacity',
          'cursor',
          'position',
          'pointer-events',
        ].map(k =>
          intern(
            spec.styles?.[k] ??
              (k === 'display'
                ? 'block'
                : k === 'visibility'
                  ? 'visible'
                  : k === 'opacity'
                    ? '1'
                    : k === 'pointer-events'
                      ? 'auto'
                      : 'static'),
          ),
        ),
      );
      paintOrders.push(spec.paintOrder ?? index);
    }
  }
  return {
    strings,
    documents: [
      {
        nodes: {
          nodeType,
          nodeName,
          nodeValue,
          backendNodeId,
          parentIndex,
          attributes,
          textValue: {index: textValueIndex, value: textValueValues},
        },
        layout: {nodeIndex: layoutNodeIndex, bounds, styles, paintOrders},
      },
    ],
  };
}

/** 一排重名图标按钮的 DOM 快照（两个 button：testid+svg use / icon class）。 */
export function duplicatedIconButtonDomSpecs(): DomSnapshotSpec[] {
  return [
    {backendNodeId: 10, tagName: 'body'},
    {backendNodeId: 60, parentIndex: 0, tagName: 'li'},
    {backendNodeId: 600, parentIndex: 1, text: 'Order #123'},
    {
      backendNodeId: 40,
      parentIndex: 1,
      tagName: 'button',
      attributes: {'data-testid': 'del-123'},
    },
    {backendNodeId: 400, parentIndex: 3, tagName: 'svg'},
    {
      backendNodeId: 401,
      parentIndex: 4,
      tagName: 'use',
      attributes: {href: '#icon-trash'},
    },
    {backendNodeId: 61, parentIndex: 0, tagName: 'li'},
    {backendNodeId: 610, parentIndex: 6, text: 'Order #456'},
    {backendNodeId: 41, parentIndex: 6, tagName: 'button'},
    {
      backendNodeId: 410,
      parentIndex: 8,
      tagName: 'i',
      attributes: {class: 'fa fa-trash'},
    },
  ];
}
