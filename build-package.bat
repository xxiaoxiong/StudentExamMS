@echo off
chcp 65001 >nul
setlocal
if exist "%~dp0package.json" (set "ROOT_DIR=%~dp0") else (set "ROOT_DIR=%~dp0..")
pushd "%ROOT_DIR%"
set "ROOT_DIR=%CD%"
set "ELECTRON_RUN_AS_NODE="

echo ============================================
echo   学业成长追踪系统 StudyTrack - 一键打包
echo ============================================
echo 构建产物输出目录：
echo   %ROOT_DIR%\out

where node >nul 2>nul
if errorlevel 1 goto :no_node
where npm >nul 2>nul
if errorlevel 1 goto :no_node

if not exist "%ROOT_DIR%\node_modules" goto :install_deps
goto :run_build

:install_deps
echo 未检测到 node_modules，正在执行 npm ci 安装依赖...
call npm ci
if errorlevel 1 goto :fail

:run_build
if /i "%~1"=="package" goto :only_package

echo 正在执行完整打包 npm run make，包含免安装程序、Setup 安装包和 ZIP 压缩包...
call npm run make
if errorlevel 1 goto :fail
goto :verify_output

:only_package
echo 正在执行免安装打包 npm run package，仅生成 out\study-track-win32-x64...
call npm run package
if errorlevel 1 goto :fail
goto :verify_output

:verify_output
if not exist "%ROOT_DIR%\out\study-track-win32-x64\study-track.exe" goto :missing_output

echo ============================================
echo [成功] 打包完成，构建程序已输出到 out 目录：
echo   [1] 免安装主程序（可直接双击运行）：
echo       %ROOT_DIR%\out\study-track-win32-x64\study-track.exe
if exist "%ROOT_DIR%\scripts\print-build-info.mjs" node "%ROOT_DIR%\scripts\print-build-info.mjs" --mode packaged --hash
if /i "%~1"=="package" goto :open_out

echo   [2] Setup 安装程序：
for %%f in ("%ROOT_DIR%\out\make\squirrel.windows\x64\*-Setup.exe") do echo       %%f
echo   [3] ZIP 绿色压缩包目录：
echo       %ROOT_DIR%\out\make\zip\win32\x64\

:open_out
popd
if /i not "%STUDYTRACK_OPEN_OUT%"=="0" start "" explorer "%ROOT_DIR%\out"
if /i not "%STUDYTRACK_NO_PAUSE%"=="1" pause
exit /b 0

:no_node
echo [错误] 打包需要本机安装 Node.js 与 npm，请先安装 Node.js LTS 后重试。
popd
if /i not "%STUDYTRACK_NO_PAUSE%"=="1" pause
exit /b 1

:missing_output
echo [错误] 构建命令已结束，但未在 out\study-track-win32-x64 找到 study-track.exe。
popd
if /i not "%STUDYTRACK_NO_PAUSE%"=="1" pause
exit /b 1

:fail
echo [错误] 打包失败，请查看上方构建日志。
popd
if /i not "%STUDYTRACK_NO_PAUSE%"=="1" pause
exit /b 1
