# Reply modes (`replyMode`)

[← README](../../README.md)

How the agent's answer gets back to Telegram. Set it with `"replyMode"` in `config.json`.

| Mode | Who delivers the answer | Touches the CLI? |
|---|---|---|
| `send` (default) | The agent runs `tgmux send --response-kind final` | CLIs with a botmux adapter: the same hooks and settings botmux writes (listed in [agents](agents.md#botmux-cli-adapters-driver-adapter)); other TUIs: nothing. Replies are never read from the CLI (thinking and tool progress are read passively for display only, see below) |
| `observe` | tgmux reads the CLI's output and streams it | Yes: hooks via `--settings`, transcript / database / screen reading |

## `send` (default): the agent replies with `tgmux send`

Same as botmux's default mode: users can't see the terminal in Telegram, so the agent has to run `tgmux send` itself to deliver its answer. CLIs with a botmux adapter (Claude Code, Codex, Antigravity, OpenCode and the others listed in [agents](agents.md#botmux-cli-adapters-driver-adapter)) run exactly as botmux runs them, including the hooks and settings it installs; that page lists every file touched. The rest of this section describes TUIs without an adapter (Gemini, generic TUIs), where tgmux **does not intrude on the CLI**:

- It writes no hooks (no hook `--settings`, no global hook installed for agy, no OpenCode plugin loaded), never reads the reply from transcripts or the CLI's database, and does not modify user or global settings. Thinking and tool progress are read passively for display only ([below](#thinking-side-channel-cot-display-only)); `/cot off` turns that off.
- It only uses flags and environment variables that the CLI officially supports and that apply to this process alone: for Claude, `--append-system-prompt` (routing rules), `--plugin-dir` (tgmux's skills, placed in `$TGMUX_HOME/plugins/claude`), `--session-id` (tgmux assigns the session id itself and resumes with `--resume` after a restart, so no SessionStart hook is needed), `--allowedTools 'Bash(tgmux send:*)' …`, and `CLAUDE_ENV_FILE` (pointing to `$TGMUX_HOME/run/claude-env.sh`, so Claude's Bash tool can still find `tgmux` after a login shell resets PATH); for agy, `AGY_CLI_OSC7501` (a status signal the CLI emits itself) and `--settings '{"permissions":{"allow":["command(tgmux send)", …]}}'` (agy applies `--settings` to this session only and never saves it; without it agy asks before every `tgmux send`, even in `auto` mode; the allow list covers `tgmux send|history|skill|bots`; leave it out with agent option `"allowTgmux": false`, or pass your own `--settings` in `args`, which then replaces it).

### `tgmux send`

Full reference: `tgmux skill show tgmux-send`.

```bash
tgmux send 'Progress: tests are halfway through'                       # progress (default)
tgmux send --response-kind final --mention-back <<'EOF'
## Result
Fixed. All tests pass.
EOF
tgmux send --response-kind auxiliary --files /abs/report.pdf --no-mention 'Full report'
tgmux send --response-kind final --buttons 'Apply|Not now' --mention-back 'Apply it?'
```

- `--response-kind progress|final|auxiliary`: exactly one final per turn; sending progress after a final has been declared is rejected, so use auxiliary for additions. If a new message is queued while the turn is running, final automatically switches to that next message (hint on stderr).
- The status card is the reply: progress is written into this turn's status card (a native draft in private chats, an edited message in groups); final replaces the card's content and becomes the message that stays (rich or HTML), with a usage footer plus 🔁 Retry / 📸 Screenshot. Finals for auxiliary replies, DMs, attachments, and queued messages are separate messages.
- In groups, every send must use exactly one of `--mention <user id|id:name|@username>`, `--mention-back` (the sender of this turn), or `--no-mention`; in private chats this can be omitted.
- Attachments: `--images` / `--files` / `--videos`. When a `--buttons 'A|B'` option is clicked, it returns to the same session as a new message.
- Output is JSON: `{"success":true,"messageId":…,"messageIds":[…],"responseKind":"final"}`; stderr carries next-step hints for the agent; on failure the exit code is non-zero.
- Body source: `--content-file` > positional argument > stdin (heredoc).

### What the agent is told

Claude gets `<tgmux_routing>` from the system prompt (how to reply, reply kinds, the silent marker, @ rules) and the four skills `tgmux-send`, `tgmux-history`, `tgmux-schedule`, and `tgmux-bots` from `--plugin-dir`. Codex gets the same routing rules from the thread's developer instructions; other CLIs get the routing rules in the first message of the session and read skill content with `tgmux skill show <name>`. The first message of a session is wrapped in a short envelope with `<session_id>`, `<chat>`, `<sender>` and `<attachments>`. After that it depends on the CLI:

- **Claude, Codex, Antigravity**: the message is your text alone. `<sender>` comes back when somebody else speaks (or a schedule does), other blocks only when there is something in them, and text that a terminal could take for a command (`!…`, `@file`, `/path`) keeps its `<user_message>` wrapper. The rules stay in context: Claude has them in its system prompt; Codex and Antigravity get them again after a compaction or `/clear`. A turn that ends without a final is reminded once ([below](#how-a-turn-ends)), so nothing is repeated up front.
- **Other CLIs**: a one-line `<tgmux_reminder>` and `<sender>` with every message, because tgmux cannot tell when they compact their context.

`"turnReminder": true` (global or per bot, also in the dashboard) brings the reminder back for every CLI; it takes effect with the next message.

The CLI's own slash commands (for example `/compact`) are sent as-is, with no envelope and no expected reply.

### How a turn ends

For tmux agents (no Stop hook): sending a message starts the turn; the end is detected from the screen: the screen has not changed for a few seconds, the CLI's input box is visible, and there is no "esc to interrupt" (Claude), or the CLI's own OSC 7501 status (agy). When the turn ends:

1. A final was sent → the turn is complete.
2. The agent's last line is `TGMUX_NOTHING_TO_SEND`, read from the CLI's own transcript (Claude, Codex, Antigravity) or, without one, a new such line on screen (the message was not addressed to it, or it already answered fully with a regular send) → silent end, and the status card is removed.
3. Neither → a reminder is pasted into the CLI once, asking it to deliver with `tgmux send --response-kind final` or print the silent marker; if there is still neither, the chat receives an explanation and a terminal screenshot, and the turn ends.

Permission prompts and menus (Claude's "Do you want to proceed?" and AskUserQuestion menus, agy's approval dialogs) are detected from the screen (agy: its OSC 7501 `blocked` state); Telegram shows "🔐 <agent> is waiting for you: <what it asks>" with the CLI screen and matching number buttons, and pressing one sends the keystroke. For a menu without numbers (agy), the Enter button is labelled with the highlighted option.

### Protocol agents

Terminal-less agents (`claude-headless`, `codex`, `codex-headless`, ACP): they are protocol clients to begin with, so this is not intrusion, and tools and thinking are still shown on the status card from protocol events. The reply is still defined by the `tgmux send` final; if the agent doesn't send one, the protocol's own final text is used as a fallback (footer labeled "protocol final output"), and the reminder/explanation flow above applies only when the protocol has no text either.

### Thinking side channel (CoT, display only)

Replies are **never** read from the CLI: the answer is only what the agent sends with `tgmux send`. Like botmux, tgmux does read the CLI's thinking and tool progress **passively, for display only**, so the status card is not stuck on "Thinking…":

| CLI | What is read (read-only) |
|---|---|
| Claude (tmux) | its own session transcript `~/.claude/projects/<dir>/<session id>.jsonl` (`$CLAUDE_CONFIG_DIR` respected): thinking blocks, tool calls and results, model, token usage |
| agy | its conversation log `~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript_full.jsonl` (compact log as fallback): thinking, tool calls and results, token counts |
| Codex (tmux) | app-server protocol events it already sends: public reasoning summaries and commentary, tool items |
| OpenCode | its SQLite database, read-only: finished reasoning parts, tool parts, token usage |

- Thinking goes into the `<tg-thinking>` block of the native draft (private chats) and the 💭 part of the status card; tool steps into the timeline; the observed model, effort, context use and the working directory with its git branch into the card header and the final footer. When the side channel is silent, the draft still shows "Thinking… 12s" with a ticking counter; when the final arrives, the thinking stays folded above the answer.
- Narration text in the transcript is dropped: it is not shown and never used as the reply. Nothing is written: no hooks, no settings, no files of the CLI. The parsers are ported from botmux (`src/botmux/`, MIT).
- Best effort: if the transcript cannot be found, the card simply stays as before. At most 60,000 characters of CoT are shown per turn (then "…").
- `/cot off` hides it in a chat, `/cot on` shows it again, `/cot show` shows it once (this turn or the next), `/cot` tells the state. Bot option `cotEnabled: false` (global or per bot) turns the side channel off completely: nothing is read for new sessions.

### Usage numbers

Claude (tmux), agy and OpenCode report token usage and context size through the side channel above (not with `cotEnabled: false`); protocol agents (stream-json, Codex app-server, ACP) report as usual; other TUIs only through the [model proxy](plugins-proxy-decisions.md).

### Restarts

For a turn in progress, which sends have been made, whether a final was sent, and whether a reminder was issued are stored in `state.json`, with no dependence on transcripts. After a restart, tmux-type sessions reattach to the same status card and wrap up using the rules above once the screen goes idle. More in [Operations → Restarts](operations.md#restarts-do-not-interrupt-turns).

## `observe`: tgmux reads the CLI's output (intrusive)

The old behavior: Claude (tmux) gets `SessionStart` / `Stop` / `Notification` / `PreToolUse` / `PermissionRequest` hooks via `--settings`, and tgmux reads Claude's transcript, agy's transcript, OpenCode's SQLite, or the screen text, and streams the output as the reply; permissions and questions are turned into "Allow / Always allow / Deny" buttons via hooks, OpenCode loads a question plugin via `OPENCODE_CONFIG_CONTENT`, and agy questions require `tgmux agy-hook install` (which writes the global `~/.gemini/config/hooks.json`). Suitable for people who want live text streaming and don't mind tgmux intruding on the CLI. Set `"replyMode": "observe"`. `tgmux send` also works in this mode (proactive messages, attachments, @), but a final does not replace the streamed reply.

## Differences from botmux

- **@ mentions**: Telegram uses a user id (`tg://user?id=`) or `@username`; private chats don't enforce the pick-one-of-three rule.
- **Cards**: Telegram has no interactive cards, so `--card-json`, `card patch`, `--diff` collapsible panels, `--attention` boards, and `--urgent` escalation don't exist; the final answer is a single Markdown (rich or HTML) message, and formatting Telegram doesn't support is downgraded.
- **`--buttons`**: botmux uses `botmux ask` to block until answered; tgmux buttons don't block, and a click becomes the next message.
- **Turn end**: botmux's Claude relies on Stop / UserPromptSubmit hooks; tgmux's `send` mode only looks at the screen and protocol events, so the per-turn reminder is written into the envelope (not a hook-injected system-reminder).
- **No final delivered**: botmux falls back to the transcript's final text; tgmux never takes a reply from the transcript (it reads it only for the thinking display), so it instead "reminds once → explanation plus screenshot". Only protocol-type agents fall back to protocol text.
- **Auto-forwarding the final reply**: botmux's `replyDelivery: "transcript"` corresponds to tgmux's `observe`, but `observe` streams all output, not just the last message, and doesn't yet have the silent marker or the "don't forward once a final has been sent" handling.
- **Groups**: a Telegram bot cannot create groups, so `/g` uses Telegram's chat picker by default (or a forum topic, or your own account through MTProto); see [Groups](groups.md).
- **Primary / standby**: only the polling lease moves between machines; botmux also moves sessions, schedules and dashboard logins through an external store. See [History and hub](history-and-hub.md#primary--standby-daemons).
- **Progress**: in botmux, progress is a separate message by default (the card is updated only with the unified reply card); tgmux always writes it into the status card (a native draft in private chats), and only progress with an @, attachments, or buttons is a separate message.
