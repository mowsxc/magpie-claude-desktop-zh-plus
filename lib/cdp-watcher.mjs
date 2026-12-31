import { createInjector } from './injector.mjs';

const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

function localWebSocketUrl(value) {
  const url = new URL(String(value));
  if (!['ws:', 'wss:'].includes(url.protocol) || !LOOPBACK.has(url.hostname.toLowerCase())) {
    throw new Error('Claude 返回了非本机 CDP WebSocket 地址');
  }
  return url.toString();
}

export function createCdpWatcher({
  getConfig,
  getResponses,
  log = () => {},
  fetchImpl = globalThis.fetch,
  makeInjector = createInjector,
  intervalMs = 1500,
  requestTimeoutMs = 1200
}) {
  let running = false;
  let timer = null;
  let pollPromise = null;
  let pollGeneration = -1;
  let generation = 0;
  let injector = null;
  let attachedPort = null;
  let attachedLocale = null;
  let lastError = null;
  let last = null;
  let lastLoggedError = null;

  function detachCurrent() {
    const current = injector;
    injector = null;
    attachedPort = null;
    attachedLocale = null;
    try { current?.detach(); } catch { /* socket 已关闭 */ }
  }

  async function runPoll() {
    if (!running) return status();
    const gen = generation;
    let connecting = null;
    try {
      const config = getConfig();
      if (!config.ui.enabled || !config.ui.autoApply) {
        stop();
        return status();
      }
      const port = Number(config.ui.debugPort);
      const locale = config.ui.locale;
      if (injector?.status().attached && attachedPort === port && attachedLocale === locale) {
        lastError = null;
        return status();
      }
      if (injector) detachCurrent();

      const endpoint = `http://127.0.0.1:${port}/json/version`;
      const response = await fetchImpl(endpoint, { signal: AbortSignal.timeout(requestTimeoutMs) });
      if (!response?.ok) throw new Error(`CDP HTTP ${response?.status ?? 'error'}`);
      const version = await response.json();
      const websocket = localWebSocketUrl(version?.webSocketDebuggerUrl);
      if (!running || gen !== generation) return status();

      const next = makeInjector({ locale, getResponses, log });
      connecting = next;
      await next.attach(websocket);
      if (!running || gen !== generation) {
        next.detach();
        return status();
      }
      injector = next;
      connecting = null;
      attachedPort = port;
      attachedLocale = locale;
      lastError = null;
      lastLoggedError = null;
      last = { at: Date.now(), label: 'node-cdp-watch', state: 'Connected', attempts: 1, error: null };
      log('cdp-watch-attached', `port=${port}`, `locale=${locale}`);
    } catch (error) {
      try { connecting?.detach(); } catch { /* attach failed before socket setup */ }
      if (!running || gen !== generation) return status();
      if (injector && !injector.status().attached) detachCurrent();
      lastError = error?.message ?? String(error);
      if (lastLoggedError !== lastError) {
        log('cdp-watch-wait', lastError);
        lastLoggedError = lastError;
      }
      if (last?.state === 'Connected') last = { at: Date.now(), label: 'node-cdp-watch', state: 'WaitingForCdp', attempts: 0, error: lastError };
    }
    return status();
  }

  function poll() {
    if (!running) return Promise.resolve(status());
    if (pollPromise && pollGeneration === generation) return pollPromise;
    const currentGeneration = generation;
    const current = runPoll().finally(() => {
      if (pollPromise === current) { pollPromise = null; pollGeneration = -1; }
    });
    pollPromise = current;
    pollGeneration = currentGeneration;
    return current;
  }

  function schedule() {
    if (timer) clearInterval(timer);
    timer = setInterval(() => { void poll(); }, intervalMs);
    timer.unref?.();
  }

  function start() {
    if (running) return;
    running = true;
    generation += 1;
    lastError = null;
    schedule();
    void poll();
    log('cdp-watch-start', `interval=${intervalMs}ms`);
  }

  function stop() {
    if (!running && !injector) return;
    running = false;
    generation += 1;
    if (timer) clearInterval(timer);
    timer = null;
    detachCurrent();
    log('cdp-watch-stop', '');
  }

  function status() {
    const injectorStatus = injector?.status() ?? null;
    const attached = !!injectorStatus?.attached;
    const applied = attached && (injectorStatus.fulfilled ?? 0) > 0;
    const currentLast = attached && last
      ? { ...last, state: applied ? 'Applied' : 'Connected', error: null }
      : last;
    return {
      running,
      owner: running,
      standby: false,
      attached,
      endpoint: attachedPort ? `127.0.0.1:${attachedPort}` : null,
      lastError,
      last: attached ? currentLast : (last?.state === 'Applied' || last?.state === 'Connected' ? null : last),
      injector: injectorStatus,
      runtime: { dirs: 0, oldestMs: 0 }
    };
  }

  return {
    start,
    stop,
    checkNow: poll,
    status,
    detach() {
      detachCurrent();
      if (last?.state === 'Applied') last = { at: Date.now(), label: 'node-cdp-watch', state: 'Detached', attempts: 0, error: null };
    }
  };
}
