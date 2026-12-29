param(
  [Parameter(Mandatory=$true)][string]$Manifest,
  [switch]$ApplyOnce,
  [switch]$Watch,
  [switch]$ActivateClaude,
  [ValidateRange(0,2592000)][int]$WatchSeconds=300,
  [int]$HostProcessId=0,
  [string]$BuildDirectory,
  [int]$ParentProcessId,
  [string]$ParentExecutable,
  [datetime]$ParentStartedBefore,
  [string]$RegistryFile,
  [string]$RegistrySha256,
  [string]$PreferenceFile,
  [string]$PreferenceHash,
  [string]$StopFile,
  [string]$SetupProfileDirectory,
  [string]$SetupStateDirectory,
  [string]$SetupNodeExecutable,
  [string]$SetupCliPath,
  [ValidateRange(0,3155378975999999999)][long]$SkipClaudeStartedThrough=0,
  [string]$StateFile,
  [switch]$ElevatedChild,
  [string]$ResultFile
)
$ErrorActionPreference='Stop'
$script:utf8NoBom=New-Object System.Text.UTF8Encoding($false)
$script:stateFile=if ($StateFile) { [IO.Path]::GetFullPath($StateFile) } else { $null }
function Write-State($value) {
  $json=if ($value -is [string]) { $value } else { $value | ConvertTo-Json -Compress -Depth 6 }
  Write-Output $json
  if ($script:stateFile) { try { [IO.File]::AppendAllText($script:stateFile,$json+"`n",$script:utf8NoBom) } catch { } }
}
function Quote-ProcessArgument([string]$value) {
  if ($value -eq '') { return '""' }
  if ($value -notmatch '[\s"]') { return $value }
  return '"' + ($value -replace '(\\*)"', '$1$1\"' -replace '(\\+)$', '$1$1') + '"'
}
if ($ApplyOnce -and $Watch) { throw 'Choose ApplyOnce or Watch.' }
if ($ActivateClaude -and !($ApplyOnce -or $Watch)) { throw 'ActivateClaude requires ApplyOnce or Watch.' }
if ($SkipClaudeStartedThrough -and !$Watch) { throw 'SkipClaudeStartedThrough requires Watch.' }
if ($HostProcessId -and !$Watch) { throw 'HostProcessId requires Watch.' }
if ($ElevatedChild -and !$ApplyOnce) { throw 'ElevatedChild requires ApplyOnce.' }
if ($ResultFile -and !$ElevatedChild) { throw 'ResultFile requires ElevatedChild.' }
if (($PreferenceFile -or $PreferenceHash) -and (!$Watch -or !$ParentProcessId -or !$PreferenceFile -or $PreferenceHash -notmatch '^(missing|[a-f0-9]{64})$')) { throw 'Invalid preference binding.' }
if (($SetupProfileDirectory -or $SetupStateDirectory -or $SetupNodeExecutable -or $SetupCliPath) -and (!$Watch -or !$SetupProfileDirectory -or !$SetupStateDirectory -or !$SetupNodeExecutable -or !$SetupCliPath)) { throw 'First-launch setup requires a complete CLI/profile binding and Watch.' }
if (($ParentProcessId -or $ParentExecutable -or $RegistryFile -or $RegistrySha256) -and (!$Watch -or !$ParentProcessId -or !$ParentExecutable -or !$RegistryFile -or $RegistrySha256 -notmatch '^[a-f0-9]{64}$' -or $ParentStartedBefore -eq [datetime]::MinValue)) { throw 'Parent-bound watch requires a complete owner and registry identity.' }
$repo=Split-Path -Parent $PSScriptRoot
$manifestPath=(Resolve-Path -LiteralPath $Manifest).Path
$bundle=Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
if ($bundle.version -notin @(1,2) -or $bundle.locale -notin @('zh-Hans','zh-Hant') -or $bundle.payloadSha256 -notmatch '^[a-f0-9]{64}$' -or $bundle.successMarker -notmatch '^CLAUDE_ZH_APPLIED_[a-f0-9]{32}$') { throw 'Unsupported runtime bundle.' }
function Get-RuntimeHash([string]$File) {
  # 参数绑定阶段对 $null 会抛 ParameterBindingValidationException；显式归一化。
  $File=[string]$File
  if ([string]::IsNullOrEmpty($File)) { throw 'Get-RuntimeHash: empty file path.' }
  $stream=[IO.File]::OpenRead($File); $hasher=[Security.Cryptography.SHA256]::Create()
  try { return [BitConverter]::ToString($hasher.ComputeHash($stream)).Replace('-','').ToLowerInvariant() }
  finally { $stream.Dispose(); $hasher.Dispose() }
}
if ((Get-RuntimeHash $bundle.payload) -ne $bundle.payloadSha256) { throw 'Runtime payload hash mismatch.' }
if ($bundle.version -eq 2 -and ($bundle.catalogSha256 -notmatch '^[a-f0-9]{64}$' -or (Get-RuntimeHash $bundle.catalogFile) -ne $bundle.catalogSha256)) { throw 'Runtime catalog hash mismatch.' }
$parentStartedTicks=0
if ($ParentProcessId) {
  $parent=Get-Process -Id $ParentProcessId -ErrorAction Stop
  if (![string]::Equals([IO.Path]::GetFullPath($parent.Path),[IO.Path]::GetFullPath($ParentExecutable),[StringComparison]::OrdinalIgnoreCase) -or $parent.StartTime.ToUniversalTime() -gt $ParentStartedBefore.ToUniversalTime()) { throw 'Plugin host identity changed before watcher startup.' }
  $parentStartedTicks=$parent.StartTime.ToUniversalTime().Ticks
  if ($RegistryFile -and (Get-Item -LiteralPath $RegistryFile).LastWriteTimeUtc -gt $parent.StartTime.ToUniversalTime()) { throw 'A retired plugin host cannot start a watcher for newer options.' }
}
$hostStartTicks=0
if ($HostProcessId) { $hostStartTicks=(Get-Process -Id $HostProcessId -ErrorAction Stop).StartTime.ToUniversalTime().Ticks }
function Test-Owner {
  if ($HostProcessId) {
    try { if ([Diagnostics.Process]::GetProcessById($HostProcessId).StartTime.ToUniversalTime().Ticks -ne $hostStartTicks) { return $false } } catch { return $false }
  }
  if (!$ParentProcessId) { return $true }
  try {
    if ($PreferenceFile) {
      $hash=if (Test-Path -LiteralPath $PreferenceFile) { Get-RuntimeHash $PreferenceFile } else { 'missing' }
      if ($hash -ne $PreferenceHash) { return $false }
    }
    $parent=[Diagnostics.Process]::GetProcessById($ParentProcessId)
    return $parent.StartTime.ToUniversalTime().Ticks -eq $parentStartedTicks -and [string]::Equals([IO.Path]::GetFullPath($parent.Path),[IO.Path]::GetFullPath($ParentExecutable),[StringComparison]::OrdinalIgnoreCase) -and (Get-RuntimeHash $RegistryFile) -eq $RegistrySha256
  } catch { return $false }
}
if (!(Test-Owner)) { throw 'Plugin options changed before watcher startup.' }
$mutex=$null
$owned=$false
try {
  if ($Watch) {
    $identity=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $sha=[Security.Cryptography.SHA256]::Create()
    try { $name=[BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($identity+'|'+$bundle.sourceExecutable.ToLowerInvariant()))).Replace('-','') }
    finally { $sha.Dispose() }
    $mutex=[Threading.Mutex]::new($false,('Local\Claude3pZhRuntime-'+$name))
    $lockDeadline=(Get-Date).AddSeconds(6)
    do {
      try { $owned=$mutex.WaitOne(100) } catch [Threading.AbandonedMutexException] { $owned=$true }
    } while (!$owned -and ($ParentProcessId -or $HostProcessId) -and (Test-Owner) -and (Get-Date) -lt $lockDeadline)
    if (!$owned) { throw 'A runtime localization watcher already owns this application.' }
    if (!(Test-Owner)) { throw 'Plugin options changed before adapter compilation.' }
  }
  if (!$BuildDirectory) { $BuildDirectory=Join-Path $repo '.handoff/runtime-console-bridge' }
  [void][IO.Directory]::CreateDirectory($BuildDirectory)
  $buildRun=Join-Path $BuildDirectory ([guid]::NewGuid().ToString('N'))
  [void][IO.Directory]::CreateDirectory($buildRun)
  $source=Join-Path $buildRun 'RuntimeConsoleBridge.cs'
  [IO.File]::WriteAllBytes($source,[IO.File]::ReadAllBytes((Join-Path $repo 'integrations/windows-runtime/RuntimeConsoleBridge.cs')))
  $sourceHash=Get-RuntimeHash $source
  $native=Join-Path $buildRun 'RuntimeConsoleBridge.exe'
  # 按源码哈希缓存编译产物：源码不变时跳过 csc，缩短每次看守启动开销。
  $cacheExe=Join-Path $BuildDirectory ("bridge-"+$sourceHash+".exe")
  if (Test-Path -LiteralPath $cacheExe) {
    [IO.File]::Copy($cacheExe,$native,$true)
  } else {
    $compiler=Join-Path $env:WINDIR 'Microsoft.NET/Framework64/v4.0.30319/csc.exe'
    $gac=Join-Path $env:WINDIR 'Microsoft.NET/assembly/GAC_MSIL'
    $references=@('UIAutomationClient','UIAutomationTypes','WindowsBase') | ForEach-Object {
      $found=@([IO.Directory]::GetFiles((Join-Path $gac $_),($_.ToString()+'.dll'),[IO.SearchOption]::AllDirectories))
      if ($found.Count -ne 1) { throw 'Windows UI Automation reference is missing or ambiguous.' }
      '/reference:'+$found[0]
    }
    & $compiler /nologo /target:exe /platform:x64 /codepage:65001 ('/out:'+$native) @references $source
    if ($LASTEXITCODE -ne 0) { throw 'Runtime console adapter compilation failed.' }
    try { [IO.File]::Copy($native,$cacheExe,$true) } catch { }
  }
  $selfTest=(& $native --self-test $PID | ConvertFrom-Json)
  if ($LASTEXITCODE -ne 0 -or $selfTest.state -ne 'SelfTestPassed') { throw 'Runtime adapter self-test failed.' }
  [void][Reflection.Assembly]::LoadFrom($native)
  $report=@{ startedAt=(Get-Date).ToString('o'); compiled=$true; adapterSourceSha256=$sourceHash; selfTest=$selfTest; mode='BuildOnly'; events=@(); stopFile=$(if ($StopFile) {[IO.Path]::GetFullPath($StopFile)} else {Join-Path $buildRun 'stop'}); parentBound=[bool]$ParentProcessId }
  $reportFile=Join-Path $buildRun 'result.json'
  function Save-Report { $report | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $reportFile -Encoding UTF8 }
  function Clear-SetupNotice {
    if ($script:setupIcon -and (Get-Date) -ge $script:setupNoticeUntil) { $script:setupIcon.Dispose(); $script:setupIcon=$null }
  }
  function Show-SetupNotice([bool]$Ready) {
    try {
      Add-Type -AssemblyName System.Windows.Forms
      Add-Type -AssemblyName System.Drawing
      if ($script:setupIcon) { $script:setupIcon.Dispose() }
      $script:setupIcon=New-Object System.Windows.Forms.NotifyIcon
      $script:setupIcon.Icon=[System.Drawing.SystemIcons]::Information
      $script:setupIcon.BalloonTipTitle=('"Claude \u4e2d\u6587"' | ConvertFrom-Json)
      $script:setupIcon.Text=$script:setupIcon.BalloonTipTitle
      $script:setupIcon.BalloonTipText=if ($Ready) { ('"\u4e2d\u6587\u5df2\u51c6\u5907\u597d\uff0c\u4ece\u539f\u6765\u7684\u5165\u53e3\u6253\u5f00 Claude \u5373\u53ef\u3002"' | ConvertFrom-Json) } else { ('"\u8bf7\u901a\u8fc7 Claude \u7684\u201c\u6587\u4ef6 \u2192 \u9000\u51fa\u201d\u6b63\u5e38\u9000\u51fa\uff0c\u7b49\u5f85\u4e2d\u6587\u51c6\u5907\u5b8c\u6210\u3002"' | ConvertFrom-Json) }
      $script:setupIcon.Visible=$true
      $script:setupIcon.ShowBalloonTip(6000)
      $script:setupNoticeUntil=(Get-Date).AddSeconds(8)
    } catch { # Notifications are optional; never change Windows notification settings.
      if ($script:setupIcon) { $script:setupIcon.Dispose(); $script:setupIcon=$null }
    }
  }
  function Test-WatchTarget([int]$watchPid,[long]$watchStart) {
    try { return [Diagnostics.Process]::GetProcessById($watchPid).StartTime.ToUniversalTime().Ticks -eq $watchStart }
    catch { return $false }
  }
  function Invoke-NativeAdapter([string]$exe,[string[]]$arguments,[int]$timeoutMs,[int]$watchPid=0,[long]$watchStart=0) {
    $psi=New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName=$exe
    $psi.Arguments=($arguments | ForEach-Object { if ($_ -match '[ "]' -or $_ -eq '') { '"'+$_+'"' } else { $_ } }) -join ' '
    $psi.UseShellExecute=$false
    $psi.CreateNoWindow=$true
    $psi.RedirectStandardOutput=$true
    $psi.RedirectStandardError=$true
    $proc=[System.Diagnostics.Process]::Start($psi)
    try {
      $outTask=$proc.StandardOutput.ReadToEndAsync()
      $errTask=$proc.StandardError.ReadToEndAsync()
      $clock=[System.Diagnostics.Stopwatch]::StartNew()
      $cancelled=$null
      while (!$proc.HasExited) {
        if ($Watch -and ((Test-Path -LiteralPath $report.stopFile) -or !(Test-Owner))) { $cancelled='OwnerChanged'; break }
        if ($watchPid -and !(Test-WatchTarget $watchPid $watchStart)) { $cancelled='ApplicationExited'; break }
        $remaining=$timeoutMs-$clock.ElapsedMilliseconds
        if ($remaining -le 0) { $cancelled='AdapterTimeout'; break }
        if ($proc.WaitForExit([int][Math]::Min($remaining,250))) { break }
      }
      if ($cancelled) {
        try { $proc.Kill() } catch { }
        $exited=$proc.WaitForExit(5000)
        $submitted=$false
        if ($errTask.Wait(2000)) { $submitted=$errTask.Result.Contains('CLAUDE_ZH_SUBMITTING') }
        return [pscustomobject]@{ state=$cancelled; errorKind=$cancelled; applicationPid=$watchPid; applicationStartTicks=$watchStart; scriptSubmitted=$submitted }
      }
      if (!$outTask.Wait(1000)) { return [pscustomobject]@{ state='AdapterError'; errorKind='AdapterOutputIncomplete'; applicationPid=$watchPid; applicationStartTicks=$watchStart } }
      $raw=$outTask.Result
      if ([string]::IsNullOrWhiteSpace($raw)) { return [pscustomobject]@{ state='AdapterError'; errorKind='EmptyAdapterOutput'; applicationPid=$watchPid; applicationStartTicks=$watchStart } }
      try { return ($raw | ConvertFrom-Json) } catch { return [pscustomobject]@{ state='AdapterError'; errorKind='InvalidAdapterOutput'; applicationPid=$watchPid; applicationStartTicks=$watchStart } }
    } finally {
      $proc.Dispose()
    }
  }
  function Get-WatchWindowKind([long]$window,$candidate) {
    $arguments=@('--classify-window',$bundle.sourceExecutable,$candidate.pid.ToString(),$candidate.ticks.ToString(),$window.ToString(),$candidate.main.ToString())
    $result=Invoke-NativeAdapter $native $arguments 2000 $candidate.pid $candidate.ticks
    if ($result.state -eq 'WindowClassified') { return $result.kind }
  }
  function Invoke-Adapter([int]$watchPid=0,[long]$watchStart=0,[long]$window=0,[string]$kind) {
    $adapterArgs=@($bundle.sourceExecutable,$bundle.payload,$bundle.payloadSha256,$bundle.successMarker,'15000')
    if ($bundle.version -eq 2) { $adapterArgs+=@($bundle.catalogFile,$bundle.catalogSha256) }
    if ($ParentProcessId) { $adapterArgs+=@('--parent',$ParentProcessId.ToString(),$parentStartedTicks.ToString(),$ParentExecutable,'--registry',$RegistryFile,$RegistrySha256) }
    if ($watchPid) { $adapterArgs+=@('--watch-target',$watchPid.ToString(),$watchStart.ToString()) }
    if ($window) { $adapterArgs+=@('--watch-window',$window.ToString(),$kind) }
    if ($ActivateClaude) { $adapterArgs+=@('--activate-claude') }
    # Frontend focus, DevTools discovery and acknowledgement have independent
    # 15-second budgets. Allow time for the catalog picker and readback too.
    $result=Invoke-NativeAdapter $native $adapterArgs 90000 $watchPid $watchStart
    $event=@{ time=(Get-Date).ToString('o'); state=$result.state; applicationPid=$result.applicationPid; applicationStartTicks=$result.applicationStartTicks }
    if ($window) { $event.windowHandle=$window.ToString(); $event.windowKind=$kind }
    foreach ($count in @('uiNodes','tabItems','editInputs','consoleLabels','promptValueLength','writtenValueLength','filenameCandidates','openCandidates','observedForegroundPid','promptProcessId','focusedProcessId','pickerForegroundPid','pickerOwnerPid','pickerZeroForegroundSamples','pickerIdentityBits','pickerVisibilityWaits')) {
      if ($null -ne $result.$count) { $event[$count]=[int]$result.$count }
    }
    foreach ($field in @('promptReadOnly','promptValueShape','resumedOwnPayload','catalogDialogState','focusStage','foregroundIsDevTools','promptHasFocus','activationRequested','foregroundKind','focusedNameIsPrompt','pickerWindowClass','pickerForegroundKind','scriptSubmitted','errorKind','devToolsOpenMethod')) {
      if ($null -ne $result.$field) { $event[$field]=$result.$field }
    }
    $report.events+=@($event)
    $report.state=$result.state
    $report.errorKind=$result.errorKind
    $report.scriptSubmitted=[bool]$result.scriptSubmitted
    $report.applicationPid=$result.applicationPid
    Save-Report
    return $result
  }
  if ($ApplyOnce) {
    $report.mode='ApplyOnce'
    $result=$null
    if (-not $ElevatedChild) {
      $selfElevated=([RuntimeConsoleBridge]::ProcessElevated($PID) -eq 1)
      if (-not $selfElevated) {
        $targets=@()
        foreach ($p in @(Get-Process -Name Claude -ErrorAction SilentlyContinue)) {
          try {
            $ip=$p.Path
            if ([string]::IsNullOrEmpty($ip)) { $ip=[RuntimeConsoleBridge]::ProcessImagePath($p.Id) }
            if ([string]::IsNullOrEmpty($ip) -or -not [string]::Equals([string]$ip,$bundle.sourceExecutable,[StringComparison]::OrdinalIgnoreCase)) { continue }
            $wh=[long]$p.MainWindowHandle
            if ($wh -eq 0) { $wh=[RuntimeConsoleBridge]::VisibleWindowHandle($p.Id) }
            if ($wh -ne 0) { $targets+=@{ pid=$p.Id; elevated=([RuntimeConsoleBridge]::ProcessElevated($p.Id) -eq 1) } }
          } catch { }
        }
        if ($targets.Count -ge 1 -and @($targets | Where-Object { $_.elevated }).Count -gt 0) {
          $childResult=Join-Path $buildRun 'elevated-result.json'
          $childArgs=@('-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',$PSCommandPath,'-Manifest',$manifestPath,'-ApplyOnce','-ActivateClaude','-BuildDirectory',$BuildDirectory,'-ElevatedChild','-ResultFile',$childResult)
          if ($ParentProcessId) { $childArgs+=@('-ParentProcessId',$ParentProcessId.ToString(),'-ParentExecutable',$ParentExecutable,'-ParentStartedBefore',$ParentStartedBefore.ToString('o'),'-RegistryFile',$RegistryFile,'-RegistrySha256',$RegistrySha256) }
          if ($StopFile) { $childArgs+=@('-StopFile',$StopFile) }
          $child=$null
          try {
            $line=($childArgs | ForEach-Object { Quote-ProcessArgument ([string]$_) }) -join ' '
            $child=Start-Process -FilePath (Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe') -ArgumentList $line -Verb RunAs -PassThru -WindowStyle Hidden
          } catch {
            $result=[pscustomobject]@{ state='ElevationDenied'; errorKind='ElevationDenied'; scriptSubmitted=$false; applicationPid=$targets[0].pid; applicationStartTicks='0'; error=$_.Exception.Message }
          }
          if ($null -ne $child) {
            $childDeadline=(Get-Date).AddSeconds(160)
            while (-not $child.HasExited -and (Get-Date) -lt $childDeadline) { Start-Sleep -Milliseconds 250 }
            if (-not $child.HasExited) { try { $child.Kill() } catch { } }
            if (Test-Path -LiteralPath $childResult) {
              try { $result=(Get-Content -LiteralPath $childResult -Raw) | ConvertFrom-Json } catch { $result=$null }
            }
            if ($null -eq $result) { $result=[pscustomobject]@{ state='AdapterError'; errorKind='ElevatedNoResult'; scriptSubmitted=$false; applicationPid=$targets[0].pid; applicationStartTicks='0' } }
          }
        }
      }
    }
    if ($null -eq $result) {
      $result=Invoke-Adapter
      if ($ElevatedChild -and $ResultFile) {
        try { [IO.File]::WriteAllText([IO.Path]::GetFullPath($ResultFile),($result | ConvertTo-Json -Compress),$script:utf8NoBom) } catch { }
      }
    }
    $report.state=$result.state
    $report.errorKind=$result.errorKind
    $report.scriptSubmitted=[bool]$result.scriptSubmitted
    if ($result.applicationPid) { $report.applicationPid=$result.applicationPid }
    Save-Report
    Write-State $result
  } elseif ($Watch) {
    $report.mode='Watch'
    $setupReady=$true
    if ($SetupProfileDirectory) {
      $setupDeadline=if ($ParentProcessId) {[datetime]::MaxValue} else {(Get-Date).AddSeconds($WatchSeconds)}
      $ownerFile=Join-Path $buildRun 'setup-owner.json'
      if ($ParentProcessId) {
        @{pid=$ParentProcessId;startedTicks=$parentStartedTicks.ToString();executable=$ParentExecutable;registryFile=$RegistryFile;registrySha256=$RegistrySha256;stopFile=$report.stopFile} | ConvertTo-Json | Set-Content -LiteralPath $ownerFile -Encoding UTF8
      }
      $setupStatus=& $SetupNodeExecutable $SetupCliPath runtime-setup-status --profile-dir $SetupProfileDirectory
      if ($LASTEXITCODE -ne 0) { throw 'Cannot read original runtime setup status.' }
      $setup=$setupStatus | ConvertFrom-Json
      $announced=$false
      while ($setup.state -ne 'RuntimeSetupReady' -and (Get-Date) -lt $setupDeadline) {
        Clear-SetupNotice
        if (!(Test-Owner) -or (Test-Path -LiteralPath $report.stopFile)) { break }
        if (@(Get-Process -Name Claude -ErrorAction SilentlyContinue).Count -ne 0) {
          if (!$announced) {
            $report.setup=@{state='WaitingForNormalExit';changed=$false}; Save-Report
            Write-State $report.setup; $announced=$true
            Show-SetupNotice $false
          }
          Start-Sleep -Seconds 1; continue
        }
        # Require two stopped observations; never close a window or alter data
        # while the original process or any Claude helper is still alive.
        Start-Sleep -Seconds 1
        if (@(Get-Process -Name Claude -ErrorAction SilentlyContinue).Count -ne 0) { continue }
        if (!(Test-Owner) -or (Test-Path -LiteralPath $report.stopFile)) { break }
        $setupArgs=@($SetupCliPath,'runtime-setup','--profile-dir',$SetupProfileDirectory,'--state-dir',$SetupStateDirectory)
        if ($ParentProcessId) { $setupArgs+=@('--runtime-owner',$ownerFile) }
        $setupOutput=& $SetupNodeExecutable @setupArgs
        if ($LASTEXITCODE -ne 0) { throw 'First-launch setup failed; original application was not launched.' }
        $setup=$setupOutput | ConvertFrom-Json
      }
      if ($setup.state -eq 'RuntimeSetupReady') {
        if ($setup.changed -eq $true) { Show-SetupNotice $true }
        $report.setup=$setup; Save-Report
        Write-State $setup
      }
      $setupReady=$setup.state -eq 'RuntimeSetupReady'
    }
    $seen=[Collections.Generic.HashSet[string]]::new()
    $timedOut=[Collections.Generic.HashSet[string]]::new()
    $appliedAt=@{}
    $failedAt=@{}
    $unknownAt=@{}
    $observedProcess=$null
    [void][Reflection.Assembly]::LoadFrom($native)
    $selfElevated=([RuntimeConsoleBridge]::ProcessElevated($PID) -eq 1)
    $before=0
    if ($ParentProcessId) {
      if ($RegistryFile) { $before=(Get-Item -LiteralPath $RegistryFile).LastWriteTimeUtc.Ticks }
    }
    if ($SkipClaudeStartedThrough -gt 0) { $report.skipClaudeStartedThrough=$SkipClaudeStartedThrough.ToString() }
    $deadline=if ($ParentProcessId -or $HostProcessId) {[datetime]::MaxValue} else {(Get-Date).AddSeconds($WatchSeconds)}
    $suspended=$false
    Save-Report
    if ($setupReady -and (Test-Owner) -and !(Test-Path -LiteralPath $report.stopFile)) { Write-Output ('Watching original Claude'+$(if ($ParentProcessId -or $HostProcessId) {' while plugin host and options are current.'} else {' for '+$WatchSeconds+' seconds.'})+' Stop file: '+$report.stopFile) }
    while ($setupReady -and !$suspended -and (Get-Date) -lt $deadline -and !(Test-Path -LiteralPath $report.stopFile) -and (Test-Owner)) {
      Clear-SetupNotice
      $candidates=@(Get-Process -Name Claude -ErrorAction SilentlyContinue | ForEach-Object {
        try {
          $imagePath=$_.Path
          if ([string]::IsNullOrEmpty($imagePath)) { $imagePath=[RuntimeConsoleBridge]::ProcessImagePath($_.Id) }
          if ([string]::IsNullOrEmpty($imagePath) -or -not [string]::Equals([string]$imagePath,$bundle.sourceExecutable,[StringComparison]::OrdinalIgnoreCase)) { return }
          $ticks=$_.StartTime.ToUniversalTime().Ticks
          $mainHandle=$_.MainWindowHandle
          if ($mainHandle -eq 0) { $mainHandle=[IntPtr][RuntimeConsoleBridge]::VisibleWindowHandle($_.Id) }
          if ($mainHandle -ne [IntPtr]::Zero) {
            # .NET StartTime.Ticks can differ from the JS-computed skipTicks by
            # sub-microsecond precision; allow 1s before treating it as a new session.
            @{ pid=$_.Id; ticks=$ticks; main=$mainHandle.ToInt64(); elevated=([RuntimeConsoleBridge]::ProcessElevated($_.Id) -eq 1); fresh=($ticks -ge $before -and $ticks -gt ($SkipClaudeStartedThrough + 10000000)) }
          }
        } catch { }
      })
      if ($candidates.Count -eq 1) {
        $candidate=$candidates[0]
        $processKey="$($candidate.pid):$($candidate.ticks)"
        $baseline=!$candidate.fresh -and $observedProcess -ne $processKey
        $observedProcess=$processKey
        $present=[Collections.Generic.HashSet[string]]::new()
        $elevationPending=$false
        foreach ($window in [RuntimeConsoleBridge]::WindowHandles($candidate.pid)) {
          $key="$($candidate.pid):$($candidate.ticks):$window"
          [void]$present.Add($key)
          # A replacement watcher leaves existing windows alone. A setup window
          # opened later belongs to the new preference even in the same process.
          if ($baseline) { [void]$seen.Add($key); continue }
          if ($seen.Contains($key)) { continue }
          if ($appliedAt.ContainsKey($key) -and ((Get-Date)-$appliedAt[$key]).TotalMilliseconds -lt 60000) { continue }
          # 按进程会话计数（窗口 handle 会变但会话不变），避免对已中文/无法注入的会话无限重试；
          # Claude 重启后 ticks 变化生成新 processKey，会重新尝试。
          $processKey="$($candidate.pid):$($candidate.ticks)"
          if ($failedAt.ContainsKey($processKey) -and $failedAt[$processKey] -ge 3) {
            if (!$report.injectionSuspended) {
              $report.injectionSuspended=$true; Save-Report
              Write-State @{state='InjectionSuspended';applicationPid=$candidate.pid;reason='repeated failures';attempt=$failedAt[$processKey]}
              $suspended=$true
            }
            break
          }
          if (!(Test-WatchTarget $candidate.pid $candidate.ticks)) { break }
          if ($candidate.elevated -and -not $selfElevated) { $elevationPending=$true; break }
          if ($unknownAt.ContainsKey($key) -and ((Get-Date)-$unknownAt[$key]).TotalMilliseconds -lt 3000) { continue }
          $kind=Get-WatchWindowKind $window $candidate
          if (!$kind) { $unknownAt[$key]=Get-Date; continue }
          $unknownAt.Remove($key)
          if (!$candidate.fresh -and $kind -eq 'main') { [void]$seen.Add($key); continue }
          if (![RuntimeConsoleBridge]::MaySchedule($window,$candidate.pid,$kind,[bool]$ActivateClaude)) { continue }
          if ((Test-Path -LiteralPath $report.stopFile) -or !(Test-Owner)) { break }
          Write-State @{state='LoadingLanguage';applicationPid=$candidate.pid;windowKind=$kind}
          $result=Invoke-Adapter $candidate.pid $candidate.ticks $window $kind
          if ($result.state -eq 'AdapterTimeout' -and !$result.scriptSubmitted -and $timedOut.Add($key)) {
            Write-State $result
            continue
          }
          $isFailure = $result.state -in @('DeferredNoForegroundClaude','FocusChanged','FocusChangedBeforeExecute','ForegroundActivationDenied','DevToolsNotForeground','ApplicationExited','WindowNotReady','FrontendFocusNotVerified','ConsoleFocusNotVerified','ConsoleValueNotVerified','ConsolePromptNotEmpty','ApplicationIdentityChanged','ExistingFileDialog','CatalogDialogNotAvailable','ApplicationNotAcknowledged')
          if (!$isFailure -or $result.scriptSubmitted) {
            [void]$seen.Add($key)
            if ($result.state -eq 'Applied') { $appliedAt[$key]=Get-Date; $failedAt.Remove($processKey) }
            Write-State $result
          } else {
            # 窗口未就绪类失败按会话计数；达到阈值后停止对该会话的无效重试。
            # Claude 重启后 ticks 变化生成新的 processKey，会重新尝试。
            $failedAt[$processKey]=1+[int]$failedAt[$processKey]
            Write-State @{state='WaitingForClaude';applicationPid=$candidate.pid;attempt=$failedAt[$processKey]}
          }
        }
        if ($elevationPending) {
          if (!$report.elevationRequired) {
            $report.elevationRequired=$true
            $report.state='ElevationRequired'
            $report.applicationPid=$candidate.pid
            $report.applicationStartTicks=$candidate.ticks.ToString()
            Save-Report
            Write-State @{state='ElevationRequired';applicationPid=$candidate.pid;applicationStartTicks=$candidate.ticks.ToString()}
          }
          break
        }
        $seen.IntersectWith($present)
        $timedOut.IntersectWith($present)
        foreach ($k in @($appliedAt.Keys)) {
          if (!$present.Contains($k) -or ((Get-Date)-$appliedAt[$k]).TotalMilliseconds -ge 60000) { $appliedAt.Remove($k) }
        }
        foreach ($k in @($unknownAt.Keys)) {
          if (!$present.Contains($k) -or ((Get-Date)-$unknownAt[$k]).TotalMilliseconds -ge 3000) { $unknownAt.Remove($k) }
        }
        # 只保留当前仍存活进程会话的失败计数，避免长期运行内存增长。
        foreach ($k in @($failedAt.Keys)) {
          if ($k -ne $processKey) { $failedAt.Remove($k) }
        }
      }
      if ($candidates.Count -eq 0) { Start-Sleep -Milliseconds 1500 } else { Start-Sleep -Milliseconds 500 }
    }
  }
  $report.finishedAt=(Get-Date).ToString('o')
  Save-Report
  Write-State @{report=$reportFile;native=$native;mode=$report.mode;selfTestPassed=($selfTest.state -eq 'SelfTestPassed');uiAttempted=($ApplyOnce -or $Watch);state=$report.state;scriptSubmitted=[bool]$report.scriptSubmitted}
} finally {
  if ($script:setupIcon) { $script:setupIcon.Dispose() }
  if ($owned) { $mutex.ReleaseMutex() }
  if ($mutex) { $mutex.Dispose() }
}
