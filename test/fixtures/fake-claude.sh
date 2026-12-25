#!/usr/bin/env bash
# Fake Claude Code TUI for the end-to-end tests (test/e2e-*.test.ts).
#
# Looks enough like Claude Code 2.1 for tgmux's send-mode tmux runner: a "❯" composer, a busy line
# with "esc to interrupt", bracketed paste. The user message (inside <user_message>) is a tiny
# script; the agent answers with `tgmux send` like a real model would:
#   echo <text>          final reply "<text>"
#   progress <text>      a progress update, then the final reply
#   aux <text>           an auxiliary message, then the final reply
#   buttons              final reply with --buttons 'A|B'
#   file                 final reply with an attached text file
#   image                final reply with an attached PNG
#   dm <text>            final reply to the caller's private chat (--dm caller)
#   mention <text>       final reply with --mention-back
#   slow <sec> <text>    busy for <sec> seconds (Escape interrupts), then final "<text>"
#   silent <text>        prints <text> on screen and never calls tgmux send
#   handoff <bot> <text> tgmux handoff <bot> <text>, then final "handed"
#   sh <cmd>             runs <cmd>; its stdout (one line) becomes the final reply
#   think <text>         writes a transcript (thinking, a Bash tool_use + result, narration text
#                        "TRANSCRIPT_NARRATION <text>", model + usage) like Claude Code does, stays
#                        busy ~4 s, then final "<text>" (the CoT side channel test)
#   perm <text>          a permission dialog (bullet blinking like Claude's) until 1 / 2 is
#                        pressed; then final "allowed <text>" or "denied <text>"; Esc stops
#                        the turn without a reply (as Claude does)
#   md                   final reply with a table, a rule, a task list and <details>
#   long                 final reply of about six Telegram pages
#   album                final reply with two PNGs and a text file
#   nothing              no reply: the screen ends with tgmux's nothing-to-send sentinel
#   anything else        final reply "ok: <text>"
# Like Claude Code, it runs the SessionStart hooks of its settings.json at startup, records each
# submitted message as a user line in its transcript, shows the "⏵⏵ … · esc to interrupt" footer
# while working, and stops a running turn on Escape or Ctrl-C.
# FAKE_TGMUX (the tgmux command) and FAKE_LOG (argv / message log) come from the environment
# file next to this script.
here="$(cd "$(dirname "$0")" && pwd)"
# shellcheck disable=SC1091
[ -f "$here/fake-claude.env" ] && . "$here/fake-claude.env"
TG="${FAKE_TGMUX:-tgmux}"
export TG # `sh` commands call "$TG" (the test's tgmux)
LOG="${FAKE_LOG:-/dev/null}"
printf 'argv %s\n' "$*" >>"$LOG"
# One-shot mode (`claude -p …`, e.g. /g auto-titles): print an answer and exit.
for a in "$@"; do [ "$a" = "-p" ] && { printf 'Fake title\n'; exit 0; }; done

# The session id tgmux chose (--session-id) or resumes (--resume): the transcript file name.
sid=''
prev=''
for a in "$@"; do
  case "$prev" in --session-id | --resume) sid="$a" ;; esac
  prev="$a"
done
transcript() {
  local dir
  dir="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects/$(printf '%s' "$PWD" | sed 's/[^A-Za-z0-9]/-/g')"
  mkdir -p "$dir"
  printf '%s\n' "$1" >>"$dir/$sid.jsonl"
}

# SessionStart hooks of the user settings (botmux / tgmux adapters install their ready hook there).
source_kind=startup
for a in "$@"; do [ "$a" = --resume ] && source_kind=resume; done
node -e '
const fs = require("fs"), cp = require("child_process");
const dir = process.env.CLAUDE_CONFIG_DIR || (process.env.HOME + "/.claude");
let s = {};
try { s = JSON.parse(fs.readFileSync(dir + "/settings.json", "utf8")); } catch {}
const input = JSON.stringify({ hook_event_name: "SessionStart", session_id: process.argv[1], source: process.argv[2], cwd: process.cwd() });
for (const g of (s.hooks && s.hooks.SessionStart) || [])
  for (const h of g.hooks || [])
    if (h.type === "command") try { cp.execSync(h.command, { input, stdio: ["pipe", "ignore", "ignore"], timeout: 10000 }); } catch {}
' "$sid" "$source_kind" 2>>"$LOG"

# A submitted message, as Claude records it (the adapters confirm the submit from this line).
record_user() {
  [ -n "$sid" ] || return 0
  local ts json
  ts="$(date -u +%Y-%m-%dT%H:%M:%S.%3NZ)"
  json="$(node -e 'process.stdout.write(JSON.stringify(process.argv[1]))' "$1")"
  transcript '{"type":"user","sessionId":"'"$sid"'","timestamp":"'"$ts"'","message":{"role":"user","content":'"$json"'}}'
}

