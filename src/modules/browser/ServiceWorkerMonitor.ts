/**
 * @license
 * Copyright 2026 Browser-CLI
 * SPDX-License-Identifier: Apache-2.0
 */
import {randomUUID} from 'node:crypto';

import type {BrowserContext, CDPSession, Page} from 'patchright';

import type {
  ServiceWorkerHistory,
  WorkerOrigin,
} from './ServiceWorkerHistory.js';
import {TargetSessionRouter} from './TargetSessionRouter.js';

interface WorkerInfo {
  serviceWorkerId: string;
  browserContextId: string;
  registrationId?: string;
  scopeURL?: string;
  scriptURL: string;
  unregistered?: boolean;
}
interface Run extends WorkerOrigin {
  suspended?: boolean;
  sessionId?: string;
  error?: string;
}
interface Binding {
  registrationId: string;
  versionId: string;
}

/** One registration observer per BrowserContext. Target subscriptions survive its page. */
export class ServiceWorkerMonitor {
  private root?: CDPSession;
  private router?: TargetSessionRouter;
  private pageSession?: CDPSession;
  private observer?: Page;
  private contextId?: string;
  private disposed = false;
  private readonly workers = new Map<string, WorkerInfo>();
  private readonly runs = new Map<string, Run>();
  private readonly knownTargets = new Set<string>();
  private readonly bindings = new Map<string, Binding>();
  private readonly scopes = new Map<string, string>();
  private readonly attaching = new Set<Promise<void>>();
  private ready = Promise.resolve();

