import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildPayload } from './payload.mjs';
import { findClaudePackage } from './catalog.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const sha256 = (value) => crypto.createHash('sha256').update(typeof value === 'string' ? Buffer.from(value) : value).digest('hex');

export function prepareBundle({ directory, locale, packageDir }) {
  const pkg = packageDir ?? findClaudePackage();
  if (!pkg) throw new Error('找不到 Claude 安装目录');
  const built = buildPayload({ directory, locale, packageDir: pkg, externalCatalog: true });
  // 全部转绝对路径：manifest 的路径会交给 powershell 用 Path.GetFullPath 解析，
  // 若传相对路径会按宿主 CWD（常见 C:\Windows\System32）解析，导致文件框默认路径错误。
  const runDir = path.resolve(directory, 'runtime', crypto.randomBytes(4).toString('hex'));
  fs.mkdirSync(runDir, { recursive: true });
  const payloadFile = path.join(runDir, 'payload.js');
  fs.writeFileSync(payloadFile, built.payload);
  const catalogFile = path.join(runDir, 'catalog.json');
  fs.writeFileSync(catalogFile, built.catalog);
  const catalogSha = sha256(fs.readFileSync(catalogFile));
  const payloadSha = sha256(fs.readFileSync(payloadFile));
  const manifest = {
    version: 2,
    sourceExecutable: path.resolve(pkg, 'app', 'Claude.exe'),
    locale,
    payload: payloadFile,
    payloadSha256: payloadSha,
    successMarker: built.marker,
    catalogFile,
    catalogSha256: catalogSha
  };
  const manifestFile = path.join(runDir, 'manifest.json');
  fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2));
  return { manifestFile, manifest, runDir, built };
}

export function runInjection({ manifestFile, runDir, log = () => {}, watchSeconds = 300, parentProcessId, parentExecutable, parentStartedBefore, registryFile, registrySha256, stopFile }) {
  const script = path.join(ROOT, 'scripts', 'test-runtime-autoload.ps1');
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script,
    '-Manifest', manifestFile, '-ApplyOnce', '-ActivateClaude',
    '-BuildDirectory', path.join(runDir, 'bridge'), '-WatchSeconds', String(watchSeconds)];
  // 父绑定必须传齐身份 + registry 四元组，否则脚本第 30 行校验失败；缺一就都不传。
  if (parentProcessId && parentExecutable && parentStartedBefore && registryFile && registrySha256) {
    args.push('-ParentProcessId', String(parentProcessId), '-ParentExecutable', parentExecutable, '-ParentStartedBefore', parentStartedBefore,
      '-RegistryFile', registryFile, '-RegistrySha256', registrySha256);
  }
  if (stopFile) args.push('-StopFile', stopFile);

  return new Promise((resolve) => {
    let settled = false;
    const child = spawn('powershell.exe', args, { cwd: ROOT, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    const jsonLines = [];
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
      for (let index; (index = stdout.indexOf('\n')) >= 0;) {
        const line = stdout.slice(0, index).trim(); stdout = stdout.slice(index + 1);
        if (line.startsWith('{')) {
          jsonLines.push(line);
          try { const result = JSON.parse(line); if (result.state) log('injection-state', result.state); } catch { /* 非状态行 */ }
        } else if (line) log('injection', line);
      }
    });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString().slice(-2000); });
    const finish = (code) => {
      if (settled) return;
      settled = true;
      // 流处理已消费 stdout 里的完整行，必须从保存的 JSON 行里取最后一条。
      let tail = stdout.trim();
      if (tail.startsWith('{')) jsonLines.push(tail);
      let result = null;
      for (const line of [...jsonLines].reverse()) {
        try { result = JSON.parse(line); break; } catch { /* 换上一条 */ }
      }
      resolve({ exitCode: code, result, stderr: stderr.slice(-1000), ok: code === 0 });
    };
    child.on('error', (error) => { log('injection-error', error.message); finish(-1); });
    child.on('close', finish);
    setTimeout(() => { try { child.kill(); } catch { /* 已结束 */ } finish(-2); }, (watchSeconds + 60) * 1000).unref();
  });
}