# Ctrl-C interrupts a turn, never the CLI (the tty may deliver it as SIGINT or as a byte).
gotint=0
trap 'gotint=1' INT
stty raw -echo 2>/dev/null
printf '\e[?2004h'
last=''
draw() {
  printf '\e[2J\e[H'
  printf 'Fake Claude Code\r\n\r\n'
  [ -n "$last" ] && printf '⏺ %s\r\n' "$last"
  printf '\r\n────────────────────\r\n❯ '
}
draw

send() { "$TG" send "$@" >/dev/null 2>>"$LOG" || printf 'send failed %s\n' "$*" >>"$LOG"; }

FOOTER='⏵⏵ accept edits on · esc to interrupt'
spinner=0
working() {
  spinner=$((spinner + 1))
  printf '\r\e[K✻ Working… %s (esc to interrupt)\r\n%s\r\e[1A' "$spinner" "$FOOTER"
}

busy() {
  # $1 seconds of animated work; returns 1 when Escape or Ctrl-C was pressed
  local end=$((SECONDS + $1)) k
  gotint=0
  while [ "$SECONDS" -lt "$end" ]; do
    working
    [ "$gotint" = 1 ] && return 1
    if IFS= read -rsn1 -t 0.3 k; then
      [ "$k" = $'\x03' ] && return 1
      if [ "$k" = $'\e' ]; then
        IFS= read -rsn1 -t 0.05 k2 || { return 1; }
      fi
    fi
  done
  return 0
}

spin() {
  # $1 seconds (fractions allowed) of animated work that cannot be interrupted
  local n
  n="$(awk -v s="$1" 'BEGIN { printf "%d", s / 0.3 + 0.5 }')"
  for ((i = 0; i < n; i++)); do working; sleep 0.3; done
}

permission() {
  # Claude's permission dialog; the tool bullet blinks while it waits. Returns 0 for 1 (Yes).
  local on=1 k
  while true; do
    printf '\e[2J\e[H'
    printf 'Fake Claude Code\r\n\r\n'
    if [ "$on" = 1 ]; then printf '● Bash(rm -rf build)\r\n'; else printf '  Bash(rm -rf build)\r\n'; fi
    printf '\e[34;1H' # Claude draws its dialogs at the bottom of the pane
    printf ' Bash command\r\n   rm -rf build\r\n\r\n Do you want to proceed?\r\n ❯ 1. Yes\r\n   2. No\r\n\r\n Esc to cancel\r\n'
    on=$((1 - on))
    if IFS= read -rsn1 -t 1 k; then # about once per tgmux screen poll, like Claude's blink
      case "$k" in
        1 | $'\r' | $'\n') return 0 ;;
        2) return 1 ;;
        $'\e') return 2 ;; # like Claude: Esc rejects and stops the turn, nothing is sent
      esac
    fi
  done
}

