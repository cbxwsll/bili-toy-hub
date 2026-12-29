param(
    [switch]$NoBrowser
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$serverScript = Join-Path $root 'server\run_local.ps1'
$launcher = Join-Path $root 'launcher\bin\Release\net10.0-windows\BiliToyLauncher.exe'

Write-Host 'TOY // HUB local development launcher'
Write-Host 'Educational / research use only. Toy official cloud saves are not part of this project.'

if (Test-Path $serverScript) {
    Write-Host 'Starting local Toy Hub server in a new window...'
    Start-Process -FilePath 'powershell.exe' -ArgumentList @(
        '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $serverScript
    ) -WindowStyle Minimized
    Start-Sleep -Seconds 2
} else {
    Write-Warning 'server\run_local.ps1 not found; start the server manually.'
}

if (-not (Test-Path $launcher)) {
    Write-Host 'Launcher build not found. Running dotnet build...'
    & dotnet build (Join-Path $root 'launcher\ToyLauncher.csproj') -c Release
}

if (Test-Path $launcher) {
    Write-Host 'Starting BiliToy Launcher...'
    Start-Process -FilePath $launcher
} else {
    Write-Warning 'Launcher executable not found; build it first.'
}

if (-not $NoBrowser) {
    Start-Sleep -Seconds 2
    Write-Host 'Opening http://127.0.0.1:8788/ ...'
    Start-Process 'http://127.0.0.1:8788/'
}
