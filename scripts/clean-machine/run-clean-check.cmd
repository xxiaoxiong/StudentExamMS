@echo off
setlocal
set "SCRIPT_DIR=%~dp0"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%SCRIPT_DIR%run-clean-check.ps1" %*
set "RC=%ERRORLEVEL%"
echo.
if "%RC%"=="0" (
  echo [INFO] Script exited with code 0. Always check cleanEnvironment and success fields in the generated JSON report.
) else (
  echo [INFO] Script exited with code %RC%. Check the JSON report and console messages above.
)
if /i not "%ST_CLEAN_NO_PAUSE%"=="1" pause
exit /b %RC%
