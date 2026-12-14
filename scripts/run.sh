#!/usr/bin/env bash
# Start the tgmux daemon in the background unless it is already running.
# Safe to call from cron, e.g.:  */5 * * * * /path/to/tgmux/scripts/run.sh
# Environment (PATH for node/claude, HTTPS_PROXY, ...) can be put in $TGMUX_HOME/env.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TGMUX_HOME="${TGMUX_HOME:-$HOME/.tgmux}"
PID_FILE="$TGMUX_HOME/run/tgmux.pid"

if [ -f "$TGMUX_HOME/env" ]; then
  set -a
  # shellcheck disable=SC1091
  . "$TGMUX_HOME/env"
  set +a
fi

if [ -f "$PID_FILE" ] && kill -0 "$(cat "$PID_FILE")" 2>/dev/null; then
  exit 0
fi

mkdir -p "$TGMUX_HOME/logs"
cd "$ROOT"
nohup node dist/cli.js start >>"$TGMUX_HOME/logs/tgmux.log" 2>&1 &
echo "tgmux started (pid $!)"
