import { connectCdp } from './cdp.mjs';

const I18N_PATH = /^\/i18n\/(dynamic\/)?([A-Za-z0-9-]+)\.json$/;
const SKIP_RELOAD = /^(devtools:|chrome:|about:|edge:)/;

// 通过 CDP 在请求发出的瞬间拦截 /i18n/<locale>.json 和 /i18n/dynamic/<locale>.json，直接回我们的译文。
// 设计上的取舍：
// - 新窗口一出现就暂停（waitForDebuggerOnStart），先装好拦截再放行，避免时机竞争；
// - 已存在的窗口补装拦截后重载一次；
// - 任何一步出错都改为原样放行请求，宁可保持英文，也不能把请求挂住让界面卡死。
export function createInjector({ getResponses, locale, log = () => {}, reloadExisting = true }) {
  let cdp = null;
  let lastError = null;
  // targetId -> { sessionId, reloaded }。自动挂接和主动补装可能都碰到同一个窗口，
  // 必须用一张表统一记录，并且只在 successful 的 Fetch.enable 之后才标记为已处理。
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
        // 自动挂接已经先装上了；保留那个会话，避免一个窗口装两套 Fetch 拦截。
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
        // 已存在的窗口在补装拦截之前就已经发过 i18n 请求了，必须重载一次才能读到译文。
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
      // 没有被暂停等待调试器，说明这个窗口在我们挂上之前就已经存在、也已经发过 i18n 请求：
      // 和主动补装一样要重载一次，否则它会一直停在英文（负载高、窗口先于拦截建好时会发生）。
      return setup(sessionId, targetInfo, waitingForDebugger, !waitingForDebugger);
    }
    if (message.method === 'Fetch.requestPaused') return paused(message.sessionId, message.params);
    return undefined;
  }

  return {
    async attach(endpoint) {
      if (cdp) throw new Error('已经连接，先 detach');
      cdp = await connectCdp(endpoint);
      cdp.on(onEvent);
      cdp.closed.then(() => { log('injector-disconnected'); cdp = null; handled.clear(); });
      await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
      await new Promise((resolve) => setTimeout(resolve, 300)); // 让自动挂接事件先到达
      const { targetInfos = [] } = await cdp.send('Target.getTargets');
      for (const target of targetInfos) {
        if (target.type !== 'page' || handled.has(target.targetId)) continue;
        try {
          const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: true });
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
