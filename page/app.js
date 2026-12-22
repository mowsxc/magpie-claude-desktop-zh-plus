(async () => {
  const status = document.getElementById('status');
  const retry = document.getElementById('retry');
  // 官方 bridge：先应答 magpie.ready（10 秒窗口），同时把主题/语言交给 bridge 处理。
  // 没有 bridge（独立打开）时超时继续，不影响本地控制台跳转。
  try {
    await Promise.race([globalThis.magpie?.ready, new Promise(r => setTimeout(r, 1500))]);
  } catch { /* 没有 bridge */ }

  const sessionFile = '.runtime-session/current.js';
  const validToken = value => /^[a-f0-9]{64}$/.test(value || '');
  const parseURL = address => { try { return new URL(address); } catch { return undefined; } };
  const STALE_MS = 12000;
  // 官方 magpie page 同款机制：host 每几秒刷新 ts；ts 停止更新说明是死宿主，等新实例。
  function freshSession(s) {
    if (typeof s === 'string') return true; // 兼容旧格式（无 ts）
    if (typeof s?.ts !== 'number') return true;
    if (s.beat === false) return true;
    return Math.abs(Date.now() - s.ts) < STALE_MS;
  }

  function readSession() {
    return new Promise(resolve => {
      const script = document.createElement('script');
      delete globalThis.claudeZhPlusSession;
      script.src = sessionFile + '?t=' + Date.now();
      const timer = setTimeout(() => finish(), 2000);
      function finish(address) {
        clearTimeout(timer);
        script.remove();
        resolve(address);
      }
      script.onload = () => finish(globalThis.claudeZhPlusSession);
      script.onerror = () => finish();
      document.head.append(script);
    });
  }

  async function connect() {
    retry.hidden = true;
    status.textContent = '正在连接插件…';
    for (let attempt = 0; attempt < 12; attempt++) {
      const session = await readSession();
      if (!freshSession(session)) {
        if (attempt < 11) await new Promise(resolve => setTimeout(resolve, 1000));
        continue;
      }
      const url = parseURL(typeof session === 'string' ? session : session?.url);
      if (url?.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port && url.pathname === '/' &&
          !url.username && !url.password && !url.search) {
        const token = new URLSearchParams(url.hash.slice(1)).get('token');
        if (validToken(token)) {
          // 这个 page 是 sandbox iframe（connect-src 'none'），不能 fetch 探测端口。
          // 新鲜度已由 freshSession 用 ts/beat 判断（官方 magpie page 同款机制）：
          // ts 停止更新的死宿主 session 会在上面被跳过，这里拿到的就是活跃实例。
          try { sessionStorage.removeItem('claude-zh-plus-boot-reloads'); } catch { /* 忽略 */ }
          url.hash = new URLSearchParams({ token, frame: '1' });
          location.replace(url.href);
          return;
        }
      }
      if (attempt < 11) await new Promise(resolve => setTimeout(resolve, 1000));
    }
    // 插件更新后宿主会重建工具路由；自动重载本页重新读取 session，
    // 让新实例写入的新 console 地址生效（最多 3 次，避免无限刷新）。
    try {
      const key = 'claude-zh-plus-boot-reloads';
      const n = Number(sessionStorage.getItem(key) || 0);
      if (n < 3) {
        sessionStorage.setItem(key, String(n + 1));
        status.textContent = '正在重新连接插件…';
        setTimeout(() => location.reload(), 1200);
        return;
      }
      sessionStorage.removeItem(key);
    } catch { /* 无 storage 时走手动重试 */ }
    status.textContent = '暂时无法连接插件宿主。请确认插件已启用，然后重试。';
    retry.hidden = false;
  }

  retry.addEventListener('click', connect);
  await connect();
})();
