#requires -Version 5.1
<#
  Starts BiliToy Hub with the first usable Python 3.9+ interpreter.

  Usage:
      .\run_local.ps1
      .\run_local.ps1 -Port 8788
      .\run_local.ps1 -Port 9000 -DataDir D:\toyhub-data -BindHost 127.0.0.1

  Python lookup order:
      1. $env:TOY_HUB_PYTHON
      2. python / python3 on PATH
      3. py -3 launcher
      4. DSH bundled runtime under %DSH_HOME% or %USERPROFILE%\.dsh

  Environment overrides (also read by server.py):
      TOY_HUB_PORT, TOY_HUB_HOST, TOY_HUB_DATA, TOY_HUB_SUPPORT
#>
[CmdletBinding()]
param(
    [int]$Port = 0,
    [string]$DataDir = "",
    [string]$BindHost = ""
)

$ErrorActionPreference = "Stop"

function Test-PythonRuntime {
    param([string]$Exe, [string[]]$PrefixArgs = @())
    if (-not $Exe) { return $false }
    $arguments = @()
    if ($PrefixArgs) { $arguments += $PrefixArgs }
    $arguments += @("-c", "import sys, sqlite3; sys.exit(0 if sys.version_info >= (3, 9) else 1)")
    try {
        & $Exe @arguments 2>$null | Out-Null
        return ($LASTEXITCODE -eq 0)
    } catch {
        return $false
    }
}

$candidates = New-Object System.Collections.ArrayList

function Add-Candidate {
    param([string]$Exe, [string[]]$PrefixArgs = @())
    if (-not $Exe) { return }
    [void]$candidates.Add([pscustomobject]@{ Exe = $Exe; Args = $PrefixArgs })
}

if ($env:TOY_HUB_PYTHON) {
    Add-Candidate -Exe $env:TOY_HUB_PYTHON
}

foreach ($name in @("python", "python3")) {
    $command = Get-Command $name -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($command -and $command.Source) {
        Add-Candidate -Exe $command.Source
    }
}

$pyLauncher = Get-Command "py" -ErrorAction SilentlyContinue | Select-Object -First 1
if ($pyLauncher -and $pyLauncher.Source) {
    Add-Candidate -Exe $pyLauncher.Source -PrefixArgs @("-3")
}

$dshBases = @()
if ($env:DSH_HOME) { $dshBases += $env:DSH_HOME }
if ($env:USERPROFILE) { $dshBases += (Join-Path $env:USERPROFILE ".dsh") }
foreach ($dshBase in $dshBases) {
    Add-Candidate -Exe (Join-Path $dshBase "dsh-runtimes\dsh-primary-runtime\dependencies\python\python.exe")
}

$chosen = $null
foreach ($candidate in $candidates) {
    if (Test-PythonRuntime -Exe $candidate.Exe -PrefixArgs $candidate.Args) {
        $chosen = $candidate
        break
    }
}

if (-not $chosen) {
    Write-Host "No usable Python 3.9+ interpreter was found." -ForegroundColor Red
    Write-Host "Install Python 3.9+ or set TOY_HUB_PYTHON to a python.exe path, then run this script again."
    exit 1
}

$serverScript = Join-Path $PSScriptRoot "server.py"
if (-not (Test-Path -LiteralPath $serverScript)) {
    Write-Host "server.py was not found next to this script: $serverScript" -ForegroundColor Red
    exit 1
}

if ($Port -gt 0) { $env:TOY_HUB_PORT = [string]$Port }
if ($DataDir) { $env:TOY_HUB_DATA = $DataDir }
if ($BindHost) { $env:TOY_HUB_HOST = $BindHost }

$effectivePort = if ($env:TOY_HUB_PORT) { $env:TOY_HUB_PORT } else { "8788" }
$effectiveHost = if ($env:TOY_HUB_HOST) { $env:TOY_HUB_HOST } else { "127.0.0.1" }
$shownHost = if ($effectiveHost -eq "0.0.0.0" -or $effectiveHost -eq "::") { "127.0.0.1" } else { $effectiveHost }

Write-Host ""
Write-Host "BiliToy Hub" -ForegroundColor Cyan
Write-Host "  URL   : http://${shownHost}:${effectivePort}"
Write-Host "  Python: $($chosen.Exe)"
Write-Host "  Stop  : Ctrl+C"
Write-Host ""

$launchArgs = @()
if ($chosen.Args) { $launchArgs += $chosen.Args }
$launchArgs += $serverScript

& $chosen.Exe @launchArgs
exit $LASTEXITCODE