// Magpie 更新插件时宿主只 start 新实例、不会 stop 旧实例；旧看守会继续持有
// 全局 mutex，导致新看守 "already owns this application"。启动新看守前，
// 向其它 runDir 的 watch.stop 写停止信号，让旧看守自行释放 mutex。
function stopStaleWatchers(runDir, log = () => {}) {
  const root = path.dirname(runDir);
  const ownStop = path.resolve(path.join(runDir, 'watch.stop'));
  const ownPidFile = path.resolve(path.join(runDir, 'watch.pid'));
  let entries = [];
  try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const stop = path.join(root, entry.name, 'watch.stop');
    const pidFile = path.join(root, entry.name, 'watch.pid');
    if (path.resolve(stop) === ownStop || !fs.existsSync(stop)) continue;
    try { fs.writeFileSync(stop, '1'); log('watch-takeover', entry.name); } catch { /* 旧目录已清理 */ }
    // 写 stop 只是建议退出；若旧看守卡在 mutex 等待，读不到 stop，直接 kill。
    try {
      const oldPid = Number(fs.readFileSync(pidFile, 'utf8'));
      if (oldPid && oldPid !== process.pid) {
        try { process.kill(oldPid, 0); process.kill(oldPid); log('watch-kill', oldPid); }
        catch { /* 旧看守已退出 */ }
      }
    } catch { /* 无 pid 记录 */ }
  }
}

export function startWatcher({ manifestFile, runDir, log = () => {}, onState = () => {}, hostProcessId = process.pid, skipClaudeStartedThrough = 0n }) {
  const script = path.join(ROOT, 'scripts', 'test-runtime-autoload.ps1');
  const stopFile = path.join(runDir, 'watch.stop');
  stopStaleWatchers(runDir, log);
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script,
    '-Manifest', manifestFile, '-Watch', '-ActivateClaude',
    '-BuildDirectory', path.join(runDir, 'bridge'),
    '-HostProcessId', String(hostProcessId), '-StopFile', stopFile];
  if (BigInt(skipClaudeStartedThrough) > 0n) args.push('-SkipClaudeStartedThrough', String(skipClaudeStartedThrough));
  const child = spawn('powershell.exe', args, { cwd: ROOT, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const pidFile = path.join(runDir, 'watch.pid');
  try { fs.writeFileSync(pidFile, String(child.pid)); } catch { /* 无 pid 记录不影响功能 */ }
  let buffer = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => {
    buffer += chunk.toString();
    for (let index; (index = buffer.indexOf('\n')) >= 0;) {
      const line = buffer.slice(0, index).trim(); buffer = buffer.slice(index + 1);
      if (line.startsWith('{')) {
        try { const result = JSON.parse(line); if (result.state) { log('watch-state', result.state); onState(result); } } catch { /* 非状态行 */ }
      } else if (line) log('watch', line);
    }
  });
  child.stderr.on('data', (chunk) => { stderr = (stderr + chunk.toString()).slice(-2000); });
  const exited = new Promise((resolve) => {
    const clearPid = () => { try { fs.unlinkSync(pidFile); } catch { /* 已清理 */ } };
    child.on('error', (error) => { clearPid(); log('watch-error', error.message); resolve({ code: -1, stderr: error.message }); });
    child.on('close', (code) => { clearPid(); resolve({ code, stderr: stderr.slice(-1000) }); });
  });
  return {
    pid: child.pid,
    runDir,
    stopFile,
    exited,
    stop() {
      try { fs.writeFileSync(stopFile, '1'); } catch { /* 目录已被清理 */ }
      setTimeout(() => { try { child.kill(); } catch { /* 已结束 */ } }, 4000).unref();
    }
  };
}
