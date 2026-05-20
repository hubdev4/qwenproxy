#!/usr/bin/env bash
set -euo pipefail

echo "[qwenproxy] Cleaning up zombie processes from previous runs..."

# Kill the main qwenproxy node process
if pgrep -f "qwenproxy.*src/index.ts" > /dev/null 2>&1; then
  echo "[qwenproxy] Killing existing qwenproxy node process..."
  pkill -f "qwenproxy.*src/index.ts" 2>/dev/null || true
fi

# Kill chromium instances using the qwen profile
if pgrep -f "chrome-headless-shell.*qwen_profile" > /dev/null 2>&1; then
  echo "[qwenproxy] Killing zombie chromium processes..."
  pkill -f "chrome-headless-shell.*qwen_profile" 2>/dev/null || true
fi

sleep 1

# Verify port 46291 is free
if ss -tlnp 2>/dev/null | grep -q ":46291 " || netstat -tlnp 2>/dev/null | grep -q ":46291 "; then
  echo "[qwenproxy] Port 46291 still in use, force killing..."
  fuser -k 46291/tcp 2>/dev/null || true
  sleep 1
fi

cd /root/.hermes/apps/qwenproxy
export PORT="${PORT:-46291}"
export PLAYWRIGHT_HEADLESS="${PLAYWRIGHT_HEADLESS:-true}"
export QWENPROXY_DEV_LOG="${QWENPROXY_DEV_LOG:-true}"
export QWENPROXY_LOG_DIR="${QWENPROXY_LOG_DIR:-/root/.hermes/apps/qwenproxy/logs}"
mkdir -p "${QWENPROXY_LOG_DIR}"
echo "[qwenproxy] Starting on port ${PORT} (dev log: ${QWENPROXY_DEV_LOG}, log dir: ${QWENPROXY_LOG_DIR})..."
exec npm start
