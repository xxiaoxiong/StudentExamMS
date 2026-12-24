@echo off
chcp 65001 >nul
setlocal
if exist "%~dp0package.json" (set "ROOT_DIR=%~dp0") else (set "ROOT_DIR=%~dp0..")
pushd "%ROOT_DIR%"
set "ROOT_DIR=%CD%"
set "ELECTRON_RUN_AS_NODE="

rem 默认启动 out 下与当前源码同步的最新打包程序（打包后源码有更新会自动重新打包）；
rem 传入 dev 强制开发模式；传入 rebuild 强制重新打包；传入 nobuild 跳过自动打包直接运行现有打包。
if /i "%~1"=="dev" goto :dev_mode

where node >nul 2>nul
if errorlevel 1 goto :packaged_no_node

if exist "%ROOT_DIR%\scripts\ensure-latest-package.mjs" goto :launch_via_script
goto :packaged_no_node

:launch_via_script
set "LAUNCH_ARGS="
if /i "%~1"=="rebuild" set "LAUNCH_ARGS=--rebuild"
if /i "%~1"=="--rebuild" set "LAUNCH_ARGS=--rebuild"
if /i "%~1"=="nobuild" set "LAUNCH_ARGS=--no-build"
if /i "%~1"=="--no-build" set "LAUNCH_ARGS=--no-build"

node "%ROOT_DIR%\scripts\ensure-latest-package.mjs" %LAUNCH_ARGS%
set "LAUNCH_EXIT=%ERRORLEVEL%"
if "%LAUNCH_EXIT%"=="0" (
  popd
  exit /b 0
)
if "%LAUNCH_EXIT%"=="3" (
  echo [提示] 当前无法直接启动打包版，自动切换到开发模式启动。
  goto :dev_mode
)
echo [错误] 启动最新打包版失败，未启动旧版本以免误用。请查看上方原因说明。
popd
if /i not "%STUDYTRACK_NO_PAUSE%"=="1" pause
exit /b 1

:packaged_no_node
rem 未安装 Node.js 的环境：用 PowerShell 在 out 下查找构建时间最新的 study-track.exe 启动。
set "FALLBACK_EXE="
for /f "usebackq delims=" %%i in (`powershell -NoProfile -Command "$root = '%ROOT_DIR%\out'; $f = Get-ChildItem -Path $root -Directory -ErrorAction SilentlyContinue | ForEach-Object { $exe = Join-Path $_.FullName 'study-track.exe'; $asar = Join-Path $_.FullName 'resources\app.asar'; if ((Test-Path $exe) -and (Test-Path $asar)) { Get-Item $asar } } | Sort-Object LastWriteTime -Descending | Select-Object -First 1; if ($f) { Join-Path $f.DirectoryName 'study-track.exe' }"`) do set "FALLBACK_EXE=%%i"
if "%FALLBACK_EXE%"=="" goto :no_packaged_no_node
echo ============================================
echo   学业成长追踪系统 StudyTrack - 启动（打包版）
echo ============================================
echo 本机未安装 Node.js：直接启动现有最新打包程序（无法在源码更新后自动重新打包）。
echo 版本与 Build ID 请在应用内「设置 - 数据与备份 / 诊断 - 关于与版本」查看。
echo 正在启动：
echo   %FALLBACK_EXE%
start "" "%FALLBACK_EXE%"
popd
exit /b 0

:no_packaged_no_node
echo [错误] 未找到打包程序 out\*\study-track.exe，且当前电脑未安装 Node.js/npm，无法自动打包或开发模式启动。
echo 请先在开发电脑上运行 build-package.bat 生成打包程序，或为本机安装 Node.js。
popd
if /i not "%STUDYTRACK_NO_PAUSE%"=="1" pause
exit /b 1

:dev_mode
echo ============================================
echo   学业成长追踪系统 StudyTrack - 开发模式启动（源码模式）
echo ============================================
echo 源模式说明：开发模式固定使用独立数据目录 %%APPDATA%%\study-track-dev，不覆盖已安装版的真实 userData（%%APPDATA%%\study-track）。
where node >nul 2>nul
if errorlevel 1 goto :no_node
where npm >nul 2>nul
if errorlevel 1 goto :no_node

if not exist "%ROOT_DIR%\node_modules" goto :install_deps
goto :check_native

:install_deps
echo 未检测到 node_modules，正在执行 npm ci 安装依赖...
call npm ci
if errorlevel 1 goto :fail

:check_native
echo 正在检查 Electron 原生模块环境...
node scripts\ensure-electron-native.mjs
if errorlevel 1 goto :fail
if exist "%ROOT_DIR%\scripts\print-build-info.mjs" node "%ROOT_DIR%\scripts\print-build-info.mjs" --mode dev

echo 正在启动应用，日志输出在本窗口；关闭应用窗口后自动结束。
call npm start
if errorlevel 1 goto :fail

echo 应用已正常退出。
popd
if /i not "%STUDYTRACK_NO_PAUSE%"=="1" pause
exit /b 0

:no_node
echo [错误] 未找到打包产物且当前电脑未安装 Node.js/npm，无法启动。
echo 请先在开发电脑上运行 build-package.bat 生成打包程序，或为本机安装 Node.js。
popd
if /i not "%STUDYTRACK_NO_PAUSE%"=="1" pause
exit /b 1

:fail
echo [错误] 启动失败，请查看上方错误信息。
popd
if /i not "%STUDYTRACK_NO_PAUSE%"=="1" pause
exit /b 1
