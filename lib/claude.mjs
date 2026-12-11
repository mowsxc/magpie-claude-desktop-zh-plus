import net from 'node:net';
import { execFile } from 'node:child_process';

// 与本机 Claude / 端口相关的小工具。全部异步，不阻塞宿主事件循环；非 Windows 下返回空结果。
const WIN = process.platform === 'win32';

export function ps(script, timeout = 30000) {
  if (!WIN) return Promise.resolve('');
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { encoding: 'utf8', windowsHide: true, timeout, maxBuffer: 4 * 1024 * 1024 },
      (_error, stdout) => resolve(String(stdout ?? '').trim()));
  });
}

// 返回 Claude 主进程（父进程不是 Claude.exe 的那个），限定为 exe 指定的那份可执行文件。
export async function listClaudeMains(exe) {
  const out = await ps(`$e='${String(exe).replace(/'/g, "''")}'; ` +
    `$all=@(Get-CimInstance Win32_Process -Filter "Name='Claude.exe'" | Where-Object { $_.ExecutablePath -eq $e }); ` +
    `$ids=@($all | ForEach-Object { $_.ProcessId }); ` +
    `$mains=@($all | Where-Object { $ids -notcontains $_.ParentProcessId } | ForEach-Object { [pscustomobject]@{ pid=$_.ProcessId; started=$_.CreationDate.ToUniversalTime().ToString('o') } }); ` +
    `ConvertTo-Json -Compress -InputObject $mains`);
  try { const value = JSON.parse(out || '[]'); return Array.isArray(value) ? value : [value]; } catch { return []; }
}

// 关闭桥接程序留下的 DevTools 窗口：不影响已生效的汉化；下次注入前其输入框必须为空，否则会报 ConsolePromptNotEmpty。
export async function closeDevTools() {
  await ps(`Add-Type -Namespace W -Name N -MemberDefinition '[DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc p, IntPtr l); public delegate bool EnumWindowsProc(IntPtr h, IntPtr l); [DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, System.Text.StringBuilder s, int n); [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h); [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);'; ` +
    `$cb=[W.N+EnumWindowsProc]{ param($h,$l) if ([W.N]::IsWindowVisible($h)) { $sb=New-Object System.Text.StringBuilder 512; [void][W.N]::GetWindowText($h,$sb,512); if ($sb.ToString() -like 'Developer Tools - app://localhost*') { [void][W.N]::PostMessage($h,0x10,[IntPtr]::Zero,[IntPtr]::Zero) } } return $true }; ` +
    `[void][W.N]::EnumWindows($cb,[IntPtr]::Zero)`, 15000);
}

// 谁在监听这个本机端口：{ pid, name, cmd } 或 null。
export async function portOwner(port) {
  const n = Number(port);
  if (!Number.isInteger(n) || n < 1 || n > 65535) return null;
  const out = await ps(`$c=Get-NetTCPConnection -LocalPort ${n} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1; ` +
    `if ($c) { $p=Get-CimInstance Win32_Process -Filter ("ProcessId=" + $c.OwningProcess); ` +
    `ConvertTo-Json -Compress -InputObject ([pscustomobject]@{ pid=$c.OwningProcess; name=$p.Name; cmd=$p.CommandLine }) }`, 15000);
  try { return out ? JSON.parse(out.split('\n').filter((line) => line.startsWith('{')).at(-1) ?? 'null') : null; } catch { return null; }
}

// 目标地址的端口能否连上（只做 TCP 连接，不发请求）。
export function tcpReachable(url, timeout = 1500) {
  return new Promise((resolve) => {
    let target;
    try { target = new URL(url); } catch { return resolve(false); }
    const socket = net.connect({ host: target.hostname, port: Number(target.port || 80) });
    const done = (ok) => { socket.destroy(); resolve(ok); };
    socket.setTimeout(timeout, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

// 从 from 开始往后找一个能监听的本机端口（最多试 30 个），跳过 skip；找不到返回 null。
export async function freePort(host, from, skip) {
  const tryPort = (port) => new Promise((resolve) => {
    const probe = net.createServer();
    probe.once('error', () => resolve(false));
    probe.listen(port, host, () => probe.close(() => resolve(true)));
  });
  for (let port = from; port < from + 30 && port <= 65535; port += 1) {
    if (String(port) === String(skip)) continue;
    if (await tryPort(port)) return port;
  }
  return null;
}
