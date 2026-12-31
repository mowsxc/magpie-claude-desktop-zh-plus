import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createAutoApply, isoToTicks } from '../lib/autoapply.mjs';

const EPOCH = 621355968000000000n;

test('isoToTicks：与 .NET ticks 同一口径', () => {
  assert.equal(isoToTicks('1970-01-01T00:00:00.0000000Z'), EPOCH);
  assert.equal(isoToTicks('1970-01-01T00:00:01Z'), EPOCH + 10000000n);
  assert.equal(isoToTicks('1970-01-01T00:00:00.5Z'), EPOCH + 5000000n);
  assert.equal(isoToTicks('2026-12-10T09:31:44.1234567Z'), BigInt(Date.parse('2026-12-10T09:31:44Z') / 1000) * 10000000n + 1234567n + EPOCH);
  assert.equal(isoToTicks('垃圾'), 0n);
  assert.equal(isoToTicks(undefined), 0n);
});

function makeHarness({ mains }) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'zhplus-aa-'));
  const calls = [];
  let listCount = 0;
  const exits = [];
  const autoApply = createAutoApply({
    directory,
    getConfig: () => ({ ui: { locale: 'zh-Hans' } }),
    log: () => {},
    close: async () => {},
    findPackage: () => 'pkg',
    prepare: () => ({ manifestFile: 'm.json', runDir: path.join(directory, 'run'), manifest: { sourceExecutable: 'C:\\Claude.exe' } }),
    inject: async () => ({ ok: true, result: { state: 'Applied' } }),
    listMains: async () => { listCount += 1; return mains; },
    watch: (options) => {
      calls.push(options);
      let resolve;
      const exited = new Promise((r) => { resolve = r; });
      exits.push(() => resolve({ code: 1, stderr: '' }));
      return { pid: 1, exited, stop: () => resolve({ code: 0, stderr: '' }) };
    }
  });
  return { autoApply, calls, exits, directory, listCount: () => listCount };
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 30000) { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return; await wait(100); } throw new Error('等待超时'); }

test('监视器启动时传入已有 Claude 中最晚的启动时刻，重启监视沿用不重算', async () => {
  const mains = [{ pid: 1, started: '2026-12-10T08:00:00.0000000Z' }, { pid: 2, started: '2026-12-10T09:00:00.5000000Z' }];
  const h = makeHarness({ mains });
  h.autoApply.start();
  await until(() => h.calls.length === 1);
  assert.equal(h.calls[0].skipClaudeStartedThrough, isoToTicks('2026-12-10T09:00:00.5000000Z'));
  assert.equal(h.listCount(), 1);
  h.exits[0]();
  await until(() => h.calls.length === 2);
  assert.equal(h.calls[1].skipClaudeStartedThrough, h.calls[0].skipClaudeStartedThrough);
  assert.equal(h.listCount(), 2, '每次 boot 查询会话以持久化注入状态，但 skipTicks 沿用不重算');
  h.autoApply.stop();
});

test('没有已存在的 Claude 时跳过值为 0n', async () => {
  const h = makeHarness({ mains: [] });
  h.autoApply.start();
  await until(() => h.calls.length === 1);
  assert.equal(h.calls[0].skipClaudeStartedThrough, 0n);
  h.autoApply.stop();
});

