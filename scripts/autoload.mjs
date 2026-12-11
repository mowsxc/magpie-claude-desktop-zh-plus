// 每次 Claude 启动后自动汉化：常驻轮询，发现新的 Claude 主进程就注入一次（version 2 清单 + 文件选择器载入译文）。
// 用法：node scripts/autoload.mjs [--list] [--locale zh-Hans] [--directory <状态目录>]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { prepareBundle, runInjection } from '../lib/automation.mjs';
import { findClaudePackage } from '../lib/catalog.mjs';

const argv = process.argv.slice(2);
const opt = (name, fallback) => { const i = argv.indexOf(name); return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback; };
const locale = opt('--locale', 'zh-Hans');
const directory = opt('--directory', path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local'), 'Claude-3p', 'zh-plus'));
const POLL_MS = 3000;
const FIRST_DELAY_MS = 10000;   // 新进程出现后等窗口就绪
const RETRY_DELAY_MS = 10000;
const MAX_ATTEMPTS = 5;
const RECENT_MS = 120000;       // 守护进程启动时，已在运行且启动不足 2 分钟的 Claude 也要处理
const logFile = path.join(directory, 'autoload.log');
const lockFile = path.join(directory, 'autoload.lock');

fs.mkdirSync(directory, { recursive: true });
function log(...parts) {
  const line = `${new Date().toISOString()} ${parts.map((p) => (typeof p === 'string' ? p : JSON.stringify(p))).join(' ')}\n`;
  try {
    if (fs.existsSync(logFile) && fs.statSync(logFile).size > 512 * 1024) fs.renameSync(logFile, logFile + '.old');
    fs.appendFileSync(logFile, line);
  } catch { /* 日志失败不影响主流程 */ }
  if (process.stdout.isTTY) process.stdout.write(line);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function ps(script) {
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
  return (r.stdout ?? '').trim();
}

// 返回 Claude 主进程（父进程不是 Claude.exe 的那个），限定为本机安装的那份可执行文件。
function listClaudeMains(exe) {
  const out = ps(`$e='${exe.replace(/'/g, "''")}'; ` +
    `$all=@(Get-CimInstance Win32_Process -Filter "Name='Claude.exe'" | Where-Object { $_.ExecutablePath -eq $e }); ` +
    `$ids=@($all | ForEach-Object { $_.ProcessId }); ` +
    `$mains=@($all | Where-Object { $ids -notcontains $_.ParentProcessId } | ForEach-Object { [pscustomobject]@{ pid=$_.ProcessId; started=$_.CreationDate.ToUniversalTime().ToString('o') } }); ` +
    `ConvertTo-Json -Compress -InputObject $mains`);
  try { const v = JSON.parse(out || '[]'); return Array.isArray(v) ? v : [v]; } catch { return []; }
}

// 注入结束后关闭桥接程序留下的 DevTools 窗口（不影响已生效的汉化；下次注入前输入框必须为空）。
function closeDevTools() {
  ps(`Add-Type -Namespace W -Name N -MemberDefinition '[DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc p, IntPtr l); public delegate bool EnumWindowsProc(IntPtr h, IntPtr l); [DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, System.Text.StringBuilder s, int n); [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h); [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);'; ` +
    `$cb=[W.N+EnumWindowsProc]{ param($h,$l) if ([W.N]::IsWindowVisible($h)) { $sb=New-Object System.Text.StringBuilder 512; [void][W.N]::GetWindowText($h,$sb,512); if ($sb.ToString() -like 'Developer Tools - app://localhost*') { [void][W.N]::PostMessage($h,0x10,[IntPtr]::Zero,[IntPtr]::Zero) } } return $true }; ` +
    `[void][W.N]::EnumWindows($cb,[IntPtr]::Zero)`);
}

function pruneRuntime(keep = 3) {
  const root = path.join(directory, 'runtime');
  try {
    const dirs = fs.readdirSync(root).map((n) => ({ n, t: fs.statSync(path.join(root, n)).mtimeMs })).sort((a, b) => b.t - a.t);
    for (const d of dirs.slice(keep)) fs.rmSync(path.join(root, d.n), { recursive: true, force: true });
  } catch { /* 目录不存在 */ }
}

async function inject(label) {
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      const bundle = prepareBundle({ directory, locale, packageDir: findClaudePackage() });
      const result = await runInjection({ manifestFile: bundle.manifestFile, runDir: bundle.runDir, log: (...a) => log('bridge', ...a) });
      const state = result.result?.state ?? result.result?.uiState ?? null;
      // 汇总 JSON 里没有 state 时，读桥接程序写的 result.json
      let finalState = state;
      if (!finalState) {
        try {
          const bridge = path.join(bundle.runDir, 'bridge');
          const files = fs.readdirSync(bridge, { recursive: true }).filter((f) => String(f).endsWith('result.json'));
          if (files.length) finalState = JSON.parse(fs.readFileSync(path.join(bridge, String(files.at(-1))), 'utf8')).state ?? null;
        } catch { /* 无报告 */ }
      }
      log('inject', label, `attempt=${attempt}`, `exit=${result.exitCode}`, `state=${finalState}`);
      if (finalState === 'Applied') { closeDevTools(); pruneRuntime(); return true; }
      closeDevTools();
    } catch (error) {
      log('inject-error', label, `attempt=${attempt}`, error.message);
    }
    await sleep(RETRY_DELAY_MS);
  }
  log('inject-gave-up', label);
  return false;
}

function acquireLock() {
  try {
    const old = Number(fs.readFileSync(lockFile, 'utf8'));
    if (old && old !== process.pid) { try { process.kill(old, 0); return false; } catch { /* 旧进程已不存在 */ } }
  } catch { /* 无锁文件 */ }
  fs.writeFileSync(lockFile, String(process.pid));
  return true;
}

async function main() {
  const pkg = findClaudePackage();
  if (!pkg) { log('fatal', '找不到 Claude 安装目录'); process.exit(1); }
  const exe = path.join(pkg, 'app', 'Claude.exe');
  if (argv.includes('--list')) { console.log(JSON.stringify({ exe, mains: listClaudeMains(exe), directory, locale }, null, 2)); return; }
  if (!acquireLock()) { log('exit', '已有另一个 autoload 在运行'); return; }
  process.on('exit', () => { try { if (Number(fs.readFileSync(lockFile, 'utf8')) === process.pid) fs.unlinkSync(lockFile); } catch { /* 忽略 */ } });
  log('start', { pid: process.pid, exe, locale });

  const handled = new Set();   // `${pid}@${started}`
  const first = listClaudeMains(exe);
  for (const m of first) if (Date.now() - Date.parse(m.started) > RECENT_MS) handled.add(`${m.pid}@${m.started}`);

  for (;;) {
    const mains = listClaudeMains(exe);
    const fresh = mains.filter((m) => !handled.has(`${m.pid}@${m.started}`));
    if (fresh.length) {
      const target = fresh.sort((a, b) => Date.parse(a.started) - Date.parse(b.started))[0];
      const key = `${target.pid}@${target.started}`;
      handled.add(key);
      const age = Date.now() - Date.parse(target.started);
      if (age < FIRST_DELAY_MS) await sleep(FIRST_DELAY_MS - age);
      // 等待期间可能已退出
      if (listClaudeMains(exe).some((m) => `${m.pid}@${m.started}` === key)) await inject(`pid=${target.pid}`);
      else log('skip', '目标进程已退出', key);
    }
    await sleep(POLL_MS);
  }
}

main().catch((error) => { log('fatal', error.stack ?? error.message); process.exit(1); });
