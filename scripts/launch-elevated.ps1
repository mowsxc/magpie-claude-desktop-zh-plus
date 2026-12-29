param([Parameter(Mandatory=$true)][string]$RequestFile)
$ErrorActionPreference = 'Stop'
$request = Get-Content -LiteralPath $RequestFile -Raw | ConvertFrom-Json
$stateFile = [string]$request.stateFile
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
function Write-LaunchState([string]$line) {
  if ($stateFile) { try { [IO.File]::AppendAllText($stateFile, $line + "`n", $utf8NoBom) } catch { } }
}
function Quote-ProcessArgument([string]$value) {
  if ($value -eq '') { return '""' }
  if ($value -notmatch '[\s"]') { return $value }
  return '"' + ($value -replace '(\\*)"', '$1$1\"' -replace '(\\+)$', '$1$1') + '"'
}
try {
  $line = (@($request.argList) | ForEach-Object { Quote-ProcessArgument ([string]$_) }) -join ' '
  $launchExe = if ($request.executable) { [string]$request.executable } else { Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe' }
  $start = @{
    FilePath = $launchExe
    ArgumentList = $line
    Verb = 'RunAs'
    PassThru = $true
    WindowStyle = 'Hidden'
  }
  if ($request.workingDirectory) { $start.WorkingDirectory = [string]$request.workingDirectory }
  $process = Start-Process @start
  [IO.File]::WriteAllText([string]$request.pidFile, [string]$process.Id, $utf8NoBom)
  exit 0
} catch {
  $message = $_.Exception.Message
  $payload = @{ state = 'ElevationDenied'; errorKind = 'ElevationDenied'; error = $message; scriptSubmitted = $false; applicationPid = 0; applicationStartTicks = '0' } | ConvertTo-Json -Compress
  Write-LaunchState $payload
  exit 2
}