test('同一宿主 PID 内的两个 autoApply 实例只有一个能持有 watcher 锁', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'zhplus-same-pid-'));
  let watches = 0;
  const make = () => createAutoApply({
    directory,
    getConfig: () => ({ ui: { locale: 'zh-Hans' } }),
    log: () => {},
    close: async () => {},
    findPackage: () => 'pkg',
    prepare: () => ({ manifestFile: 'm.json', runDir: path.join(directory, `run-${watches}`), manifest: { sourceExecutable: 'C:\\Claude.exe' } }),
    listMains: async () => [],
    inject: async () => ({ ok: true, result: { state: 'Applied' } }),
    watch: () => { watches += 1; return { pid: 1, exited: new Promise(() => {}), stop() {} }; }
  });
  const first = make();
  const second = make();
  try {
    first.start();
    second.start();
    await until(() => watches === 1, 20000);
    await wait(100);
    assert.equal(watches, 1, '同 PID 的不同实例不能把 PID 文件误认作自己的锁');
    assert.equal(Number(first.status().owner) + Number(second.status().owner), 1);
  } finally {
    first.stop();
    second.stop();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('不同宿主 PID 并发回收死锁文件时仅一个实例获得 owner', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'zhplus-stale-lock-'));
  const marker = path.join(directory, 'watch-starts.log');
  fs.writeFileSync(path.join(directory, 'autoload.lock'), `2147483647:${'a'.repeat(32)}`);
  const moduleUrl = new URL('../lib/autoapply.mjs', import.meta.url).href;
  const childScript = (lockName) => `
    import fs from 'node:fs';
    import path from 'node:path';
    import { createAutoApply } from ${JSON.stringify(moduleUrl)};
    const directory = ${JSON.stringify(directory)};
    const marker = ${JSON.stringify(marker)};
    const auto = createAutoApply({
      directory,
      lockName: ${JSON.stringify(lockName)},
      getConfig: () => ({ ui: { locale: 'zh-Hans' } }),
      log: () => {},
      close: async () => {},
      findPackage: () => 'fixture',
      prepare: () => ({ manifestFile: 'manifest.json', runDir: path.join(directory, 'run-' + process.pid), manifest: { sourceExecutable: 'C:\\\\Claude.exe' } }),
      inject: async () => ({ ok: true }),
      listMains: async () => [],
      watch: () => {
        fs.appendFileSync(marker, process.pid + '\\n');
        return { pid: process.pid, exited: new Promise(() => {}), stop() {} };
      }
    });
    auto.start();
    setTimeout(() => { auto.stop(); process.exit(0); }, 1200);
  `;
  const children = [];
  try {
    const lockNames = process.platform === 'win32' ? ['Autoload.lock', 'autoload.lock'] : ['autoload.lock', 'autoload.lock'];
    children.push(spawn(process.execPath, ['--input-type=module', '-e', childScript(lockNames[0])], { stdio: 'ignore', windowsHide: true }));
    children.push(spawn(process.execPath, ['--input-type=module', '-e', childScript(lockNames[1])], { stdio: 'ignore', windowsHide: true }));
    await until(() => fs.existsSync(marker), 10000);
    await wait(250);
    const starts = fs.readFileSync(marker, 'utf8').trim().split(/\r?\n/).filter(Boolean);
    assert.equal(starts.length, 1, '对同一份死锁的并发回收必须序列化');
  } finally {
    for (const child of children) if (child.exitCode === null) child.kill();
    await Promise.all(children.map((child) => child.exitCode !== null ? Promise.resolve() : new Promise((resolve) => child.once('exit', resolve))));
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('installChanged：更新换掉安装目录后需要重绑', async () => {
  const { installChanged } = await import('../lib/autoapply.mjs');
  const oldExe = 'C:\\Program Files\\WindowsApps\\Claude_19.9903.0.0_x64__x\\app\\Claude.exe';
  assert.equal(installChanged(oldExe, 'C:\\Program Files\\WindowsApps\\Claude_19.9903.1.0_x64__x', () => false), true);
  assert.equal(installChanged(oldExe, 'C:\\Program Files\\WindowsApps\\Claude_19.9903.1.0_x64__x', () => true), false);
  assert.equal(installChanged('C:\\a\\app\\Claude.exe', 'C:\\a', () => false), false);
  assert.equal(installChanged('C:\\Users\\u\\AppData\\Local\\AnthropicClaude\\app-1.0.0\\Claude.exe', 'C:\\Users\\u\\AppData\\Local\\AnthropicClaude\\app-1.0.1', () => false), true);
  assert.equal(installChanged('C:\\Users\\u\\AppData\\Local\\AnthropicClaude\\app-1.0.1\\Claude.exe', 'C:\\Users\\u\\AppData\\Local\\AnthropicClaude\\app-1.0.1', () => false), false);
});

test('跨宿主重载：skipTicks 从状态文件恢复，不再重复注入已处理的窗口', async () => {
  const { createAutoApply, isoToTicks } = await import('../lib/autoapply.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhplus-reload-'));
  const tick = isoToTicks('2026-12-11T09:00:00.5000000Z');
  fs.writeFileSync(path.join(dir, 'watch-state.json'), JSON.stringify({ skipTicks: String(tick), at: Date.now() }));
  const calls = [], exits = [];
  const make = () => createAutoApply({
    directory: dir,
    getConfig: () => ({ ui: { locale: 'zh-Hans' } }),
    log: () => {}, findPackage: () => 'pkg',
    prepare: () => ({ manifestFile: 'm.json', runDir: path.join(dir, 'r'), manifest: { sourceExecutable: 'C:\\Claude.exe' } }),
    inject: async () => ({ ok: true, result: { state: 'Applied' } }),
    listMains: async () => [{ pid: 1, started: '2026-12-11T09:00:00.5000000Z' }],
    watch: (opts) => { calls.push(opts); let resolve; const exited = new Promise((r) => { resolve = r; }); exits.push(() => resolve({ code: 0, stderr: '' })); return { pid: 1, exited, stop: () => resolve({ code: 0, stderr: '' }) }; }
  });
  const first = make();
  first.start();
  await until(() => calls.length === 1);
  assert.equal(calls[0].skipClaudeStartedThrough, tick, '重载后沿用已保存的 tick');
  first.stop();

  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'watch-state.json'), 'utf8'));
  assert.equal(saved.skipTicks, String(tick));
});

