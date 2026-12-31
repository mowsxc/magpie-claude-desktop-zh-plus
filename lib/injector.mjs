import { connectCdp } from './cdp.mjs';

const I18N_PATH = /^\/i18n\/(dynamic\/)?([A-Za-z0-9-]+)\.json$/;
const SKIP_RELOAD = /^(devtools:|chrome:|about:|edge:)/;

export function createInjector({ getResponses, locale, log = () => {}, reloadExisting = true }) {
  let cdp = null;
  let lastError = null;
  const handled = new Map();
  const stats = { targets: 0, fulfilled: 0, passed: 0, failed: 0, reloaded: 0 };

  function fail(where, error) {
    stats.failed += 1;
    lastError = `${where}: ${error?.message ?? error}`;
    log('injector-error', lastError);
  }

  async function setup(sessionId, info, waiting, existing) {
    const targetId = info?.targetId ?? sessionId;
    try {
      const previous = handled.get(targetId);
      if (previous?.done) return;
      if (previous?.sessionId && previous.sessionId !== sessionId) {
        handled.set(targetId, { ...previous, waiting: previous.waiting || waiting });
        if (waiting) await cdp.send('Runtime.runIfWaitingForDebugger', {}, sessionId).catch(() => {});
        return;
      }
      await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, sessionId).catch(() => {});
      await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*/i18n/*', requestStage: 'Request' }] }, sessionId);
      handled.set(targetId, { sessionId, done: false, waiting: !!waiting });
      stats.targets += 1;
      if (waiting) {
        await cdp.send('Runtime.runIfWaitingForDebugger', {}, sessionId).catch(() => {});
        handled.set(targetId, { sessionId, done: true, waiting: false });
      } else if (existing && reloadExisting && info?.type === 'page' && info.url && !SKIP_RELOAD.test(info.url)) {
        await cdp.send('Page.reload', { ignoreCache: true }, sessionId);
        stats.reloaded += 1;
        handled.set(targetId, { sessionId, done: true, waiting: false });
      } else {
        handled.set(targetId, { sessionId, done: true, waiting: false });
      }
    } catch (error) {
      fail('setup', error);
      handled.delete(targetId);
      if (waiting) await cdp.send('Runtime.runIfWaitingForDebugger', {}, sessionId).catch(() => {});
    }
  }

  async function paused(sessionId, params) {
    const { requestId, request } = params;
    try {
      const url = new URL(request.url);
      const match = request.method === 'GET' ? I18N_PATH.exec(url.pathname) : null;
      if (match && match[2] === locale && params.responseStatusCode === undefined) {
        const responses = getResponses();
        const body = match[1] ? responses.dynamic : responses.base;
        await cdp.send('Fetch.fulfillRequest', {
          requestId,
          responseCode: 200,
          responseHeaders: [
            { name: 'Content-Type', value: 'application/json; charset=utf-8' },
            { name: 'Cache-Control', value: 'no-store' }
          ],
          body: body.toString('base64')
        }, sessionId);
        stats.fulfilled += 1;
        return;
      }
    } catch (error) {
      fail('fulfill', error);
    }
    stats.passed += 1;
    await cdp.send('Fetch.continueRequest', { requestId }, sessionId).catch(() => {});
  }

  function onEvent(message) {
    if (message.method === 'Target.attachedToTarget') {
      const { sessionId, targetInfo, waitingForDebugger } = message.params;
      return setup(sessionId, targetInfo, waitingForDebugger, !waitingForDebugger);
    }
    if (message.method === 'Fetch.requestPaused') return paused(message.sessionId, message.params);
    return undefined;
  }

  return {
    async attach(endpoint, options) {
      if (cdp) throw new Error('已经连接，先 detach');
      const connection = await connectCdp(endpoint, options);
      if (options?.signal?.aborted) {
        connection.close();
        throw new Error('CDP 连接已取消');
      }
      cdp = connection;
      connection.on(onEvent);
      connection.closed.then(() => {
        log('injector-disconnected');
        if (cdp === connection) cdp = null;
        handled.clear();
      });
      await connection.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
      await new Promise((resolve) => setTimeout(resolve, 300));
      const { targetInfos = [] } = await connection.send('Target.getTargets');
      for (const target of targetInfos) {
        if (target.type !== 'page' || handled.has(target.targetId)) continue;
        try {
          const { sessionId } = await connection.send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
          await setup(sessionId, target, false, true);
        } catch (error) {
          fail('attach-existing', error);
        }
      }
      log('injector-attached', locale, `targets=${stats.targets}`);
    },
    detach() { if (cdp) cdp.close(); },
    status: () => ({ attached: !!cdp, locale, lastError, tracked: handled.size, ...stats })
  };
}
