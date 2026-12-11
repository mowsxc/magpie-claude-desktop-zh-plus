import http from 'node:http';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createConsole } from '../lib/console.mjs';

// 用 http.request 才能自定义 Host / Content-Type（fetch 不允许改 Host）。
function request(url, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const req = http.request({ host: target.hostname, port: target.port, path: target.pathname, method, headers }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

const json = { 'content-type': 'application/json' };

async function withConsole(fn) {
  const tools = {
    echo: { execute: async args => JSON.stringify(args) },
    boom: { execute: async () => { throw new Error('出错了'); } }
  };
  const dashboard = createConsole({ tools, log: () => {} });
  const address = await dashboard.start();
  const base = address.split('#')[0];
  const token = new URLSearchParams(address.split('#')[1]).get('token');
  try { await fn({ dashboard, base, token, address }); } finally { await dashboard.stop(); }
}

test('控制台：页面可取，带 CSP，令牌在 # 片段里', () => withConsole(async ({ base, address }) => {
  assert.match(address, /^http:\/\/127\.0\.0\.1:\d+\/#token=[a-f0-9]{64}$/);
  const page = await request(base);
  assert.equal(page.status, 200);
  assert.match(page.headers['content-security-policy'], /default-src 'none'/);
  assert.equal(page.headers['x-frame-options'], 'DENY');
  assert.ok(page.text.includes('<title>'));
  assert.equal((await request(base + 'app.js')).status, 200);
  assert.equal((await request(base + 'style.css')).status, 200);
  assert.equal((await request(base + 'nope')).status, 404);
}));

test('控制台：Host 不是回环地址时拒绝（防 DNS 重绑定）', () => withConsole(async ({ base, token }) => {
  const page = await request(base, { headers: { host: 'evil.example' } });
  assert.equal(page.status, 403);
  const api = await request(base + 'api/tool/echo', { method: 'POST', headers: { ...json, host: 'evil.example', 'x-console-token': token }, body: '{}' });
  assert.equal(api.status, 403);
}));

test('控制台：接口要令牌、要 JSON、只能调用传入的工具', () => withConsole(async ({ base, token }) => {
  const url = base + 'api/tool/echo';
  assert.equal((await request(url, { method: 'POST', headers: json, body: '{}' })).status, 401);
  assert.equal((await request(url, { method: 'POST', headers: { ...json, 'x-console-token': 'x'.repeat(64) }, body: '{}' })).status, 401);
  assert.equal((await request(url, { method: 'POST', headers: { 'content-type': 'text/plain', 'x-console-token': token }, body: '{}' })).status, 415);
  assert.equal((await request(base + 'api/tool/constructor', { method: 'POST', headers: { ...json, 'x-console-token': token }, body: '{}' })).status, 404);
  assert.equal((await request(base + 'api/tool/missing', { method: 'POST', headers: { ...json, 'x-console-token': token }, body: '{}' })).status, 404);
  assert.equal((await request(url, { method: 'GET', headers: { 'x-console-token': token } })).status, 404);
}));

test('控制台：正常调用、工具报错、坏 JSON、非对象参数、超大请求体', () => withConsole(async ({ base, token }) => {
  const headers = { ...json, 'x-console-token': token };
  const ok = await request(base + 'api/tool/echo', { method: 'POST', headers, body: '{"a":1}' });
  assert.equal(ok.status, 200);
  assert.deepEqual(JSON.parse(ok.text), { ok: true, result: '{"a":1}' });

  const failed = JSON.parse((await request(base + 'api/tool/boom', { method: 'POST', headers, body: '{}' })).text);
  assert.deepEqual(failed, { ok: false, error: '出错了' });

  assert.equal((await request(base + 'api/tool/echo', { method: 'POST', headers, body: '{坏' })).status, 400);
  assert.equal((await request(base + 'api/tool/echo', { method: 'POST', headers, body: '[1]' })).status, 400);
  const big = await request(base + 'api/tool/echo', { method: 'POST', headers, body: JSON.stringify({ x: 'a'.repeat(70 * 1024) }) }).catch(error => ({ status: error.code }));
  assert.ok(big.status === 413 || big.status === 'ECONNRESET', '超大请求体必须被拒绝，实际：' + big.status);
}));

test('控制台：重复 start 返回同一地址，stop 之后令牌作废、端口关闭', async () => {
  const dashboard = createConsole({ tools: { echo: { execute: async () => 'ok' } }, log: () => {} });
  const first = await dashboard.start();
  assert.equal(await dashboard.start(), first);
  assert.equal(dashboard.running(), true);
  await dashboard.stop();
  assert.equal(dashboard.running(), false);
  await assert.rejects(request(first.split('#')[0]), /ECONNREFUSED/);
  const second = await dashboard.start();
  assert.notEqual(second, first);
  await dashboard.stop();
});

test('控制台（嵌入模式）：静态页可被 magpie 嵌入，只对 Origin: null 的接口放行预检与 CORS', async () => {
  const dashboard = createConsole({ tools: { echo: { execute: async args => JSON.stringify(args) } }, log: () => {}, embed: true });
  const address = await dashboard.start();
  const base = address.split('#')[0];
  const token = new URLSearchParams(address.split('#')[1]).get('token');
  try {
    const page = await request(base);
    assert.equal(page.headers['x-frame-options'], undefined);
    assert.match(page.headers['content-security-policy'], /frame-ancestors http:\/\/wails\.localhost/);

    const preflight = await request(base + 'api/tool/echo', { method: 'OPTIONS', headers: { origin: 'null', 'access-control-request-method': 'POST' } });
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers['access-control-allow-origin'], 'null');
    assert.match(preflight.headers['access-control-allow-headers'], /x-console-token/);

    const call = await request(base + 'api/tool/echo', { method: 'POST', headers: { ...json, origin: 'null', 'x-console-token': token }, body: '{"a":1}' });
    assert.equal(call.status, 200);
    assert.equal(call.headers['access-control-allow-origin'], 'null');

    // 令牌仍然必需
    const noToken = await request(base + 'api/tool/echo', { method: 'POST', headers: { ...json, origin: 'null' }, body: '{}' });
    assert.equal(noToken.status, 401);

    // 其他来源一律不放行
    const other = await request(base + 'api/tool/echo', { method: 'OPTIONS', headers: { origin: 'http://evil.example' } });
    assert.equal(other.headers['access-control-allow-origin'], undefined);
  } finally { await dashboard.stop(); }
});

test('控制台（非嵌入）：Origin: null 的预检不返回任何 CORS 头', () => withConsole(async ({ base }) => {
  const preflight = await request(base + 'api/tool/echo', { method: 'OPTIONS', headers: { origin: 'null' } });
  assert.equal(preflight.headers['access-control-allow-origin'], undefined);
}));
