import test from 'node:test';
import assert from 'node:assert/strict';
import { createCdpWatcher } from '../lib/cdp-watcher.mjs';
import { connectCdp } from '../lib/cdp.mjs';

function fixture({ initialPort = 9229, attachGate = null } = {}) {
  let config = { ui: { enabled: true, autoApply: true, debugPort: initialPort, locale: 'zh-Hans' } };
  let available = false;
  let endpointHost = '127.0.0.1';
  let calls = 0;
  const instances = [];
  const watcher = createCdpWatcher({
    getConfig: () => config,
    getResponses: () => ({ base: Buffer.from('{}'), dynamic: Buffer.from('{}') }),
    intervalMs: 60000,
    fetchImpl: async (url) => {
      calls += 1;
      assert.equal(url, `http://127.0.0.1:${config.ui.debugPort}/json/version`);
      if (!available) throw new Error('connection refused');
      return { ok: true, json: async () => ({ webSocketDebuggerUrl: `ws://${endpointHost}:${config.ui.debugPort}/devtools/browser/fake` }) };
    },
    makeInjector: ({ locale }) => {
      const entry = { locale, attached: false, closed: false, attachCalls: 0, detachCalls: 0, fulfilled: 0 };
      instances.push(entry);
      return {
        async attach() {
          entry.attachCalls += 1;
          if (attachGate) await attachGate;
          entry.attached = true;
        },
        detach() { entry.detachCalls += 1; entry.attached = false; entry.closed = true; },
        status() { return { attached: entry.attached, fulfilled: entry.fulfilled, locale: entry.locale }; }
      };
    }
  });
  return {
    watcher,
    instances,
    get calls() { return calls; },
    available(value) { available = value; },
    host(value) { endpointHost = value; },
    config(value) { config = value; }
  };
}

test('Node CDP 守护等待调试端口、端口恢复后连接并在断线后重连', async () => {
  const f = fixture();
  f.watcher.start();
  let status = await f.watcher.checkNow();
  assert.equal(status.running, true);
  assert.equal(status.attached, false);
  assert.equal(status.lastError, 'connection refused');

  f.available(true);
  status = await f.watcher.checkNow();
  assert.equal(status.attached, true);
  assert.equal(status.last.state, 'Connected');
  assert.equal(f.instances.length, 1);

  await f.watcher.checkNow();
  assert.equal(f.instances.length, 1, '已连接时不重复创建 injector');
  f.instances[0].fulfilled = 1;
  assert.equal(f.watcher.status().last.state, 'Applied', '只有实际 fulfil 译文请求后才显示 Applied');
  f.instances[0].attached = false;
  status = await f.watcher.checkNow();
  assert.equal(status.attached, true);
  assert.equal(f.instances.length, 2, '检测到 websocket 断开后创建新连接');
  f.watcher.stop();
  assert.equal(f.watcher.status().running, false);
  assert.equal(f.watcher.status().attached, false);
});

test('Node CDP 守护校验 loopback WebSocket，拒绝远端目标', async () => {
  const f = fixture();
  f.available(true);
  f.host('example.com');
  f.watcher.start();
  const status = await f.watcher.checkNow();
  assert.equal(status.attached, false);
  assert.match(status.lastError, /非本机 CDP WebSocket/);
  assert.equal(f.instances.length, 0);
  f.watcher.stop();
});

test('Node CDP 守护在 locale 或端口更改后重建连接', async () => {
  const f = fixture();
  f.available(true);
  f.watcher.start();
  await f.watcher.checkNow();
  f.config({ ui: { enabled: true, autoApply: true, debugPort: 9333, locale: 'zh-Hans' } });
  await f.watcher.checkNow();
  assert.equal(f.instances.length, 2);
  assert.equal(f.instances[0].closed, true);
  f.watcher.stop();
});

test('stop 使正在进行的 CDP attach 失效并清理迟到连接', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const f = fixture({ attachGate: gate });
  f.available(true);
  f.watcher.start();
  const connecting = f.watcher.checkNow();
  while (!f.instances[0]?.attachCalls) await new Promise((resolve) => setImmediate(resolve));
  f.watcher.stop();
  release();
  await connecting;
  assert.equal(f.watcher.status().running, false);
  assert.equal(f.watcher.status().attached, false);
  assert.equal(f.instances[0].closed, true);
});

test('CDP WebSocket 尚在连接时 AbortSignal 会关闭 socket 并取消连接', async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket');
  let closed = false;
  class PendingWebSocket {
    addEventListener() {}
    close() { closed = true; }
  }
  Object.defineProperty(globalThis, 'WebSocket', { configurable: true, writable: true, value: PendingWebSocket });
  try {
    const controller = new AbortController();
    const pending = connectCdp('ws://127.0.0.1:9229/devtools/browser/test', { signal: controller.signal });
    controller.abort();
    await assert.rejects(pending, /已取消/);
    assert.equal(closed, true);
  } finally {
    if (original) Object.defineProperty(globalThis, 'WebSocket', original);
    else delete globalThis.WebSocket;
  }
});
