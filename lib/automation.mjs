import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildPayload } from './payload.mjs';
import { findClaudePackage } from './catalog.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const sha256 = (value) => crypto.createHash('sha256').update(typeof value === 'string' ? Buffer.from(value) : value).digest('hex');

// 生成脚本能识别的 manifest（version 2：译文单独放在 catalog.json，由载荷弹出的文件选择框读取；内嵌整份译文会超出控制台输入框的承载能力）。
export function prepareBundle({ directory, locale, packageDir }) {
  const pkg = packageDir ?? findClaudePackage();
  if (!pkg) throw new Error('找不到 Claude 安装目录');
  const built = buildPayload({ directory, locale, packageDir: pkg, externalCatalog: true });
  const runDir = path.join(directory, 'runtime', crypto.randomBytes(4).toString('hex'));
  fs.mkdirSync(runDir, { recursive: true });
  const payloadFile = path.join(runDir, 'payload.js');
  fs.writeFileSync(payloadFile, built.payload);
  const catalogFile = path.join(runDir, 'catalog.json');
  fs.writeFileSync(catalogFile, built.catalog);
  const catalogSha = sha256(fs.readFileSync(catalogFile));
  const payloadSha = sha256(fs.readFileSync(payloadFile));
  const manifest = {
    version: 2,
    sourceExecutable: path.join(pkg, 'app', 'Claude.exe'),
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

// 调 PowerShell 注入脚本。stdout 的 JSON 行是结构化结果；不写 console。
export function runInjection({ manifestFile, runDir, log = () => {}, watchSeconds = 300, parentProcessId, parentExecutable, parentStartedBefore, stopFile }) {
  const script = path.join(ROOT, 'scripts', 'test-runtime-autoload.ps1');
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script,
    '-Manifest', manifestFile, '-ApplyOnce', '-ActivateClaude',
    '-BuildDirectory', path.join(runDir, 'bridge'), '-WatchSeconds', String(watchSeconds)];
  if (parentProcessId && parentExecutable && parentStartedBefore) {
    args.push('-ParentProcessId', String(parentProcessId), '-ParentExecutable', parentExecutable, '-ParentStartedBefore', parentStartedBefore);
  }
  if (stopFile) args.push('-StopFile', stopFile);

  return new Promise((resolve) => {
    let settled = false;
    const child = spawn('powershell.exe', args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
      for (let index; (index = stdout.indexOf('\n')) >= 0;) {
        const line = stdout.slice(0, index).trim(); stdout = stdout.slice(index + 1);
        if (line.startsWith('{')) {
          try { const result = JSON.parse(line); if (result.state) log('injection-state', result.state); } catch { /* 非状态行 */ }
        } else if (line) log('injection', line);
      }
    });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString().slice(-2000); });
    const finish = (code) => {
      if (settled) return;
      settled = true;
      let result = null;
      try { result = JSON.parse(stdout.trim().split('\n').filter((l) => l.startsWith('{')).at(-1) ?? 'null'); } catch { /* 无 JSON */ }
      resolve({ exitCode: code, result, stderr: stderr.slice(-1000), ok: code === 0 });
    };
    child.on('error', (error) => { log('injection-error', error.message); finish(-1); });
    child.on('close', finish);
    setTimeout(() => { try { child.kill(); } catch { /* 已结束 */ } finish(-2); }, (watchSeconds + 60) * 1000).unref();
  });
}

// 常驻监视：只起一个 -Watch 子进程，桥接程序只编译一次，之后每个新窗口只注入一次（脚本内部用 seen 集合去重）。
// 宿主退出后脚本会通过 -HostProcessId 自己退出；stop() 写停止文件让它正常收尾。
export function startWatcher({ manifestFile, runDir, log = () => {}, onState = () => {}, hostProcessId = process.pid, skipClaudeStartedThrough = 0n }) {
  const script = path.join(ROOT, 'scripts', 'test-runtime-autoload.ps1');
  const stopFile = path.join(runDir, 'watch.stop');
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script,
    '-Manifest', manifestFile, '-Watch', '-ActivateClaude',
    '-BuildDirectory', path.join(runDir, 'bridge'),
    '-HostProcessId', String(hostProcessId), '-StopFile', stopFile];
  // 只处理“宿主启动之后才启动”的 Claude：已经在运行的窗口（多半已汉化）不再重复注入。
  if (BigInt(skipClaudeStartedThrough) > 0n) args.push('-SkipClaudeStartedThrough', String(skipClaudeStartedThrough));
  const child = spawn('powershell.exe', args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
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
    child.on('error', (error) => { log('watch-error', error.message); resolve({ code: -1, stderr: error.message }); });
    child.on('close', (code) => resolve({ code, stderr: stderr.slice(-1000) }));
  });
  return {
    pid: child.pid,
    stopFile,
    exited,
    stop() {
      try { fs.writeFileSync(stopFile, '1'); } catch { /* 目录已被清理 */ }
      setTimeout(() => { try { child.kill(); } catch { /* 已结束 */ } }, 4000).unref();
    }
  };
}
