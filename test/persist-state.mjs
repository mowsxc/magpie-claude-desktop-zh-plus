import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAutoApply, isoToTicks } from '../lib/autoapply.mjs';

const wait = (ms) => new Promise(r => setTimeout(r, ms));
async function until(fn, ms = 5000) { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return; await wait(50); } throw new Error('等待超时'); }

function makeHarness(dir, mains, { simulateApplied = true } = {}) {
  const calls = [];
  const exits = [];
  const auto = createAutoApply({
    directory: dir,
    getConfig: () => ({ ui: { locale: 'zh-Hans' } }),
    log: () => {},
    findPackage: () => 'pkg',
    prepare: () => ({ manifestFile: 'm.json', runDir: path.join(dir, 'run'), manifest: { sourceExecutable: 'C:\\Claude.exe' } }),
    inject: async () => ({ ok: true, result: { state: 'Applied' } }),
    listMains: async () => mains,
    watch: (opts) => {
      calls.push(opts);
      let resolve;
      const exited = new Promise(r => { resolve = r; });
      exits.push(() => resolve({ code: 0, stderr: '' }));
      // Simulate a successful injection from the watcher when a Claude session exists.
      if (simulateApplied && mains.length) opts.onState?.({ state: 'Applied' });
      return { pid: 1, exited, stop: () => resolve({ code: 0, stderr: '' }) };
    }
  });
  return { auto, calls, exits };
}

test('插件重载后识别同一 Claude 会话已注入，跳过重复注入', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhpersist-'));
  const started = '2026-12-21T05:18:17.7186630Z';
  const mains = [{ pid: 45140, started }];
  const tick = isoToTicks(started);

  // 第一次运行：写入已注入状态
  fs.writeFileSync(path.join(dir, 'apply-state.json'), JSON.stringify({
    state: 'Applied', locale: 'zh-Hans', sessions: [started], at: Date.now()
  }));
  fs.writeFileSync(path.join(dir, 'watch-state.json'), JSON.stringify({ skipTicks: String(tick), at: Date.now() }));

  const h = makeHarness(dir, mains);
  h.auto.start();
  await until(() => h.calls.length === 1);

  // 同会话：skipTicks 应保持为该会话时间，不再对已注入窗口重新注入
  assert.equal(h.calls[0].skipClaudeStartedThrough, tick, '沿用已注入会话的 skipTicks');
  assert.equal(h.auto.status().last.state, 'Applied', '重载后仍显示已汉化');
  h.auto.stop();
});

test('Claude 重启后会话变化，重新注入', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhrestart-'));
  const oldStarted = '2026-12-21T05:18:17.7186630Z';
  const newStarted = '2026-12-21T06:00:00.0000000Z';
  fs.writeFileSync(path.join(dir, 'apply-state.json'), JSON.stringify({
    state: 'Applied', locale: 'zh-Hans', sessions: [oldStarted], at: Date.now()
  }));
  const h = makeHarness(dir, [{ pid: 99, started: newStarted }]);
  h.auto.start();
  await until(() => h.calls.length === 1);
  assert.equal(h.calls[0].skipClaudeStartedThrough, isoToTicks(newStarted), '重启后以新会话为 skip 基线');
  h.auto.stop();
});

test('仅有看守会话标记时也能识别同会话已汉化', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhwatchmark-'));
  const started = '2026-12-21T10:18:30.2730260Z';
  const tick = isoToTicks(started);
  const runDir = path.join(dir, 'runtime', 'abc123');
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(path.join(runDir, 'applied.session.json'), JSON.stringify({
    state: 'Applied', pid: 26616, startedTicks: String(tick + 7n), at: new Date().toISOString()
  }));
  const h = makeHarness(dir, [{ pid: 26616, started }]);
  h.auto.start();
  await until(() => h.calls.length === 1);
  assert.equal(h.calls[0].skipClaudeStartedThrough, tick, '按看守标记跳过同会话窗口');
  assert.equal(h.auto.status().last.state, 'Applied', '识别为已汉化');
  h.auto.stop();
});

test('Claude 未运行时不误报已汉化', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhnostale-'));
  fs.writeFileSync(path.join(dir, 'apply-state.json'), JSON.stringify({
    state: 'Applied', locale: 'zh-Hans', sessions: ['2026-12-21T05:18:17.7186630Z'], at: Date.now()
  }));
  const h = makeHarness(dir, []);
  h.auto.start();
  await until(() => h.calls.length === 1);
  assert.notEqual(h.auto.status().last?.state, 'Applied', '无 Claude 会话时不显示已汉化');
  h.auto.stop();
});

test('成功注入会持久化会话标识', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhwrite-'));
  const started = '2026-12-21T07:00:00.0000000Z';
  const h = makeHarness(dir, [{ pid: 1, started }]);
  h.auto.start();
  await until(() => {
    const f = path.join(dir, 'apply-state.json');
    return fs.existsSync(f) && JSON.parse(fs.readFileSync(f, 'utf8')).state === 'Applied';
  });
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'apply-state.json'), 'utf8'));
  assert.equal(saved.state, 'Applied');
  assert.ok(saved.sessions.includes(started), '记录当前会话 started');
  h.auto.stop();
});

test('persisted 已汉化但 Claude 换了会话时清除状态，避免误报', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhstale-sess-'));
  const oldSession = '2026-12-21T20:19:39.4764310Z';
  const newSession = '2026-12-22T02:47:39.2358300Z';
  fs.writeFileSync(path.join(dir, 'apply-state.json'), JSON.stringify({
    state: 'Applied', locale: 'zh-Hans', sessions: [oldSession], at: Date.now()
  }));
  const logs = [];
  const auto = createAutoApply({
    directory: dir,
    getConfig: () => ({ ui: { locale: 'zh-Hans' } }),
    log: (...a) => logs.push(a.join(' ')),
    findPackage: () => 'pkg',
    prepare: () => ({ manifestFile: 'm.json', runDir: path.join(dir, 'run'), manifest: { sourceExecutable: 'C:\\Claude.exe' } }),
    inject: async () => ({ ok: true, result: { state: 'Applied' } }),
    listMains: async () => [{ pid: 1, started: newSession }],
    watch: (opts) => { callsWatch.push(opts); let resolve; const exited = new Promise(r => { resolve = r; }); return { pid: 1, exited, stop: () => resolve({ code: 0, stderr: '' }) }; }
  });
  const callsWatch = [];
  auto.start();
  await until(() => callsWatch.length === 1);
  const st = auto.status();
  assert.notEqual(st.last?.state, 'Applied', '换会话后不再显示已汉化');
  assert.ok(logs.some(l => l.includes('persisted-stale')), '记录了清除原因');
  auto.stop();
});
