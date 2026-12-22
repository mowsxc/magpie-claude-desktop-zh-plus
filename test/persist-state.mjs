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

test('ticksToIso 与 isoToTicks 互逆（7 位小数口径）', async () => {
  const { ticksToIso } = await import('../lib/autoapply.mjs');
  const iso = '2026-12-22T06:25:16.7767420Z';
  assert.equal(ticksToIso(isoToTicks(iso)), iso);
});

test('onState Applied 用回执的 applicationStartTicks 写会话，不依赖 boot 时的陈旧会话', async () => {
  const src = fs.readFileSync(new URL('../lib/autoapply.mjs', import.meta.url), 'utf8');
  assert.match(src, /ticksToIso\(result\.applicationStartTicks\)/, '用回执 ticks 作权威会话');
});

test('apply-state 会话字段为旧值但 at 匹配当前会话时自愈', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhheal-'));
  const session = '2026-12-22T06:25:16.7767420Z';
  const sessionMs = Date.parse(session);
  fs.writeFileSync(path.join(dir, 'apply-state.json'), JSON.stringify({
    state: 'Applied', locale: 'zh-Hans', sessions: ['2026-12-21T04:41:44.5468130Z'], at: sessionMs + 10000
  }));
  const logs = [];
  let calls = 0;
  const auto = createAutoApply({
    directory: dir,
    getConfig: () => ({ ui: { locale: 'zh-Hans' } }),
    log: (...a) => logs.push(a.join(' ')),
    findPackage: () => 'pkg',
    prepare: () => ({ manifestFile: 'm.json', runDir: path.join(dir, 'run'), manifest: { sourceExecutable: 'C:\\Claude.exe' } }),
    inject: async () => ({ ok: true, result: { state: 'Applied' } }),
    listMains: async () => [{ pid: 1, started: session }],
    watch: () => { calls += 1; return { pid: 1, exited: new Promise(() => {}), stop() {} }; }
  });
  const h = { auto, calls: () => calls };
  auto.start();
  await until(() => logs.some(l => l.includes('apply-state-healed')));
  const fixed = JSON.parse(fs.readFileSync(path.join(dir, 'apply-state.json'), 'utf8'));
  assert.deepEqual(fixed.sessions, [session], '会话字段被修正为当前会话');
  h.auto.stop();
});
