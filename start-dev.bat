@echo off
chcp 65001 >nul
setlocal
if exist "%~dp0package.json" (set "ROOT_DIR=%~dp0") else (set "ROOT_DIR=%~dp0..")
pushd "%ROOT_DIR%"
set "ROOT_DIR=%CD%"
set "ELECTRON_RUN_AS_NODE="

rem Start local Vite HMR dev mode from source. No packaging and never touches the packaged app under out\.
if not defined STUDYTRACK_USER_DATA set "STUDYTRACK_USER_DATA=%APPDATA%\study-track-dev"

echo ============================================
echo   StudyTrack - Dev mode (Vite HMR, source)
echo ============================================
echo Starting Vite dev server + Electron from source (no packaging).
echo Data dir: %STUDYTRACK_USER_DATA%
echo Keep this window open to view logs. Close the app window or press Ctrl+C to stop.

where node >nul 2>nul
if errorlevel 1 goto :no_node
where npm >nul 2>nul
if errorlevel 1 goto :no_node

if not exist "%ROOT_DIR%\node_modules" goto :install_deps
goto :check_native

:install_deps
echo [dev] node_modules not found, running npm ci...
call npm ci
if errorlevel 1 goto :fail

:check_native
echo [dev] Checking Electron native modules...
node scripts\ensure-electron-native.mjs
if errorlevel 1 goto :fail
if exist "%ROOT_DIR%\scripts\print-build-info.mjs" node "%ROOT_DIR%\scripts\print-build-info.mjs" --mode dev

echo [dev] Launching Vite dev server and Electron HMR mode...
call npm run dev
if errorlevel 1 goto :fail

echo [dev] Dev server exited.
popd
if /i not "%STUDYTRACK_NO_PAUSE%"=="1" pause
exit /b 0

:no_node
echo [ERROR] Node.js / npm not found. Please install Node.js LTS first.
popd
if /i not "%STUDYTRACK_NO_PAUSE%"=="1" pause
exit /b 1

:fail
echo [ERROR] Dev startup failed. See log above.
popd
if /i not "%STUDYTRACK_NO_PAUSE%"=="1" pause
exit /b 1
