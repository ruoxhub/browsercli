/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */
import type {CDPSession, Frame, Page} from '../../third_party/index.js';

interface RuntimeEvaluateResult<T> {
  exceptionDetails?: {text?: string; exception?: {description?: string}};
  result: {value?: T};
}

export async function evaluateInPageRuntime<T>(
  frame: Frame,
  expression: string,
  timeoutMs = 10_000,
): Promise<T> {
  const frameWithPage = frame as Frame & {page?: () => Page};
  if (typeof frameWithPage.page !== 'function')
    return (await frame.evaluate(expression)) as T;
  const page = frameWithPage.page();
  const client: CDPSession = await page.context().newCDPSession(page);
  const contexts: Array<{
    id: number;
    auxData?: {isDefault?: boolean; type?: string};
  }> = [];
  const onCreated = (e: {
    context: {id: number; auxData?: {isDefault?: boolean; type?: string}};
  }) => contexts.push(e.context);
  client.on('Runtime.executionContextCreated', onCreated);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await client.send('Runtime.enable');
    const def = contexts.find(
      c => c.auxData?.isDefault === true && c.auxData.type !== 'isolated',
    );
    const evalPromise = client.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
      ...(def ? {contextId: def.id} : {}),
    }) as Promise<RuntimeEvaluateResult<T>>;
    const res = await Promise.race([
      evalPromise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(
                `Runtime.evaluate 超时 (${timeoutMs}ms)，可能调试器已暂停`,
              ),
            ),
          timeoutMs,
        );
      }),
    ]);
    if (res.exceptionDetails)
      throw new Error(
        res.exceptionDetails.exception?.description ||
          res.exceptionDetails.text ||
          'Runtime.evaluate failed',
      );
    return res.result.value as T;
  } finally {
    if (timer) clearTimeout(timer);
    client.off('Runtime.executionContextCreated', onCreated);
    await client.send('Runtime.disable').catch(() => undefined);
    await client.detach().catch(() => undefined);
  }
}
