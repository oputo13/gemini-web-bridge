#!/usr/bin/env bash
set -euo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"
PROFILE_DIR="${GEMINI_BRIDGE_CHROME_PROFILE:-$DIR/.chrome-bridge-profile}"
EXT_DIR="$DIR/extension"
CHROME_BIN="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"

mkdir -p "$PROFILE_DIR"

# 若专用桥接 Chrome 已在运行，直接提示不重复拉起
if pgrep -f -- "--user-data-dir=$PROFILE_DIR" >/dev/null 2>&1; then
  echo "专用桥接 Chrome 已在运行（profile: $PROFILE_DIR）"
  exit 0
fi

# 先确保本地桥接服务已启动（默认 2 并发，额外允许落盘目录可通过环境变量 GEMINI_BRIDGE_ALLOWED_ROOTS 传入）
bash "$DIR/start_bridge.sh" --max-concurrency 2 --dispatch-interval 3.0 >/dev/null 2>&1 || true

# 关键参数：彻底禁用 macOS 窗口遮挡检测与后台渲染/定时器节流，
# 即使主浏览器全屏完全盖住桥接窗口，Gemini 依然 100% 满速流式渲染。
FLAGS=(
  "--user-data-dir=$PROFILE_DIR"
  "--load-extension=$EXT_DIR"
  "--disable-features=CalculateNativeWinOcclusion,IntensiveWakeUpThrottling"
  "--disable-background-timer-throttling"
  "--disable-backgrounding-occluded-windows"
  "--disable-renderer-backgrounding"
  "--no-first-run"
  "--no-default-browser-check"
  "--window-size=960,760"
  "--window-position=940,40"
  "https://gemini.google.com/app"
)

if [[ "${1:-}" == "--foreground" ]]; then
  open -na "Google Chrome" --args "${FLAGS[@]}"
else
  # -g 后台静默启动，不抢日常浏览器焦点
  open -g -na "Google Chrome" --args "${FLAGS[@]}"
fi

echo "已启动独立专用桥接 Chrome（profile: ${PROFILE_DIR}）"
