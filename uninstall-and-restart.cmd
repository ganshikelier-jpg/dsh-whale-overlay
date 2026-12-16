@echo off
chcp 65001 >nul 2>&1
setlocal
set "PS1=%~dp0uninstall-and-restart.ps1"
for %%I in ("%PS1%") do set "PS1=%%~fI"
if not exist "%PS1%" (
  echo [ERROR] not found: "%PS1%"
  pause
  exit /b 1
)
where pwsh.exe >nul 2>&1
if %errorlevel%==0 (
  echo [launcher] using PowerShell 7 ^(pwsh^)
  pwsh -NoProfile -ExecutionPolicy Bypass -File "%PS1%" %*
) else (
  echo [launcher] PowerShell 7 not found, falling back to Windows PowerShell 5.1
  powershell -NoProfile -ExecutionPolicy Bypass -File "%PS1%" %*
)
echo.
echo Window can be closed now. Press any key to exit...
pause >nul
