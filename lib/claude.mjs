import { execFile } from 'node:child_process';

const WIN = process.platform === 'win32';

export function ps(script, timeout = 30000) {
  if (!WIN) return Promise.resolve('');
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { encoding: 'utf8', windowsHide: true, timeout, maxBuffer: 4 * 1024 * 1024 },
      (_error, stdout) => resolve(String(stdout ?? '').trim()));
  });
}

export async function listClaudeMains(exe) {
  const out = await ps(`$e='${String(exe).replace(/'/g, "''")}'; ` +
    `$all=@(Get-CimInstance Win32_Process -Filter "Name='Claude.exe'" | Where-Object { $_.ExecutablePath -eq $e }); ` +
    `$ids=@($all | ForEach-Object { $_.ProcessId }); ` +
    `$mains=@($all | Where-Object { $ids -notcontains $_.ParentProcessId } | ForEach-Object { [pscustomobject]@{ pid=$_.ProcessId; started=$_.CreationDate.ToUniversalTime().ToString('o') } }); ` +
    `ConvertTo-Json -Compress -InputObject $mains`);
  try { const value = JSON.parse(out || '[]'); return Array.isArray(value) ? value : [value]; } catch { return []; }
}

export async function closeDevTools() {
  await ps(`Add-Type -Namespace W -Name N -MemberDefinition '[DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc p, IntPtr l); public delegate bool EnumWindowsProc(IntPtr h, IntPtr l); [DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, System.Text.StringBuilder s, int n); [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h); [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);'; ` +
    `$cb=[W.N+EnumWindowsProc]{ param($h,$l) if ([W.N]::IsWindowVisible($h)) { $sb=New-Object System.Text.StringBuilder 512; [void][W.N]::GetWindowText($h,$sb,512); if ($sb.ToString() -like 'Developer Tools - app://localhost*') { [void][W.N]::PostMessage($h,0x10,[IntPtr]::Zero,[IntPtr]::Zero) } } return $true }; ` +
    `[void][W.N]::EnumWindows($cb,[IntPtr]::Zero)`, 15000);
}
