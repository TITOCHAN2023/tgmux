#!/usr/bin/env bash
# Fake `codex --remote` TUI: composer `›`, a "Working … esc to interrupt" line while busy (BUSY_S
# seconds, state file `busy-s`, default 1), and TGMUX_NOTHING_TO_SEND for prompts containing "quiet".
dir="$1"
busy=$(cat "$dir/busy-s" 2>/dev/null || echo 1)
echo ">_ OpenAI Codex (fake)"
while true; do
  printf '› '
  IFS= read -r line || exit 0
  line="${line//$'\e[200~'/}"
  line="${line//$'\e[201~'/}"
  echo "$line" >> "$dir/inbox"
  for ((i = 0; i < busy; i++)); do
    printf '\r• Working (%ss • esc to interrupt)' "$i"
    sleep 1
  done
  printf '\r                                        \r'
  if [[ "$line" == *quiet* ]]; then echo "TGMUX_NOTHING_TO_SEND"; else echo "• done: ${line:0:30}"; fi
  echo "  100% context left"
done