test('runtime 目录清理超龄目录，保留期限内的最近目录', async () => {
  const { createAutoApply } = await import('../lib/autoapply.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhplus-runtime-'));
  const root = path.join(dir, 'runtime');
  fs.mkdirSync(root, { recursive: true });
  const fresh = path.join(root, 'fresh');
  const old = path.join(root, 'old');
  fs.mkdirSync(fresh); fs.mkdirSync(old);
  const now = Date.now();
  const oldTime = new Date(now - 10 * 24 * 3600 * 1000);
  fs.utimesSync(old, oldTime, oldTime);
  const h = createAutoApply({
    directory: dir,
    getConfig: () => ({ ui: { locale: 'zh-Hans' } }),
    log: () => {}, findPackage: () => 'pkg',
    prepare: () => ({ manifestFile: 'm.json', runDir: path.join(dir, 'run'), manifest: { sourceExecutable: 'C:\\Claude.exe' } }),
    inject: async () => ({ ok: true, result: { state: 'Applied' } }),
    watch: () => ({ pid: 1, exited: new Promise(() => {}), stop() {} })
  });
  h.start();
  await until(() => !fs.existsSync(old), 5000);
  const status = h.status();
  assert.equal(typeof status.owner, 'boolean');
  assert.ok(status.runtime);
  assert.ok(status.runtime.dirs >= 1);
  h.stop();
  assert.ok(fs.existsSync(fresh));
  assert.equal(fs.existsSync(old), false, '超过 maxAgeMs 的目录不应仅因数量未超限而永久保留');
});

test('runtime 目录超过保留数时立即清理', async () => {
  const { createAutoApply } = await import('../lib/autoapply.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhplus-prune-'));
  const runtime = path.join(dir, 'runtime');
  fs.mkdirSync(runtime, { recursive: true });
  const paths = [];
  for (let i = 0; i < 6; i += 1) {
    const p = path.join(runtime, `d${i}`);
    fs.mkdirSync(p);
    paths.push(p);
  }
  const h = createAutoApply({
    directory: dir,
    getConfig: () => ({ ui: { locale: 'zh-Hans' } }),
    log: () => {}, findPackage: () => 'pkg',
    prepare: () => ({ manifestFile: 'm.json', runDir: path.join(dir, 'run'), manifest: { sourceExecutable: 'C:\\Claude.exe' } }),
    inject: async () => ({ ok: true, result: { state: 'Applied' } }),
    listMains: async () => [],
    watch: () => ({ pid: 1, exited: new Promise(() => {}), stop() {} })
  });
  h.start();
  await until(() => fs.readdirSync(runtime).length <= 4, 3000);
  h.stop();
  assert.ok(fs.readdirSync(runtime).length <= 4);
});

test('boot 中途 stop 后不启动孤儿 watcher（generation 作废）', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhgen-'));
  const watches = [];
  let resolvePrepare;
  let prepareGate = new Promise(r => { resolvePrepare = r; });
  const auto = createAutoApply({
    directory: dir,
    getConfig: () => ({ ui: { locale: 'zh-Hans' } }),
    log: () => {},
    findPackage: () => 'pkg',
    prepare: async () => { await prepareGate; return { manifestFile: 'm.json', runDir: path.join(dir, 'run'), manifest: { sourceExecutable: 'C:\\Claude.exe' } }; },
    inject: async () => ({ ok: true, result: { state: 'Applied' } }),
    listMains: async () => [],
    watch: () => { watches.push(1); return { pid: 1, exited: new Promise(() => {}), stop() {} }; }
  });
  auto.start();
  await wait(100);
  auto.stop();
  resolvePrepare();
  await wait(500);
  assert.equal(watches.length, 0, 'stop 后不再启动 watcher');
});

test('看守报告 InjectionSuspended 后宿主状态显示为暂停而非失败', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhsusp-'));
  let watcherOpts;
  const auto = createAutoApply({
    directory: dir,
    getConfig: () => ({ ui: { locale: 'zh-Hans' } }),
    log: () => {},
    findPackage: () => 'pkg',
    prepare: () => ({ manifestFile: 'm.json', runDir: path.join(dir, 'run'), manifest: { sourceExecutable: 'C:\\Claude.exe' } }),
    inject: async () => ({ ok: true, result: {} }),
    listMains: async () => [],
    watch: (opts) => {
      watcherOpts = opts;
      let resolve;
      const exited = new Promise(r => { resolve = r; });
      setTimeout(() => opts.onState?.({ state: 'InjectionSuspended', applicationPid: 1 }), 50);
      return { pid: 1, exited, stop: () => resolve({ code: 0, stderr: '' }) };
    }
  });
  auto.start();
  await until(() => watcherOpts && auto.status().last?.state === 'InjectionSuspended');
  const st = auto.status();
  assert.equal(st.level, 'warn');
  assert.equal(st.label, '已暂停，等待下次窗口');
  auto.stop();
});
