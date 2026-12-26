import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createAutoApply } from '../lib/autoapply.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const script = fs.readFileSync(path.join(ROOT, 'scripts', 'test-runtime-autoload.ps1'), 'utf8');
const launcher = fs.readFileSync(path.join(ROOT, 'scripts', 'launch-elevated.ps1'), 'utf8');
const automation = fs.readFileSync(path.join(ROOT, 'lib', 'automation.mjs'), 'utf8');
const bridge = fs.readFileSync(path.join(ROOT, 'integrations', 'windows-runtime', 'RuntimeConsoleBridge.cs'), 'utf8');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 15000) { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return; await wait(50); } throw new Error('等待超时'); }

test('管理员启动的 Claude：用 QueryFullProcessImageName 读取路径并识别提权令牌', () => {
  assert.match(bridge, /QueryFullProcessImageName/, '桥接程序用 Win32 读取高完整性进程路径');
  assert.match(bridge, /GetTokenInformation\(token,20/, '读取 TokenElevation');
  assert.match(script, /ProcessImagePath\(\$_\.Id\)/, '看守路径为空时回退到 Win32 路径');
  assert.match(script, /ProcessElevated\(\$_\.Id\)/, '候选进程标记提权状态');
  assert.match(script, /ProcessElevated\(\$PID\)/, '看守识别自身权限');
  assert.match(script, /ElevationRequired/, '发现权限不匹配时上报状态');
  assert.match(script, /if \(\$candidate\.elevated -and -not \$selfElevated\)/, '只在目标提权且看守未提权时请求提权');
});

test('看守支持状态文件与提权子进程结果回传', () => {
  assert.match(script, /\[string\]\$StateFile/, '新增 StateFile 参数');
  assert.match(script, /function Write-State/, '状态同时写 stdout 与状态文件');
  assert.match(script, /AppendAllText\(\$script:stateFile/, '状态文件追加写入');
  assert.match(script, /\[switch\]\$ElevatedChild/, '提权子进程标记');
  assert.match(script, /\[string\]\$ResultFile/, '结果文件参数');
  assert.match(script, /Start-Process[^\n]*-Verb RunAs[^\n]*-PassThru/, 'ApplyOnce 通过 UAC 启动提权子进程');
  assert.match(script, /ElevationDenied/, '取消授权时返回明确状态');
  assert.match(script, /WriteAllText\(\[IO\.Path\]::GetFullPath\(\$ResultFile\)/, '子进程写结果文件');
});

test('提权启动器脚本存在且只负责用 UAC 启动并记录 pid', () => {
  assert.match(launcher, /Verb = 'RunAs'|-Verb RunAs/, '使用 UAC 提权');
  assert.match(launcher, /Start-Process/, '启动管理员进程');
  assert.match(launcher, /RequestFile/, '通过请求文件传递参数避免引号注入');
  assert.match(launcher, /ElevationDenied/, 'UAC 拒绝时写入状态');
  assert.match(launcher, /pidFile/, '写入管理员看守 pid');
});

test('startWatcher 支持 elevated 选项并转发状态文件', () => {
  assert.match(automation, /function startElevatedWatcher/, '存在管理员看守启动逻辑');
  assert.match(automation, /launch-elevated\.ps1/, '调用提权启动器');
  assert.match(automation, /'-StateFile', stateFile/, '状态文件传给管理员看守');
  assert.match(automation, /elevated = false/, 'startWatcher 接受 elevated 选项');
  assert.match(automation, /if \(elevated\) return startElevatedWatcher/, 'elevated 时走管理员分支');
  assert.match(automation, /watch-state\.log/, '管理员看守状态写入文件');
  assert.match(automation, /alivePid\(watcherPid\)/, '轮询管理员看守存活');
});

test('PowerShell 脚本语法可解析', { skip: process.platform !== 'win32' }, () => {
  const check = [
    "$e=$null; $t=$null",
    "[void][System.Management.Automation.Language.Parser]::ParseFile('" + path.join(ROOT, 'scripts', 'test-runtime-autoload.ps1').replace(/'/g, "''") + "',[ref]$t,[ref]$e)",
    "if($e.Count){ $e | ForEach-Object { $_.Message } } else { 'PARSE_OK' }"
  ].join('; ');
  const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', check], { encoding: 'utf8' });
  assert.match(out, /PARSE_OK/);
});

test('看守上报 ElevationRequired 后宿主改用管理员看守重启', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhelev-'));
  const calls = [];
  let exitWatcher = null;
  const auto = createAutoApply({
    directory: dir,
    getConfig: () => ({ ui: { locale: 'zh-Hans' } }),
    log: () => {},
    findPackage: () => 'pkg',
    prepare: () => ({ manifestFile: 'm.json', runDir: path.join(dir, 'run'), manifest: { sourceExecutable: 'C:\\Claude.exe' } }),
    inject: async () => ({ ok: true, result: { state: 'Applied' } }),
    listMains: async () => [{ pid: 9, started: '2026-12-10T08:00:00.0000000Z' }],
    watch: (opts) => {
      calls.push(opts);
      let resolve;
      const exited = new Promise((r) => { resolve = r; });
      exitWatcher = (code) => resolve({ code: code ?? 0, stderr: '' });
      return { pid: 1, exited, stop: () => resolve({ code: 0, stderr: '' }) };
    }
  });
  auto.start();
  await until(() => calls.length === 1);
  assert.equal(calls[0].elevated, false);
  calls[0].onState({ state: 'ElevationRequired', applicationPid: 9, applicationStartTicks: '639000000000000000' });
  exitWatcher(0);
  await until(() => calls.length === 2, 5000);
  assert.equal(calls[1].elevated, true, '第二次看守以管理员权限启动');
  assert.equal(calls[1].skipClaudeStartedThrough, calls[0].skipClaudeStartedThrough, '沿用跳过时刻');
  auto.stop();
});

test('取消管理员授权后进入 ElevationDenied 并长退避，不立即反复弹 UAC', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhelev2-'));
  const calls = [];
  let exitWatcher = null;
  const auto = createAutoApply({
    directory: dir,
    getConfig: () => ({ ui: { locale: 'zh-Hans' } }),
    log: () => {},
    findPackage: () => 'pkg',
    prepare: () => ({ manifestFile: 'm.json', runDir: path.join(dir, 'run'), manifest: { sourceExecutable: 'C:\\Claude.exe' } }),
    inject: async () => ({ ok: true, result: { state: 'Applied' } }),
    listMains: async () => [{ pid: 9, started: '2026-12-10T08:00:00.0000000Z' }],
    watch: (opts) => {
      calls.push(opts);
      let resolve;
      const exited = new Promise((r) => { resolve = r; });
      exitWatcher = (code) => resolve({ code: code ?? 0, stderr: '' });
      return { pid: 1, exited, stop: () => resolve({ code: 0, stderr: '' }) };
    }
  });
  auto.start();
  await until(() => calls.length === 1);
  calls[0].onState({ state: 'ElevationRequired', applicationPid: 9, applicationStartTicks: '639000000000000000' });
  exitWatcher(0);
  await until(() => calls.length === 2, 5000);
  assert.equal(calls[1].elevated, true);
  calls[1].onState({ state: 'ElevationDenied', errorKind: 'ElevationDenied' });
  exitWatcher(2);
  await until(() => auto.status().last?.state === 'ElevationDenied');
  await wait(600);
  assert.equal(calls.length, 2, '拒绝后进入长退避，不立即重新拉起看守');
  assert.equal(auto.status().last.state, 'ElevationDenied');
  auto.stop();
});

test('看守退出后重置提权偏好，下次按新窗口决定', () => {
  const src = fs.readFileSync(path.join(ROOT, 'lib', 'autoapply.mjs'), 'utf8');
  assert.match(src, /elevated: useElevated/, '把 elevated 传给 watch');
  assert.match(src, /if \(useElevated\) useElevated = false;/, '管理员看守退出后重置偏好');
  assert.match(src, /elevation-suppressed/, '同会话拒绝过授权时不再弹 UAC');
  assert.match(src, /elevationDeniedFor = null/, '手动修复会清除拒绝缓存');
});