handle() {
  local msg="$1" body cmd rest
  if [[ "$msg" == *"<user_message>"* ]]; then
    body="${msg#*<user_message>}"
    body="${body%%</user_message>*}"
  else
    body="$msg"
  fi
  # The command is the first line that starts with a known verb (workflow / schedule / trigger
  # notes come around it); else the last non-empty line.
  local line
  line="$(printf '%s\n' "$body" | grep -m1 -E '^(echo|progress|aux|buttons|file|image|dm|mention|slow|silent|handoff|sh|perm|think|md|long|album|nothing)( |$)')"
  [ -z "$line" ] && line="$(printf '%s' "$body" | sed -e '/^[[:space:]]*$/d' | tail -n 1)"
  body="$line"
  printf 'msg %s\n' "$body" >>"$LOG"
  cmd="${body%% *}"
  rest="${body#* }"
  [ "$rest" = "$body" ] && rest=''
  printf '\r\n'
  working
  case "$cmd" in
    echo) send --response-kind final --no-mention "$rest"; last="$rest" ;;
    progress) send --response-kind progress --no-mention "working on it"; spin 1; send --response-kind final --no-mention "$rest"; last="$rest" ;;
    aux) send --response-kind auxiliary --no-mention "side note"; send --response-kind final --no-mention "$rest"; last="$rest" ;;
    buttons) send --response-kind final --no-mention --buttons '甲|乙' "pick one"; last='pick one' ;;
    file)
      printf 'hello file\n' >"$PWD/report.txt"
      send --response-kind final --no-mention --files "$PWD/report.txt" "here is the file"; last='file' ;;
    image)
      printf 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==' | base64 -d >"$PWD/dot.png"
      send --response-kind final --no-mention --images "$PWD/dot.png" "here is the image"; last='image' ;;
    dm) send --response-kind final --dm caller "$rest"; last="$rest" ;;
    mention) send --response-kind final --mention-back "$rest"; last="$rest" ;;
    slow)
      local sec="${rest%% *}" text="${rest#* }"
      if busy "$sec"; then send --response-kind final --no-mention "$text"; last="$text"; else last='Interrupted by user'; printf 'interrupted\n' >>"$LOG"; fi ;;
    silent) last="$rest" ;;
    handoff)
      local bot="${rest%% *}" text="${rest#* }"
      "$TG" handoff "$bot" "$text" >>"$LOG" 2>&1
      send --response-kind final --no-mention "handed"; last='handed' ;;
    sh)
      local out
      out="$(bash -c "$rest" 2>&1 | tail -n 1)"
      send --response-kind final --no-mention "$out"; last="$out" ;;
    think)
      local u='"usage":{"input_tokens":1200,"cache_read_input_tokens":40000,"output_tokens":300}'
      spin 0.5
      transcript '{"type":"assistant","sessionId":"'"$sid"'","message":{"id":"m1","role":"assistant","model":"claude-opus-4-5-20251101","content":[{"type":"thinking","thinking":"FAKE_THINKING pondering '"$rest"'"}],'"$u"'}}'
      spin 1
      transcript '{"type":"assistant","sessionId":"'"$sid"'","message":{"id":"m1","role":"assistant","model":"claude-opus-4-5-20251101","content":[{"type":"tool_use","id":"toolu_1","name":"Bash","input":{"command":"ls -la fake_dir"}}],'"$u"'}}'
      spin 0.5
      transcript '{"type":"user","sessionId":"'"$sid"'","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"toolu_1","content":"a b c"}]}}'
      transcript '{"type":"assistant","sessionId":"'"$sid"'","message":{"id":"m2","role":"assistant","model":"claude-opus-4-5-20251101","content":[{"type":"text","text":"TRANSCRIPT_NARRATION '"$rest"'"}],'"$u"'}}'
      spin 2.5
      send --response-kind final --no-mention "$rest"; last="$rest" ;;
    perm)
      permission
      case $? in
        0) send --response-kind final --no-mention "allowed $rest"; last="allowed $rest" ;;
        1) send --response-kind final --no-mention "denied $rest"; last="denied $rest" ;;
        *) last='Interrupted by user'; printf 'interrupted\n' >>"$LOG" ;;
      esac ;;
    md)
      send --response-kind final --no-mention $'| name | 數量 |\n|---|--:|\n| apple | 3 |\n| 香蕉 | 12 |\n\n---\n\n- [x] done\n- [ ] todo\n\n<details><summary>Logs</summary>\nline one\n</details>'
      last='md' ;;
    long)
      local txt='' i
      for i in $(seq 1 1600); do txt+="word$i "; done
      send --response-kind final --no-mention "$txt"; last='long' ;;
    album)
      printf 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==' | base64 -d >"$PWD/a1.png"
      cp "$PWD/a1.png" "$PWD/a2.png"
      printf 'notes\n' >"$PWD/notes.txt"
      send --response-kind final --no-mention --images "$PWD/a1.png,$PWD/a2.png" --files "$PWD/notes.txt" "two charts"; last='album' ;;
    nothing) last='TGMUX_NOTHING_TO_SEND' ;;
    /usage) last="Usage screen: 42% of weekly limit used (esc to close)" ;; # stays until Escape
    /*) last="slash $body" ;;
    *) send --response-kind final --no-mention "ok: $body"; last="ok: $body" ;;
  esac
  draw
}

buf=''
inpaste=0
while true; do
  IFS= read -rsn1 -d '' c || exit 0
  [ "$c" = $'\x03' ] && { buf=''; continue; } # Ctrl-C while idle clears the composer
  if [ "$c" = $'\e' ]; then
    seq=''
    while IFS= read -rsn1 -t 0.05 -d '' n; do
      seq+="$n"
      [[ "$n" =~ [A-Za-z~] ]] && break
    done
    case "$seq" in
      '[200~') inpaste=1 ;;
      '[201~') inpaste=0 ;;
      '') case "$last" in *'esc to close'*) last='usage closed'; draw ;; esac ;; # bare Escape while idle: closes the usage screen
    esac
    continue
  fi
  if [ "$inpaste" = 0 ] && { [ "$c" = $'\r' ] || [ "$c" = $'\n' ]; }; then
    if [ -n "$buf" ]; then
      record_user "${buf//$'\r'/$'\n'}"
      handle "${buf//$'\r'/$'\n'}"
    fi
    buf=''
    continue
  fi
  buf+="$c"
done
