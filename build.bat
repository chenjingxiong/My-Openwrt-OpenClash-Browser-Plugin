@echo off
chcp 65001 >nul
setlocal EnableExtensions

cd /d "%~dp0"

if not defined NO_PAUSE set "NO_PAUSE=0"
:parse_args
if "%~1"=="" goto :args_done
if /i "%~1"=="--no-pause" set "NO_PAUSE=1"
shift
goto :parse_args
:args_done

echo ========================================
echo   OpenWrt OpenClash Browser Plugin Build
echo ========================================
echo.

where node >nul 2>nul
if errorlevel 1 goto :no_node

set "NODE_MAJOR="
for /f "usebackq delims=" %%v in (`node -p "process.versions.node.split('.')[0]"`) do set "NODE_MAJOR=%%v"
if not defined NODE_MAJOR goto :node_ver_err
if %NODE_MAJOR% LSS 22 goto :node_ver_err
goto :node_ok

:no_node
echo [ERROR] 未检测到 Node.js，请先安装 Node.js 22 或更高版本：https://nodejs.org/
set "EXIT_CODE=1"
goto :end

:node_ver_err
set "NODE_VER="
for /f "usebackq delims=" %%v in (`node -v`) do set "NODE_VER=%%v"
echo [ERROR] 当前 Node.js 版本过低（%NODE_VER%），需要 Node.js ^>= 22。
set "EXIT_CODE=1"
goto :end

:node_ok
where npm >nul 2>nul
if errorlevel 1 goto :no_npm
goto :npm_ok

:no_npm
echo [ERROR] 未检测到 npm，请检查 Node.js 安装是否完整。
set "EXIT_CODE=1"
goto :end

:npm_ok
if exist "node_modules\esbuild" goto :deps_skip
echo [1/2] 正在安装依赖...
if exist "package-lock.json" (
    call npm ci
) else (
    call npm install
)
if errorlevel 1 goto :deps_err
echo.
goto :do_build

:deps_err
echo [ERROR] 依赖安装失败。
set "EXIT_CODE=1"
goto :end

:deps_skip
echo [1/2] 已检测到依赖，跳过安装。

:do_build
echo [2/2] 正在编译到 dist\ ...
call npm run build
if errorlevel 1 goto :build_err

echo.
echo [完成] 构建成功，产物目录：%CD%\dist
echo 请在 Chrome / Edge 扩展管理页开启「开发者模式」，点击「加载已解压的扩展程序」并选择上述 dist 目录。
set "EXIT_CODE=0"
goto :end

:build_err
echo [ERROR] 编译失败。
set "EXIT_CODE=1"
goto :end

:end
echo.
if "%NO_PAUSE%"=="0" pause
exit /b %EXIT_CODE%
