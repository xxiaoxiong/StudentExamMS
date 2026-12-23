@echo off
chcp 65001 >nul
setlocal
if exist "%~dp0package.json" (set "ROOT_DIR=%~dp0") else (set "ROOT_DIR=%~dp0..")
pushd "%ROOT_DIR%"
set "ROOT_DIR=%CD%"
set "ELECTRON_RUN_AS_NODE="

rem 默认优先启动 out 下已打包的程序；传入 dev 参数则强制使用开发模式启动源码
if /i "%~1"=="dev" goto :dev_mode

set "PACKAGED_EXE=%ROOT_DIR%\out\study-track-win32-x64\study-track.exe"
if not exist "%PACKAGED_EXE%" goto :dev_mode

echo ============================================
echo   学业成长追踪系统 StudyTrack - 启动
echo ============================================
echo 检测到已打包程序，正在直接启动免安装版：
echo   %PACKAGED_EXE%
echo 说明：本软件是本地单机桌面应用，无独立后台服务，关闭软件窗口即退出。
start "" "%PACKAGED_EXE%"
popd
exit /b 0

:dev_mode
echo ============================================
echo   学业成长追踪系统 StudyTrack - 开发模式启动
echo ============================================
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

echo 正在启动应用，日志输出在本窗口；关闭应用窗口后自动结束。
call npm start
if errorlevel 1 goto :fail

echo 应用已正常退出。
popd
if /i not "%STUDYTRACK_NO_PAUSE%"=="1" pause
exit /b 0

:no_node
echo [错误] 未找到打包产物 out\study-track-win32-x64\study-track.exe，且当前电脑未安装 Node.js/npm。
echo 请先在开发电脑上运行 build-package.bat 生成打包程序，或为本机安装 Node.js。
popd
if /i not "%STUDYTRACK_NO_PAUSE%"=="1" pause
exit /b 1

:fail
echo [错误] 启动失败，请查看上方错误信息。
popd
if /i not "%STUDYTRACK_NO_PAUSE%"=="1" pause
exit /b 1