  constructor(
    private readonly context: BrowserContext,
    private readonly history: ServiceWorkerHistory,
    private readonly onDispose?: () => void,
  ) {
    context.on('page', this.watch);
    context.once('close', this.dispose);
    const page = context.pages()[0];
    if (page) this.watch(page);
    else this.ready = this.discover().catch(() => undefined);
  }
  private readonly watch = (page?: Page) => {
    if (!page || this.disposed || this.observer) return;
    this.observer = page;
    page.once('close', this.replaceObserver);
    this.ready = this.observe(page).catch(() => undefined);
  };
  private readonly replaceObserver = () => {
    this.observer = undefined;
    this.pageSession = undefined;
    this.watch(this.context.pages().find(p => !p.isClosed()));
  };
  private async observe(page: Page) {
    const session = await this.context.newCDPSession(page);
    if (this.observer !== page) return session.detach();
    this.pageSession = session;
    const {targetInfo} = await session.send('Target.getTargetInfo');
    if (this.observer !== page || !targetInfo.browserContextId) return;
    this.contextId = targetInfo.browserContextId;
    session.on('ServiceWorker.workerRegistrationUpdated', ({registrations}) => {
      if (this.pageSession !== session) return;
      for (const {registrationId, scopeURL, isDeleted} of registrations) {
        if (isDeleted) this.scopes.delete(registrationId);
        else this.scopes.set(registrationId, scopeURL);
        for (const worker of this.workers.values()) {
          if (worker.registrationId !== registrationId || worker.unregistered)
            continue;
          worker.scopeURL = scopeURL;
          if (isDeleted) worker.unregistered = true;
        }
      }
    });
    session.on('ServiceWorker.workerVersionUpdated', ({versions}) => {
      if (this.pageSession !== session) return;
      for (const {
        targetId,
        registrationId,
        versionId,
        runningStatus,
        scriptURL,
      } of versions) {
        if (runningStatus === 'stopped') {
          // Chrome can keep the Target across stops and omit targetId on the stopped event.
          for (const run of this.runs.values())
            if (run.versionId === versionId) this.stop(run.targetId, true);
          continue;
        }
        if (!targetId || runningStatus === 'stopping') continue;
        this.bindings.set(targetId, {registrationId, versionId});
        const run = this.runs.get(targetId);
        if (run) this.bind(run);
        else if (this.knownTargets.has(targetId))
          this.start(targetId, scriptURL);
      }
    });
    await session.send('ServiceWorker.enable').catch(() => undefined);
    if (this.root || this.observer !== page) return;
    await this.discover();
  }
  private async discover() {
    const root = await this.context.browser().newBrowserCDPSession();
    if (!this.contextId) {
      // With no pages, only attach when the default context is unambiguous.
      const contexts = await root
        .send('Target.getBrowserContexts')
        .catch(() => undefined);
      if (!this.contextId && contexts?.browserContextIds.length === 0)
        this.contextId = contexts.defaultBrowserContextId;
      if (!this.contextId) return root.detach();
    }
    if (this.disposed || this.root) return root.detach();
    this.root = root;
    this.router = new TargetSessionRouter(root);
    root.on('Target.targetCreated', ({targetInfo: target}) => {
      if (
        this.disposed ||
        target.type !== 'service_worker' ||
        target.browserContextId !== this.contextId ||
        this.runs.has(target.targetId)
      )
        return;
      this.knownTargets.add(target.targetId);
      this.start(target.targetId, target.url);
    });
    root.on('Target.targetDestroyed', ({targetId}) => {
      this.knownTargets.delete(targetId);
      this.stop(targetId);
    });
    root.on('Target.detachedFromTarget', ({sessionId}) => {
      for (const run of this.runs.values())
        if (run.sessionId === sessionId) this.stop(run.targetId);
    });
    await root.send('Target.setDiscoverTargets', {
      discover: true,
      filter: [{type: 'service_worker'}],
    });
  }
  private start(targetId: string, scriptURL: string) {
    const serviceWorkerId = 'sw-' + randomUUID();
    this.workers.set(serviceWorkerId, {
      serviceWorkerId,
      browserContextId: this.contextId,
      scriptURL,
    });
    const run = {targetId, serviceWorkerId, runId: this.history.nextRunId()};
    this.runs.set(targetId, run);
    this.bind(run);
    const task = this.attach(run).finally(() => this.attaching.delete(task));
    this.attaching.add(task);
  }
  private bind(run: Run) {
    const binding = this.bindings.get(run.targetId);
    if (!binding) return;
    const {registrationId, versionId} = binding;
    if (run.versionId === versionId) return;
    const current = this.workers.get(run.serviceWorkerId);
    const scopeURL = this.scopes.get(registrationId);
    const previous = [...this.workers.values()].find(
      w =>
        w.registrationId === registrationId &&
        !w.unregistered &&
        (!scopeURL || !w.scopeURL || w.scopeURL === scopeURL),
    );
    if (previous && previous !== current) {
      this.workers.delete(run.serviceWorkerId);
      this.history.reassign(run.serviceWorkerId, previous.serviceWorkerId);
      run.serviceWorkerId = previous.serviceWorkerId;
      previous.scriptURL = current.scriptURL;
    } else Object.assign(current, {registrationId, scopeURL});
    run.versionId = versionId;
  }
  private async attach(run: Run) {
    const {targetId} = run;
    const root = this.root;
    const router = this.router;
    try {
      const {sessionId} = await root.send('Target.attachToTarget', {
        targetId,
        flatten: false,
      });
      if (this.runs.get(targetId) !== run) {
        await root.send('Target.detachFromTarget', {sessionId});
        return;
      }
      run.sessionId = sessionId;
      router.registerSession(sessionId, targetId);
      // With no page left to report version changes, Chrome can reuse both
      // Target and debugger session across execution contexts.
      router.on(sessionId, 'Runtime.executionContextsCleared', () => {
        if (!this.pageSession) run.suspended = true;
      });
      router.on(sessionId, 'Runtime.executionContextCreated', () => {
        if (run.suspended) {
          run.suspended = false;
          run.runId = this.history.nextRunId();
        }
      });
      const release = (objectId?: string) => {
        if (objectId)
          void router
            .send(sessionId, 'Runtime.releaseObject', {objectId})
            .catch(() => undefined);
      };
      const origin = () => ({
        serviceWorkerId: run.serviceWorkerId,
        versionId: run.versionId,
        runId: run.runId,
        targetId,
      });
      router.on(sessionId, 'Runtime.consoleAPICalled', event => {
        const args = event.args as Array<{
          objectId?: string;
          value?: unknown;
          description?: string;
          type: string;
        }>;
        this.history.console(origin(), {
          type: event.type === 'warning' ? 'warn' : String(event.type),
          message: args
            .map(a => String(a.value ?? a.description ?? a.type))
            .join(' '),
          stack: event.stackTrace,
          timestamp: Number(event.timestamp),
        });
        for (const arg of args) release(arg.objectId);
      });
      router.on(sessionId, 'Runtime.exceptionThrown', event => {
        const details = event.exceptionDetails as {
          text: string;
          exception?: {description?: string; objectId?: string};
          stackTrace?: unknown;
        };
        this.history.console(origin(), {
          type: 'error',
          exception: true,
          message: details.exception?.description ?? details.text,
          stack: details.stackTrace,
          timestamp: Number(event.timestamp),
        });
        release(details.exception?.objectId);
      });
      router.on(sessionId, 'Network.requestWillBeSent', event => {
        const request = event.request as {
          url: string;
          method: string;
          headers: Record<string, string>;
        };
        const initiator = event.initiator as {stack?: unknown};
        const requestId = String(event.requestId);
        // Redirects reuse the request ID and carry the previous response here.
        const redirect = event.redirectResponse as {status: number} | undefined;
        if (redirect)
          this.history.requestFinished(run.runId, requestId, {
            statusCode: redirect.status,
          });
        this.history.requestStarted(origin(), requestId, {
          url: request.url,
          method: request.method,
          requestHeaders: request.headers,
          resourceType: String(event.type ?? 'other').toLowerCase(),
          timestamp: Number(event.wallTime) * 1000,
          stack: initiator?.stack,
        });
      });
      router.on(sessionId, 'Network.responseReceived', event => {
        this.history.responseReceived(
          run.runId,
          String(event.requestId),
          (event.response as {status: number}).status,
        );
      });
      router.on(sessionId, 'Network.loadingFinished', event => {
        this.history.requestFinished(run.runId, String(event.requestId));
      });
      router.on(sessionId, 'Network.loadingFailed', event => {
        this.history.requestFinished(run.runId, String(event.requestId), {
          failure: String(event.errorText),
        });
      });
      await Promise.all([
        router.send(sessionId, 'Network.enable'),
        router.send(sessionId, 'Runtime.enable'),
      ]);
    } catch (error) {
      run.error = error instanceof Error ? error.message : String(error);
      if (run.sessionId && this.runs.get(targetId) === run)
        this.detach(run.sessionId);
    }
  }
  private detach(sessionId: string) {
    this.router.unregisterSession(sessionId);
    void this.root
      .send('Target.detachFromTarget', {sessionId})
      .catch(() => undefined);
  }
  private stop(targetId: string, detach = false) {
    this.bindings.delete(targetId);
    const run = this.runs.get(targetId);
    if (!run) return;
    this.runs.delete(targetId);
    if (run.sessionId) {
      if (detach) this.detach(run.sessionId);
      else this.router?.unregisterSession(run.sessionId);
    }
    // ponytail: cap inactive identities as well as their records; revisit with lifecycle measurements.
    if (this.workers.size > 256) {
      const active = new Set(
        [...this.runs.values()].map(r => r.serviceWorkerId),
      );
      for (const id of this.workers.keys()) {
        if (!active.has(id)) {
          this.workers.delete(id);
          this.history.remove(id);
          break;
        }
      }
    }
  }
  async list() {
    await this.ready;
    await Promise.all(this.attaching);
    const instances = [...this.runs.values()].filter(run => !run.suspended);
    return [...this.workers.values()].map(worker => ({
      ...worker,
      instances: instances
        .filter(r => r.serviceWorkerId === worker.serviceWorkerId)
        .map(({runId, targetId, versionId, error}) => ({
          runId,
          targetId,
          versionId,
          error,
        })),
    }));
  }
  readonly dispose = () => {
    if (this.disposed) return;
    this.disposed = true;
    this.context.off('page', this.watch);
    this.context.off('close', this.dispose);
    this.observer?.off('close', this.replaceObserver);
    this.observer = undefined;
    this.router?.dispose();
    this.runs.clear();
    for (const id of this.workers.keys()) this.history.remove(id);
    this.workers.clear();
    this.scopes.clear();
    this.bindings.clear();
    this.knownTargets.clear();
    void this.pageSession?.detach().catch(() => undefined);
    this.pageSession = undefined;
    void this.root?.detach().catch(() => undefined);
    this.onDispose?.();
  };
}
