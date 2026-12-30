import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { buildBridgeExecutable, rattleWatcherExecutable } from '../lib/automation.mjs';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

function makeManifest(dir, sourceExe = 'C:\\nonexistent\\Claude.exe') {
  const payload = path.join(dir, 'payload.js');
  const catalog = path.join(dir, 'catalog.json');
  fs.writeFileSync(payload, 'console.log(1)');
  fs.writeFileSync(catalog, '{"k":"v"}');
  const manifest = {
    version: 2,
    sourceExecutable: sourceExe,
    locale: 'zh-Hans',
    payload,
    payloadSha256: sha256(fs.readFileSync(payload)),
    successMarker: 'CLAUDE_ZH_APPLIED_0123456789abcdef0123456789abcdef',
    catalogFile: catalog,
    catalogSha256: sha256(fs.readFileSync(catalog))
  };
  const file = path.join(dir, 'manifest.json');
  fs.writeFileSync(file, JSON.stringify(manifest));
  return { file, payload };
}

test('C# 看守：独立进程运行、状态文件与停止信号生效', { timeout: 60000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zh-cswatch-'));
  const runDir = path.join(dir, 'run');
  fs.mkdirSync(runDir);
  const exe = buildBridgeExecutable(runDir);
  assert.ok(fs.existsSync(exe));
  const { file: manifest } = makeManifest(dir);
  const stopFile = path.join(runDir, 'watch.stop');
  const stateFile = path.join(runDir, 'state.log');
  const buildDir = path.join(runDir, 'bridge');
  const child = spawn(exe, ['-Watch', '-Manifest', manifest, '-ActivateClaude',
    '-BuildDirectory', buildDir, '-HostProcessId', String(process.pid),
    '-StopFile', stopFile, '-StateFile', stateFile, '-PollMs', '100'],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', (c) => { stdout += c.toString(); });
  child.stderr.on('data', (c) => { stderr += c.toString(); });
  await wait(700);
  assert.equal(child.exitCode, null, `watcher 仍在运行: ${stderr}`);
  fs.writeFileSync(stopFile, '1');
  const code = await new Promise((resolve) => child.on('close', resolve));
  assert.equal(code, 0, `watcher 正常退出: ${stderr}`);
  const report = JSON.parse(fs.readFileSync(path.join(buildDir, 'result.json'), 'utf8'));
  assert.equal(report.mode, 'Watch');
  assert.equal(report.state, null);
  assert.ok(report.startedAt && report.finishedAt);
  assert.equal(stdout.trim(), '', '无候选时不输出状态行');
});

test('C# 看守：Host 进程不存在时报错退出（与 PowerShell 看守一致）', { timeout: 60000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zh-cswatch2-'));
  const exe = buildBridgeExecutable(dir);
  const { file: manifest } = makeManifest(dir);
  const child = spawn(exe, ['-Watch', '-Manifest', manifest, '-ActivateClaude',
    '-BuildDirectory', path.join(dir, 'bridge'), '-HostProcessId', '999999',
    '-StopFile', path.join(dir, 'stop'), '-PollMs', '100'],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (c) => { stderr += c.toString(); });
  const code = await new Promise((resolve) => child.on('close', resolve));
  assert.notEqual(code, 0);
  assert.match(stderr, /Host process not found/);
});

test('Node startWatcher 使用 Rattle 看守，C# 桥接仅作 Adapter', () => {
  const src = fs.readFileSync(new URL('../lib/automation.mjs', import.meta.url), 'utf8');
  const start = src.match(/export function startWatcher\([\s\S]*?\r?\n}\r?\n/);
  assert.ok(start, '存在 startWatcher');
  assert.match(start[0], /buildBridgeExecutable\(runDir\)/, '启动前构建 C# 桥接');
  assert.match(start[0], /rattleWatcherExecutable\(\)/, '使用打包的 Rattle 看守 exe');
  assert.match(start[0], /'-Adapter', bridgeExe/, '桥接程序作为参数传给 Rattle 看守');
  assert.match(start[0], /const args = \['-Watch',/, '以 -Watch 启动看守');
  assert.match(start[0], /spawn\(exe, args/, '直接运行看守 exe');
  assert.doesNotMatch(start[0], /powershell\.exe/, '不再常驻 PowerShell');
  assert.match(src, /executable: exe/, '提权启动同样使用看守 exe');
  assert.match(src, /'-PollMs'/, '支持传入轮询间隔');
  const ps = fs.readFileSync(new URL('../scripts/launch-elevated.ps1', import.meta.url), 'utf8');
  assert.match(ps, /\$request\.executable/, '提权启动器支持直接启动 exe');
});

test('Rattle 看守：独立进程运行、状态文件与停止信号生效', { timeout: 60000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zh-rattlewatch-'));
  const runDir = path.join(dir, 'run');
  fs.mkdirSync(runDir);
  const bridge = buildBridgeExecutable(runDir);
  const exe = rattleWatcherExecutable();
  assert.ok(fs.existsSync(exe));
  const { file: manifest } = makeManifest(dir);
  const stopFile = path.join(runDir, 'watch.stop');
  const stateFile = path.join(runDir, 'state.log');
  const buildDir = path.join(runDir, 'bridge');
  const child = spawn(exe, ['-Watch', '-Manifest', manifest, '-Adapter', bridge, '-ActivateClaude',
    '-BuildDirectory', buildDir, '-HostProcessId', String(process.pid),
    '-StopFile', stopFile, '-StateFile', stateFile, '-PollMs', '100'],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', (c) => { stdout += c.toString(); });
  child.stderr.on('data', (c) => { stderr += c.toString(); });
  await wait(900);
  assert.equal(child.exitCode, null, `Rattle watcher 仍在运行: ${stderr}`);
  fs.writeFileSync(stopFile, '1');
  const code = await new Promise((resolve) => child.on('close', resolve));
  assert.equal(code, 0, `Rattle watcher 正常退出: ${stderr}`);
  const report = JSON.parse(fs.readFileSync(path.join(buildDir, 'result.json'), 'utf8'));
  assert.equal(report.mode, 'Watch');
  assert.equal(report.state, null);
  assert.ok(report.startedAt && report.finishedAt);
  assert.equal(stdout.trim(), '', '无候选时不输出状态行');
});
