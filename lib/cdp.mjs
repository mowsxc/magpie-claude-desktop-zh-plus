// 最小的 Chrome DevTools Protocol 客户端（Node 22+ 自带 WebSocket，不依赖第三方包）。
// 事件监听器里的异常和未处理的 Promise 拒绝都会被吞掉并交给调用方日志，绝不能让宿主进程崩掉。
export async function connectCdp(url, { timeoutMs = 8000 } = {}) {
  const ws = new WebSocket(url);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { try { ws.close(); } catch { /* 已关闭 */ } reject(new Error('CDP 连接超时')); }, timeoutMs);
    ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
    ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('CDP 连接失败')); }, { once: true });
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
