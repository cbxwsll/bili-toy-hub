@echo off
setlocal
set "ROOT=%~dp0"
set "EXE=%ROOT%launcher\bin\Release\net10.0-windows\BiliToyLauncher.exe"
if not exist "%EXE%" (
  echo Building BiliToy Launcher...
  dotnet build "%ROOT%launcher\ToyLauncher.csproj" -c Release
  if errorlevel 1 (
    echo Build failed. Please install the .NET 10 SDK / WindowsDesktop runtime and retry.
    pause
    exit /b 1
  )
)
start "" "%EXE%"
endlocal
