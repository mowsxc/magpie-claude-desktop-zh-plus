export async function connectCdp(url, { timeoutMs = 8000, signal } = {}) {
  const ws = new WebSocket(url);
  await new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => finish(new Error('CDP 连接超时'), true), timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    const finish = (error, close = false) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (close) try { ws.close(); } catch { /* 已关闭 */ }
      if (error) reject(error); else resolve();
    };
    const onAbort = () => finish(new Error('CDP 连接已取消'), true);
    ws.addEventListener('open', () => finish(), { once: true });
    ws.addEventListener('error', () => finish(new Error('CDP 连接失败')), { once: true });
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
  });

  let nextId = 0;
  let closed = false;
  const pending = new Map();
  const listeners = new Set();
  let markClosed;
  const closedPromise = new Promise((resolve) => { markClosed = resolve; });

  function finish() {
    if (closed) return;
    closed = true;
    for (const call of pending.values()) { clearTimeout(call.timer); call.reject(new Error('CDP 连接已关闭')); }
    pending.clear();
    markClosed();
  }

  ws.addEventListener('message', (event) => {
    let message;
    try { message = JSON.parse(String(event.data)); } catch { return; }
    if (typeof message.id === 'number') {
      const call = pending.get(message.id);
      if (!call) return;
      pending.delete(message.id);
      clearTimeout(call.timer);
      if (message.error) call.reject(new Error(`${call.method}: ${message.error.message}`));
      else call.resolve(message.result ?? {});
      return;
    }
    for (const listener of listeners) {
      try {
        const result = listener(message);
        if (result && typeof result.catch === 'function') result.catch(() => {});
      } catch { /* 监听器自己负责记录 */ }
    }
  });
  ws.addEventListener('close', finish);

  return {
    send(method, params = {}, sessionId, ms = 10000) {
      if (closed) return Promise.reject(new Error('CDP 连接已关闭'));
      return new Promise((resolve, reject) => {
        nextId += 1;
        const id = nextId;
        const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method}: 超时`)); }, ms);
        pending.set(id, { resolve, reject, timer, method });
        const payload = { id, method, params };
        if (sessionId) payload.sessionId = sessionId;
        try { ws.send(JSON.stringify(payload)); } catch (error) { pending.delete(id); clearTimeout(timer); reject(error); }
      });
    },
    on(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    close() { try { ws.close(); } catch { /* 已关闭 */ } finish(); },
    closed: closedPromise,
    get isClosed() { return closed; }
  };
}
