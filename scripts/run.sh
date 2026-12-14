#!/usr/bin/env bash
# Start the tgmux daemon in the background unless it is already running.
# Safe to call from cron, e.g.:  */5 * * * * /path/to/tgmux/scripts/run.sh
# (`tgmux service install` writes such a line for you.)
# Environment (PATH for node/claude, HTTPS_PROXY, ...) can be put in $TGMUX_HOME/env.
# After `tgmux stop` the marker $TGMUX_HOME/run/stopped keeps this script from
# bringing the daemon back; `tgmux start` removes it.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TGMUX_HOME="${TGMUX_HOME:-$HOME/.tgmux}"
export TGMUX_HOME
PID_FILE="$TGMUX_HOME/run/tgmux.pid"

if [ -f "$TGMUX_HOME/env" ]; then
  set -a
  # shellcheck disable=SC1091
  . "$TGMUX_HOME/env"
  set +a
fi

if [ -f "$TGMUX_HOME/run/stopped" ]; then
  exit 0
fi

if [ -f "$PID_FILE" ] && kill -0 "$(cat "$PID_FILE")" 2>/dev/null; then
  exit 0
fi

mkdir -p "$TGMUX_HOME/logs"
cd "$ROOT"
nohup "${TGMUX_NODE:-node}" dist/cli.js start >>"$TGMUX_HOME/logs/tgmux.log" 2>&1 &
echo "tgmux started (pid $!)"
