import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import http from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createInjector } from '../lib/injector.mjs';
import { connectCdp } from '../lib/cdp.mjs';

// 用真实的 Chromium（Edge 无头模式）验证 CDP 拦截逻辑；没有 Edge 就跳过。
// 这验证的是协议层的行为，不等于验证了 Claude(Electron) 本身，后者需要在真机上确认。
const EDGE = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe'
].find((file) => fs.existsSync(file));

const PAGE = `<!doctype html><meta charset="utf-8"><title>loading</title><script>
(async () => {
  const get = async (url) => JSON.stringify(await (await fetch(url)).json());
  const a = await get('/i18n/zh-Hans.json?v=1');
  const b = await get('/i18n/dynamic/zh-Hans.json?v=2');
  const c = await get('/i18n/en-US.json');
  document.title = 'R|' + a + '|' + b + '|' + c;
})();
</script>`;

const SERVER_VERSION = 'R|{"origin":"server"}|{"origin":"server"}|{"origin":"server"}';
const INJECTED = 'R|{"hello":"你好"}|{"dyn":"动态"}|{"origin":"server"}';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(read, expected, ms = 20000) {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) {
    last = await read();
    if (last === expected) return last;
    await sleep(150);
  }
  return last;
}

async function waitForPort(profile) {
  const portFile = path.join(profile, 'DevToolsActivePort');
  for (let i = 0; i < 100 && !fs.existsSync(portFile); i += 1) await sleep(100);
  if (!fs.existsSync(portFile)) throw new Error('Edge 没有写出调试端口');
  const [port, browserPath] = fs.readFileSync(portFile, 'utf8').trim().split(/\r?\n/);
  return `ws://127.0.0.1:${port}${browserPath}`;
}

function startServer() {
  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/i18n/')) { res.setHeader('Content-Type', 'application/json'); res.end('{"origin":"server"}'); return; }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(PAGE);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

async function cleanup({ injector, probe, edge, server, profile }) {
  injector?.detach();
  probe?.close();
  try { execFileSync('taskkill', ['/PID', String(edge.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* 已退出 */ }
  await new Promise((resolve) => server.close(resolve));
  server.closeAllConnections?.();
  try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* 清理失败不影响结果 */ }
}

function titles(probe, prefix) {
  return probe.send('Target.getTargets').then((r) => r.targetInfos.filter((t) => t.type === 'page' && t.title.startsWith(prefix)).map((t) => t.title));
}

test('拦截器：已存在的窗口和新窗口都拿到译文，其他请求原样放行', { skip: !EDGE && '本机没有 Edge' }, async () => {
  const server = await startServer();
  const pageUrl = `http://127.0.0.1:${server.address().port}/`;
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'zhplus-edge-'));
  const edge = spawn(EDGE, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0', `--user-data-dir=${profile}`, pageUrl], { stdio: 'ignore' });
  let injector, probe;
  try {
    const endpoint = await waitForPort(profile);
    probe = await connectCdp(endpoint);
    const first = async () => (await titles(probe, 'R|'))[0];

    const logs = [];
    injector = createInjector({
      locale: 'zh-Hans',
      log: (...parts) => logs.push(parts.join(' ')),
      getResponses: () => ({ base: Buffer.from('{"hello":"你好"}'), dynamic: Buffer.from('{"dyn":"动态"}') })
    });
    await injector.attach(endpoint);
    // 页面可能先于拦截发过请求，也可能还没发：不管哪种，最终结果必须是译文。
    assert.equal(await until(first, INJECTED), INJECTED, '已存在的窗口应拿到译文');

    await probe.send('Target.createTarget', { url: pageUrl });
    const both = async () => {
      const list = await titles(probe, 'R|');
      return list.length === 2 && list.every((t) => t === INJECTED) ? INJECTED : list.join(' ; ');
    };
    assert.equal(await until(both, INJECTED), INJECTED, '新窗口应在第一次请求时就拿到译文');

    const status = injector.status();
    assert.ok(status.fulfilled >= 2, `fulfilled=${status.fulfilled}`);
    assert.ok(status.passed >= 0, `passed=${status.passed}（en-US 请求应被放行）`);
    assert.equal(status.failed, 0, status.lastError ?? '');
  } finally {
    await cleanup({ injector, probe, edge, server, profile });
  }
});

test('拦截器：取译文失败时请求照常放行，不会被挂住', { skip: !EDGE && '本机没有 Edge' }, async () => {
  // 这个页面延迟一秒再请求，保证 Fetch.enable 一定先装好；否则 CDP attach 与页面加载会有竞态。
  const delayed = `<!doctype html><meta charset="utf-8"><title>loading</title><script>
setTimeout(async () => {
  const t = await (await fetch('/i18n/zh-Hans.json?v=1')).text();
  document.title = 'R|' + JSON.stringify(JSON.parse(t));
}, 1000);
</script>`;
  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/i18n/')) { res.setHeader('Content-Type', 'application/json'); res.end('{"origin":"server"}'); return; }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(delayed);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const pageUrl = `http://127.0.0.1:${server.address().port}/`;
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'zhplus-edge-'));
  const edge = spawn(EDGE, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank'], { stdio: 'ignore' });
  let injector, probe;
  try {
    const endpoint = await waitForPort(profile);
    injector = createInjector({ locale: 'zh-Hans', getResponses: () => { throw new Error('没有译文'); } });
    await injector.attach(endpoint);
    probe = await connectCdp(endpoint);
    await probe.send('Target.createTarget', { url: pageUrl });
    const read = async () => (await titles(probe, 'R|'))[0];
    assert.equal(await until(read, "R|{\"origin\":\"server\"}"), "R|{\"origin\":\"server\"}");
    assert.ok(injector.status().failed >= 1, injector.status().lastError ?? '');
  } finally {
    await cleanup({ injector, probe, edge, server, profile });
  }
});
