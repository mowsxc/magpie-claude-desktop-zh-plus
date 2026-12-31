import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildPayload } from './payload.mjs';
import { findClaudePackage, claudeExecutablePath } from './catalog.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
import { sha256 } from './hash.mjs';

export function prepareBundle({ directory, locale, packageDir }) {
  if (process.platform !== 'win32') throw new Error('自动注入看守正式支持 Windows；macOS/Linux 的 CDP attach 属未实机验证的实验功能');
  const pkg = packageDir ?? findClaudePackage();
  if (!pkg) throw new Error('找不到 Claude 安装目录');
  const sourceExecutable = claudeExecutablePath(pkg);
  if (!sourceExecutable) throw new Error('找不到 Claude 可执行文件');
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
    sourceExecutable: path.resolve(sourceExecutable),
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
  if (process.platform !== 'win32') return Promise.reject(new Error('Windows UI Automation 注入正式支持 Windows；macOS/Linux 的 CDP attach 属未实机验证的实验功能'));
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
    if (path.resolve(stop) === ownStop || !fs.existsSync(pidFile)) continue;
    // A running watcher normally has no stop file until a stop is requested.
    // Creating it here is necessary; requiring it to pre-exist skipped the
    // common takeover case where an old watcher still held the global mutex.
    try { fs.writeFileSync(stop, '1'); log('watch-takeover', entry.name); } catch { /* 旧目录已清理 */ }
    // Rattle 的 mutex 等待有 6s 上限，且获取后会检查 stop 文件；避免按
    // PID 强杀，因为旧进程退出后该 PID 可能已被系统复用。
  }
}

export function rattleWatcherExecutable() {
  const exe = path.join(ROOT, 'integrations', 'rattle-watcher', 'rattle-watcher.exe');
  if (!fs.existsSync(exe)) throw new Error('Rattle 看守程序不存在');
  return exe;
}

export function buildBridgeExecutable(runDir) {
  const sourcePath = path.join(ROOT, 'integrations', 'windows-runtime', 'RuntimeConsoleBridge.cs');
  const source = fs.readFileSync(sourcePath);
  const hash = crypto.createHash('sha256').update(source).digest('hex');
  const bridgeDir = path.join(runDir, 'bridge');
  fs.mkdirSync(bridgeDir, { recursive: true });
  const exe = path.join(bridgeDir, `bridge-${hash}.exe`);
  if (fs.existsSync(exe)) return exe;
  const windir = process.env.WINDIR || 'C:\\Windows';
  const compiler = path.join(windir, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  if (!fs.existsSync(compiler)) throw new Error('.NET Framework 4 编译器不存在');
  const gac = path.join(windir, 'Microsoft.NET', 'assembly', 'GAC_MSIL');
  const references = ['UIAutomationClient', 'UIAutomationTypes', 'WindowsBase'].map((name) => {
    const dir = path.join(gac, name);
    const found = fs.readdirSync(dir, { recursive: true })
      .filter((file) => path.basename(String(file)).toLowerCase() === `${name.toLowerCase()}.dll`)
      .map((file) => path.join(dir, String(file)));
    if (found.length !== 1) throw new Error(`Windows UI Automation 引用缺失或有多个：${name}`);
    return `/reference:${found[0]}`;
  });
  const temp = `${exe}.${process.pid}.tmp`;
  try { fs.unlinkSync(temp); } catch { /* 无残留 */ }
  execFileSync(compiler, ['/nologo', '/target:exe', '/platform:x64', '/codepage:65001', `/out:${temp}`, ...references, sourcePath],
    { windowsHide: true, timeout: 120000, stdio: 'pipe' });
  if (!fs.existsSync(temp)) throw new Error('桥接程序编译失败');
  fs.renameSync(temp, exe);
  return exe;
}

function alivePid(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error?.code === 'EPERM'; }
}

