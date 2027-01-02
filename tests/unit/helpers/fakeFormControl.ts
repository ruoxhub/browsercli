/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * 表单控件假件：in-page 探针直接在假元素上执行（不嗅探函数源码），
 * 动作（fill/selectOption/setChecked）改写假元素状态，回读因此是真实结果。
 */

export interface FakeFormElementInit {
  tag: string;
  type?: string;
  value?: string;
  checked?: boolean;
  text?: string;
  maxLength?: number;
  name?: string;
  id?: string;
  autocomplete?: string;
  attrs?: Record<string, string>;
  /** select 的选中项 label。 */
  optionLabel?: string;
}

export interface FakeFormElement {
  tagName: string;
  type: string;
  value: string;
  checked: boolean;
  textContent: string;
  maxLength: number;
  name: string;
  id: string;
  autocomplete: string;
  attrs: Record<string, string>;
  selectedOptions?: Array<{label: string; textContent: string}>;
  getAttribute(name: string): string | null;
}

export function fakeFormElement(init: FakeFormElementInit): FakeFormElement {
  const tagName = init.tag.toUpperCase();
  const attrs = {...init.attrs};
  return {
    tagName,
    type: init.type ?? (tagName === 'INPUT' ? 'text' : ''),
    value: init.value ?? '',
    checked: init.checked ?? false,
    textContent: init.text ?? '',
    maxLength: init.maxLength ?? -1,
    name: init.name ?? '',
    id: init.id ?? '',
    autocomplete: init.autocomplete ?? '',
    attrs,
    ...(tagName === 'SELECT'
      ? {
          selectedOptions: [
            {
              label: init.optionLabel ?? '',
              textContent: init.optionLabel ?? '',
            },
          ],
        }
      : {}),
    getAttribute(name: string) {
      return Object.hasOwn(attrs, name) ? attrs[name]! : null;
    },
  };
}

export interface FakeLocatorCall {
  method: string;
  args: unknown[];
}

export interface FakeFormLocatorOptions {
  /** 依次返回的 count() 结果（末值重复）。 */
  counts?: number[];
  /** 页面对填充值的改写（如掩码、maxlength 截断）。 */
  rewrite?: (value: string) => string;
  /** 页面拒绝切换时保持原状态。 */
  rejectToggle?: boolean;
}

/** 以假元素为目标的 Playwright Locator 形状替身，记录所有调用。 */
export function fakeFormLocator(
  el: FakeFormElement,
  options: FakeFormLocatorOptions = {},
) {
  const calls: FakeLocatorCall[] = [];
  const counts = options.counts ?? [1];
  let countCall = 0;
  const evaluate = async (
    fn: (node: Element, arg?: unknown) => unknown,
    ...rest: unknown[]
  ) => {
    calls.push({method: 'evaluate', args: rest});
    return fn(el as unknown as Element);
  };
  const locator = {
    calls,
    count: async () => {
      calls.push({method: 'count', args: []});
      return counts[Math.min(countCall++, counts.length - 1)]!;
    },
    first: () => ({evaluate}),
    evaluate,
    fill: async (value: string, opts?: unknown) => {
      calls.push({method: 'fill', args: [value, opts]});
      const next = options.rewrite ? options.rewrite(value) : value;
      if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
        el.value = next;
      } else {
        el.textContent = next;
      }
    },
    selectOption: async (value: string, opts?: unknown) => {
      calls.push({method: 'selectOption', args: [value, opts]});
      el.value = options.rewrite ? options.rewrite(value) : value;
    },
    setChecked: async (checked: boolean, opts?: unknown) => {
      calls.push({method: 'setChecked', args: [checked, opts]});
      if (options.rejectToggle) return;
      if (el.tagName === 'INPUT') {
        el.checked = checked;
      } else {
        el.attrs['aria-checked'] = String(checked);
      }
    },
  };
  return locator;
}
