param([string]$Executable = '')
$ErrorActionPreference = 'SilentlyContinue'
if (-not ('ClaudeProcessProbe' -as [type])) {
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class ClaudeProcessProbe {
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern bool QueryFullProcessImageName(IntPtr process, uint flags, StringBuilder name, ref int size);
  [DllImport("advapi32.dll", SetLastError=true)] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
  [DllImport("advapi32.dll", SetLastError=true)] static extern bool GetTokenInformation(IntPtr token, int infoClass, IntPtr info, int length, out int returnLength);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  public static string ImagePath(int pid) {
    if (pid <= 0) return null;
    IntPtr process = OpenProcess(0x1000, false, pid);
    if (process == IntPtr.Zero) return null;
    try { var name = new StringBuilder(1024); int length = name.Capacity; return QueryFullProcessImageName(process, 0, name, ref length) ? name.ToString() : null; }
    finally { CloseHandle(process); }
  }
  public static int Elevated(int pid) {
    if (pid <= 0) return -1;
    IntPtr process = OpenProcess(0x1000, false, pid);
    if (process == IntPtr.Zero) return -1;
    try {
      IntPtr token;
      if (!OpenProcessToken(process, 8, out token)) return -1;
      try {
        int length = 0; GetTokenInformation(token, 20, IntPtr.Zero, 0, out length);
        if (length <= 0) return -1;
        IntPtr buffer = Marshal.AllocHGlobal(length);
        try { if (!GetTokenInformation(token, 20, buffer, length, out length)) return -1; return Marshal.ReadInt32(buffer) != 0 ? 1 : 0; }
        finally { Marshal.FreeHGlobal(buffer); }
      } finally { CloseHandle(token); }
    } finally { CloseHandle(process); }
  }
}
'@
}
$parents = @{}
foreach ($row in @(Get-CimInstance Win32_Process -Filter "Name='Claude.exe'")) {
  if ($null -ne $row.ProcessId) { $parents[[int]$row.ProcessId] = [int]$row.ParentProcessId }
}
$out = @()
foreach ($p in @(Get-Process -Name Claude -ErrorAction SilentlyContinue)) {
  try {
    $imagePath = $p.Path
    if ([string]::IsNullOrEmpty($imagePath)) { $imagePath = [ClaudeProcessProbe]::ImagePath($p.Id) }
    if ([string]::IsNullOrEmpty($imagePath)) { continue }
    if ($Executable -and -not [string]::Equals($imagePath, $Executable, [StringComparison]::OrdinalIgnoreCase)) { continue }
    $parent = 0
    if ($parents.ContainsKey($p.Id)) { $parent = $parents[$p.Id] }
    $started = ''
    try { $started = $p.StartTime.ToUniversalTime().ToString('o') } catch { }
    $out += [pscustomobject]@{
      pid = $p.Id
      path = $imagePath
      started = $started
      parent = $parent
      elevated = ([ClaudeProcessProbe]::Elevated($p.Id) -eq 1)
    }
  } catch { }
}
ConvertTo-Json -Compress -InputObject @($out)
