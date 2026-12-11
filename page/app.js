(async () => {
  const status = document.getElementById('status');
  const retry = document.getElementById('retry');
  // 保持 magpie 的页面握手：入口页嵌在 magpie 里时，先打招呼。
  const embedded = globalThis.parent && globalThis.parent !== globalThis;
  if (embedded) globalThis.parent.postMessage({ magpie: 1, id: 96001, method: 'hello' }, '*');

  const sessionFile = '.runtime-session/current.js';
  const validToken = value => /^[a-f0-9]{64}$/.test(value || '');
  const parseURL = address => { try { return new URL(address); } catch { return undefined; } };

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
      const url = parseURL(await readSession());
      if (url?.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port && url.pathname === '/' &&
          !url.username && !url.password && !url.search) {
        const token = new URLSearchParams(url.hash.slice(1)).get('token');
        if (validToken(token)) {
          url.hash = new URLSearchParams({ token, frame: '1' });
          location.replace(url.href);
          return;
        }
      }
      if (attempt < 11) await new Promise(resolve => setTimeout(resolve, 1000));
    }
    status.textContent = '暂时无法连接插件宿主。请确认插件已启用，然后重试。';
    retry.hidden = false;
  }

  retry.addEventListener('click', connect);
  await connect();
})();
