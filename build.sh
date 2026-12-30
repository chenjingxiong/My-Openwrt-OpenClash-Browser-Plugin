#!/bin/sh
set -eu

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
cd "$SCRIPT_DIR"

NO_PAUSE="${NO_PAUSE:-0}"
for arg in "$@"; do
  case "$arg" in
    --no-pause) NO_PAUSE=1 ;;
  esac
done

pause_if_interactive() {
  if [ "$NO_PAUSE" != "1" ] && [ -t 0 ]; then
    printf '\n按回车键退出...'
    read -r _ || true
  fi
}

fail() {
  printf '%s\n' "[ERROR] $1" >&2
  pause_if_interactive
  exit 1
}

echo "========================================"
echo "  OpenWrt OpenClash Browser Plugin Build"
echo "========================================"
echo

if ! command -v node >/dev/null 2>&1; then
  fail "未检测到 Node.js，请先安装 Node.js 22 或更高版本：https://nodejs.org/"
fi

NODE_VER="$(node -v)"
NODE_MAJOR="$(node -p "process.versions.node.split('.')[0]")"
if [ -z "$NODE_MAJOR" ] || [ "$NODE_MAJOR" -lt 22 ]; then
  fail "当前 Node.js 版本过低（${NODE_VER}），需要 Node.js >= 22。"
fi

if ! command -v npm >/dev/null 2>&1; then
  fail "未检测到 npm，请检查 Node.js 安装是否完整。"
fi

if [ ! -d "node_modules/esbuild" ]; then
  echo "[1/2] 正在安装依赖..."
  if [ -f "package-lock.json" ]; then
    npm ci || fail "依赖安装失败。"
  else
    npm install || fail "依赖安装失败。"
  fi
  echo
else
  echo "[1/2] 已检测到依赖，跳过安装。"
fi

echo "[2/2] 正在编译到 dist/ ..."
npm run build || fail "编译失败。"

echo
echo "[完成] 构建成功，产物目录：${SCRIPT_DIR}/dist"
echo "请在 Chrome / Edge 扩展管理页开启「开发者模式」，点击「加载已解压的扩展程序」并选择上述 dist 目录。"

pause_if_interactive
