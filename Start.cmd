@echo off
setlocal DisableDelayedExpansion
set "APP_EXE=%~dp0LanWindowReview.exe"
if /i "%~1"=="--verify" goto verify
if not exist "%APP_EXE%" goto launch_legacy
start "" "%APP_EXE%" %*
if errorlevel 1 exit /b 1
exit /b 0

:launch_legacy
start "" "%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -STA -WindowStyle Hidden -ExecutionPolicy Bypass -File "%~dp0tray.ps1" -PreferBuilt
if errorlevel 1 exit /b 1
exit /b 0

:verify
if not exist "%APP_EXE%" goto verify_legacy
"%APP_EXE%" --verify
exit /b %errorlevel%

:verify_legacy
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%~dp0tray.ps1" -Verify -PreferBuilt
exit /b %errorlevel%
