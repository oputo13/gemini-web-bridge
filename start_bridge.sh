#!/usr/bin/env bash
set -euo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"
LOG="$DIR/bridge.log"

if python3 "$DIR/dispatch.py" --health --no-autostart >/dev/null 2>&1; then
  echo "Gemini Web Bridge 已在运行：http://127.0.0.1:18765"
  exit 0
fi

nohup python3 "$DIR/bridge_server.py" "$@" >>"$LOG" 2>&1 &
sleep 0.6
if python3 "$DIR/dispatch.py" --show-token --no-autostart >/dev/null 2>&1; then
  echo "Gemini Web Bridge 已在后台启动：http://127.0.0.1:18765（日志：${LOG}）"
else
  echo "启动失败，请查看日志：${LOG}" >&2
  exit 1
fi
