import http from 'node:http';
import fs from 'node:fs';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';

// 本机控制台：只监听 127.0.0.1 的小型 HTTP 服务。
// - 不依赖宿主的页面协议（宿主只给沙箱页面 hello/asset 两个方法，没有调用工具的通道）。
// - 防护：Host 头白名单（防 DNS 重绑定）、接口令牌、只收 application/json（跨站表单发不出来，
//   跨域 fetch 会触发预检而我们不返回任何 CORS 头）、请求体上限、严格 CSP。
// - 令牌放在 URL 的 # 片段里，浏览器不会把它发给服务器，页面读完后立即从地址栏抹掉。
const UI_DIR = fileURLToPath(new URL('../ui/', import.meta.url));
const FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8']
};
const MAX_BODY = 64 * 1024;
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

// 嵌入 magpie 侧栏时，只有静态页面允许被 magpie 的页面框架嵌入；接口响应保持原样。
const FRAME_ANCESTORS = 'frame-ancestors http://wails.localhost wails://wails.localhost http://127.0.0.1:* http://localhost:*';

function send(res, status, type, body, frame = false) {
  const headers = {
    'content-type': type,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'referrer-policy': 'no-referrer',
    'content-security-policy': CSP
  };
  if (frame) {
    delete headers['x-frame-options'];
    headers['content-security-policy'] = CSP.replace("frame-ancestors 'none'", FRAME_ANCESTORS);
  }
  res.writeHead(status, headers);
  res.end(body);
}

const sendJson = (res, status, value) => send(res, status, 'application/json; charset=utf-8', JSON.stringify(value));

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BODY) { reject(Object.assign(new Error('请求体过大'), { status: 413 })); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

// tools：{ 工具名: { execute(args) } }，只暴露传进来的这一组。
// embed：在 magpie 侧栏（沙箱 iframe，Origin 为 null）里使用时为 true。
// 此时仅对 Origin: null 的 /api/ 请求返回 CORS 头并处理预检；令牌、Host 白名单、JSON 限制照旧。
export function createConsole({ tools, log, embed = false }) {
  let server = null;
  let token = null;
  let port = 0;

  const hostOk = host => host === `127.0.0.1:${port}` || host === `localhost:${port}`;
  const tokenOk = value => {
    if (typeof value !== 'string' || !token) return false;
    const a = Buffer.from(value);
    const b = Buffer.from(token);
    return a.length === b.length && timingSafeEqual(a, b);
  };

  async function handle(req, res) {
    if (!hostOk(req.headers.host)) return send(res, 403, 'text/plain; charset=utf-8', 'forbidden');
    const { pathname } = new URL(req.url, 'http://127.0.0.1');

    if (embed && req.headers.origin === 'null' && pathname.startsWith('/api/')) {
      res.setHeader('access-control-allow-origin', 'null');
      res.setHeader('vary', 'Origin');
      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          'access-control-allow-methods': 'POST',
          'access-control-allow-headers': 'content-type, x-console-token',
          'access-control-max-age': '600'
        });
        return res.end();
      }
    }

    if (req.method === 'GET' && Object.hasOwn(FILES, pathname)) {
      const [file, type] = FILES[pathname];
      try { return send(res, 200, type, fs.readFileSync(UI_DIR + file), embed); }
      catch { return send(res, 500, 'text/plain; charset=utf-8', '页面文件缺失'); }
    }

    const match = /^\/api\/tool\/([a-z_]+)$/.exec(pathname);
    if (req.method === 'POST' && match) {
      if (!tokenOk(req.headers['x-console-token'])) return sendJson(res, 401, { ok: false, error: '令牌无效' });
      if (!/^application\/json(;|$)/i.test(req.headers['content-type'] ?? '')) return sendJson(res, 415, { ok: false, error: '只接受 application/json' });
      const tool = Object.hasOwn(tools, match[1]) ? tools[match[1]] : null;
      if (!tool) return sendJson(res, 404, { ok: false, error: '没有这个工具' });
      let args;
      try {
        const raw = await readBody(req);
        args = raw ? JSON.parse(raw) : {};
      } catch (error) {
        return sendJson(res, error.status ?? 400, { ok: false, error: error.status === 413 ? error.message : '请求体不是合法 JSON' });
      }
      if (typeof args !== 'object' || args === null || Array.isArray(args)) return sendJson(res, 400, { ok: false, error: '参数必须是对象' });
      try {
        return sendJson(res, 200, { ok: true, result: await tool.execute(args) });
      } catch (error) {
        return sendJson(res, 200, { ok: false, error: error?.message ?? String(error) });
      }
    }
    return send(res, 404, 'text/plain; charset=utf-8', 'not found');
  }

  return {
    running: () => server !== null,
    // 返回带令牌的地址；已在运行则返回同一个。
    async start() {
      if (server) return `http://127.0.0.1:${port}/#token=${token}`;
      const next = http.createServer((req, res) => {
        handle(req, res).catch(error => {
          log?.('console-error', error?.message ?? String(error));
          if (!res.headersSent) sendJson(res, 500, { ok: false, error: '内部错误' }); else res.destroy();
        });
      });
      await new Promise((resolve, reject) => {
        next.once('error', reject);
        next.listen(0, '127.0.0.1', () => { next.off('error', reject); resolve(); });
      });
      server = next;
      port = next.address().port;
      token = randomBytes(32).toString('hex');
      log?.('console-start', `127.0.0.1:${port}`);
      return `http://127.0.0.1:${port}/#token=${token}`;
    },
    async stop() {
      const current = server;
      if (!current) return;
      server = null;
      token = null;
      await new Promise(resolve => { current.close(() => resolve()); current.closeAllConnections?.(); });
      log?.('console-stop', '');
    }
  };
}
