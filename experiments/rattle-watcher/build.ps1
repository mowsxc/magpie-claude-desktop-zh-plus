param(
    [Parameter(Mandatory = $true)][string]$Kit,
    [Parameter(Mandatory = $true)][string]$Output,
    [string]$Source = '',
    [long]$TableSpace = 4194304
)
$ErrorActionPreference = 'Stop'
$kitDir = (Resolve-Path -LiteralPath $Kit).Path
if (-not $Source) { $Source = Join-Path $PSScriptRoot 'src\watch_win.rt' }
$sourceFile = (Resolve-Path -LiteralPath $Source).Path
$outputFile = [IO.Path]::GetFullPath($Output)
if (Test-Path -LiteralPath $outputFile) { throw "Output already exists: $outputFile" }
foreach ($p in @($kitDir, $sourceFile, $outputFile)) {
    if ($p.Contains(',')) { throw "Path contains a comma: $p" }
}
$libs = @('core', 'os', 'access', 'heap', 'global', 'alloc', 'std')
$rattleArgs = @(
    'build', '--unproved', '--baseline', '--target', 'x86_64-windows',
    '--table-space', [string]$TableSpace,
    '--library-crates', ($libs -join ','),
    '--crate-name', 'app', '--output', $outputFile
)
foreach ($lib in $libs) { $rattleArgs += "$lib=$kitDir\lib\$lib.rti" }
$rattleArgs += "app=$sourceFile," + ($libs -join ',')
& "$kitDir\rattle.exe" @rattleArgs
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
if (-not (Test-Path -LiteralPath $outputFile)) { exit 1 }
Write-Output "Built $outputFile (--table-space $TableSpace)"