// 目标 Claude 以管理员身份运行（高完整性级别）时，普通权限看守无法读取它的路径，
// 也无法通过 UIPI 驱动的 UI Automation / SendInput / PostMessage 注入。
// 此时通过 UAC 启动一个管理员权限的看守，状态行写入文件再由宿主轮询转发。
function startElevatedWatcher({ exe, args, runDir, stopFile, log, onState }) {
  const launcher = path.join(ROOT, 'scripts', 'launch-elevated.ps1');
  const stateFile = path.join(runDir, 'watch-state.log');
  const pidFile = path.join(runDir, 'watch.pid');
  const requestFile = path.join(runDir, 'elevate-request.json');
  for (const file of [stateFile, pidFile]) { try { fs.unlinkSync(file); } catch { /* 首次运行 */ } }
  fs.writeFileSync(requestFile, JSON.stringify({ executable: exe, argList: [...args, '-StateFile', stateFile], stateFile, pidFile, workingDirectory: ROOT }));
  const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', launcher, '-RequestFile', requestFile],
    { cwd: ROOT, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  let offset = 0;
  let buffer = '';
  let watcherPid = 0;
  let done = false;
  let finishing = false;
  let pollTimer = null;
  let resolveExited;
  const exited = new Promise((resolve) => { resolveExited = resolve; });

  function drain() {
    let chunk = '';
    try {
      const data = fs.readFileSync(stateFile);
      if (data.length > offset) { chunk = data.subarray(offset).toString('utf8'); offset = data.length; }
    } catch { return; }
    if (!chunk) return;
    buffer += chunk;
    for (let index; (index = buffer.indexOf('\n')) >= 0;) {
      const line = buffer.slice(0, index).trim(); buffer = buffer.slice(index + 1);
      if (!line) continue;
      if (!line.startsWith('{')) { log('watch', line); continue; }
      try {
        const result = JSON.parse(line);
        if (result.state) { log('watch-state', result.state); onState(result); }
      } catch { /* 行未写完，等下次 */ }
    }
  }
  function complete(code, message = '') {
    if (done) return;
    done = true;
    if (pollTimer) clearInterval(pollTimer);
    drain();
    try { fs.unlinkSync(pidFile); } catch { /* 已清理 */ }
    resolveExited({ code, stderr: (message || stderr).slice(-1000) });
  }
  function poll() {
    if (done || finishing) return;
    drain();
    if (!alivePid(watcherPid)) {
      // 等最后一次刷新，避免漏掉看守退出前写入的最终状态。
      finishing = true;
      setTimeout(() => { drain(); complete(0); }, 250).unref?.();
    }
  }
  child.stderr.on('data', (chunk) => { stderr = (stderr + chunk.toString()).slice(-2000); });
  child.on('error', (error) => { log('watch-error', error.message); complete(-1, error.message); });
  child.on('close', (code) => {
    if (done) return;
    drain();
    let pid = 0;
    try { pid = Number(fs.readFileSync(pidFile, 'utf8')); } catch { /* UAC 被拒绝或未启动 */ }
    if (!Number.isInteger(pid) || pid <= 0) { complete(code || 2); return; }
    watcherPid = pid;
    pollTimer = setInterval(poll, 400);
    pollTimer.unref?.();
    poll();
  });
  return {
    runDir,
    stopFile,
    get pid() { return watcherPid || child.pid; },
    exited,
    stop() {
      try { fs.writeFileSync(stopFile, '1'); } catch { /* 目录已被清理 */ }
      // 管理员看守无法从普通权限进程终止；它每 500ms 检查 stop 文件后自行退出。
      if (!watcherPid) { try { child.kill(); } catch { /* 已结束 */ } }
    }
  };
}

export function startWatcher({ manifestFile, runDir, log = () => {}, onState = () => {}, hostProcessId = process.pid, skipClaudeStartedThrough = 0n, elevated = false, pollMs = 1000 }) {
  const stopFile = path.join(runDir, 'watch.stop');
  stopStaleWatchers(runDir, log);
  const bridgeExe = buildBridgeExecutable(runDir);
  const exe = rattleWatcherExecutable();
  const args = ['-Watch',
    '-Manifest', manifestFile, '-Adapter', bridgeExe, '-ActivateClaude',
    '-BuildDirectory', path.join(runDir, 'bridge'),
    '-HostProcessId', String(hostProcessId), '-StopFile', stopFile];
  if (BigInt(skipClaudeStartedThrough) > 0n) args.push('-SkipClaudeStartedThrough', String(skipClaudeStartedThrough));
  if (pollMs && Number(pollMs) !== 1000) args.push('-PollMs', String(pollMs));
  if (elevated) return startElevatedWatcher({ exe, args, runDir, stopFile, log, onState });
  const child = spawn(exe, args, { cwd: ROOT, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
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
