import { execFile, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const WIN = process.platform === 'win32';
const PROCESS_SCRIPT = fileURLToPath(new URL('../scripts/claude-processes.ps1', import.meta.url));
const PROCESS_ARGS = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', PROCESS_SCRIPT];

function normalizeProcessList(raw) {
  let value;
  try { value = JSON.parse(String(raw ?? '').trim() || '[]'); } catch { return []; }
  const list = Array.isArray(value) ? value : value ? [value] : [];
  return list.filter((entry) => entry && Number.isInteger(entry.pid) && typeof entry.path === 'string' && entry.path);
}

// 高完整性级别（管理员启动）的同用户 Claude 进程：.Path / WMI ExecutablePath 为空，
// 由 scripts/claude-processes.ps1 用 QueryFullProcessImageName 补齐路径。
export function listClaudeProcessesSync(timeout = 15000) {
  if (!WIN) return [];
  try {
    const out = execFileSync('powershell.exe', PROCESS_ARGS, { encoding: 'utf8', windowsHide: true, timeout, maxBuffer: 4 * 1024 * 1024 });
    return normalizeProcessList(out);
  } catch { return []; }
}

export function listClaudeProcesses(timeout = 15000) {
  if (!WIN) return Promise.resolve([]);
  return new Promise((resolve) => {
    execFile('powershell.exe', PROCESS_ARGS,
      { encoding: 'utf8', windowsHide: true, timeout, maxBuffer: 4 * 1024 * 1024 },
      (_error, stdout) => resolve(normalizeProcessList(stdout)));
  });
}

export function ps(script, timeout = 30000) {
  if (!WIN) return Promise.resolve('');
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { encoding: 'utf8', windowsHide: true, timeout, maxBuffer: 4 * 1024 * 1024 },
      (_error, stdout) => resolve(String(stdout ?? '').trim()));
  });
}

export async function listClaudeMains(exe) {
  const target = String(exe ?? '').toLowerCase().replaceAll('/', '\\');
  const processes = await listClaudeProcesses();
  const matched = processes.filter((entry) => entry.path.toLowerCase().replaceAll('/', '\\') === target);
  const ids = new Set(matched.map((entry) => entry.pid));
  return matched
    .filter((entry) => !ids.has(Number(entry.parent)))
    .map((entry) => ({ pid: entry.pid, started: entry.started }));
}

export async function closeDevTools() {
  await ps(`Add-Type -Namespace W -Name N -MemberDefinition '[DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc p, IntPtr l); public delegate bool EnumWindowsProc(IntPtr h, IntPtr l); [DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, System.Text.StringBuilder s, int n); [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h); [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);'; ` +
    `$cb=[W.N+EnumWindowsProc]{ param($h,$l) if ([W.N]::IsWindowVisible($h)) { $sb=New-Object System.Text.StringBuilder 512; [void][W.N]::GetWindowText($h,$sb,512); if ($sb.ToString() -like 'Developer Tools - app://localhost*') { [void][W.N]::PostMessage($h,0x10,[IntPtr]::Zero,[IntPtr]::Zero) } } return $true }; ` +
    `[void][W.N]::EnumWindows($cb,[IntPtr]::Zero)`, 15000);
}
