English | [繁體中文](README.zh-TW.md)

# tgmux

Bridge Telegram chats to [Claude Code](https://docs.anthropic.com/en/docs/claude-code): one chat (or forum topic) = one Claude session, with live-streamed replies.

Use Claude Code from Telegram. One private chat or one forum topic maps to one Claude session, and replies stream in real time. The design follows [botmux](https://github.com/deepcoldy/botmux) (the Lark/Feishu version); the code is a fresh, slimmed-down rewrite.

## Features

- **The agent sends its own replies (default `replyMode: "send"`)**: as in botmux, the agent delivers its answer with `tgmux send --response-kind final`; tgmux writes no hooks, reads no transcripts and does not touch the CLI's config files. See "Reply modes" below
- **Two run modes**
  - `tmux` (default, agent `claude`): interactive Claude running inside tmux, so you can `tmux attach` and see the real TUI. In the default `send` mode the turn end is read from the screen; only `observe` mode reads Claude's transcript, with turn boundaries reported by the `SessionStart`, `Stop` and `Notification` hooks.
  - `stream` (agent `claude-headless`): a long-lived `claude -p` process using stream-json. Structured events, no need to read the terminal screen.
- Works in private chats and in forum supergroup topics; each topic is an independent session
- Streaming replies: text updates live and is split automatically past 4096 characters; a status line sits above the reply (state, agent, elapsed time, current tool), with an expandable tool timeline (✓/✗) and thinking snippets below, and usage at the end
- Terminal screenshots: tmux-type agents can send a color terminal screenshot with `/screenshot`; while a turn runs, a fresh screenshot is posted every 10 seconds by default and the old one deleted, so the latest screen is always at the bottom (matches botmux; turn off with `/display hidden`)
- Permission approval: when Claude wants to run a tool, Telegram shows Allow / Deny buttons (tmux mode forwards the options shown in the TUI)
- Question forwarding: when the agent asks the user a question (Claude AskUserQuestion, Codex request_user_input, Antigravity ask_question, OpenCode question), Telegram shows option buttons and the answer goes back to the agent; Claude's permission prompts become Allow / Always allow / Deny buttons
- Usage: each runner reports token usage per turn (some CLIs also report cost and context window)
- Optional filesystem sandbox: set `"sandbox": true` on an agent to isolate the filesystem with bubblewrap (Linux), optionally without network; macOS `sandbox-exec` is implemented but untested
- Pricing and budgets: bring your own price table to estimate cost when the CLI does not report it; daily budget per chat / bot, a warning at 80% and new turns paused at 100% (admins can `/budget override`)
- The "⏹ Stop" button and `/stop` interrupt the current turn; the session is kept
- Images, files and voice: downloaded locally and the path handed to Claude
- `tgmux send`: the agent's reply tool (progress / final / auxiliary, @mentions, attachments, clickable options, `--dm caller` private messages)
- Session persistence: after a daemon restart, stream mode continues with `--resume` and tmux mode re-attaches to the tmux session that is still running
- User allow-list (`allowedUsers`)
- Session management: `/sessions` lists and restores closed sessions, `/resume`, `/retry`, `/rename` (syncs the Claude / Codex session name; with no name, lets Claude pick one itself), `/restart`, `/fork` (branches into a new topic and inherits context; queued while the source is busy), `/forklist`
- Admin commands: `/admin users|pair|revoke|promote|demote|sessions|kill` manage users and all sessions right from Telegram
- Per-turn rotating IPC credentials: `tgmux send` and friends can act on the chat only while a turn is running (plus a grace period after it ends)
- Usage ledger: each turn's token usage is written to `~/.tgmux/usage/`; the reply footer shows input / output tokens and context usage; available via `/usage`, `tgmux usage` and the dashboard "Usage" page
- Scheduled tasks: `/schedule` and `tgmux schedule` (cron, `every 2h`, `30m`, `每天9:00` ("every day 9:00"), `--until-done` follow-ups); work calendar, Bash preconditions, a new topic per run, per-task agent / model, consecutive-failure notifications, run history; message triggers (a message in a group or from another bot fires a task); the dashboard can add, edit and preview
- `/g`: one dedicated space per task (a new topic, or optionally a real group created with your own account), the whole space being one session; `--start` begins work right away, `--agents` brings in other bots, `--dir` / `--branch` bind a directory and git worktree, automatic titles; `/t`, `/tw`, and `/reply-mode` in private chats
- One daemon runs several bots that divide the work in the same group; `tgmux bots` and `tgmux handoff` let bots hand off to each other; group context sharing (a bot that gets called first catches up on group messages it missed; each group can toggle it with `/context-sharing`), `/introduce` for self-introduction; with a hub connected, `tgmux bots` also lists bots on other machines
- Workflows v2: multi-step flow graphs (parallel, conditional branches, loops, manual approval buttons, per-node bot / agent / model / directory, a new topic per node, outputs passed downstream, a progress board, resume after restart), `/workflow run <name>`, `/workflow new <goal>` (the agent drafts it, you confirm with buttons), a workflow library and a dashboard flow chart
- Plugins: installable packages (`tgmux plugin install`) that add slash commands, skills, MCP servers and a supervised host service, enabled per bot; see [docs/plugins-api.md](docs/plugins-api.md)
- Model proxy: an optional local proxy in front of the model APIs (Anthropic / OpenAI protocols) with per-session tokens, upstream fallback, keys in the encrypted secret store and a dashboard page; agents opt in with `agents.<id>.options.modelProxy`
- Decision board: an agent asks for a human decision with `tgmux decide ask`; the card with option buttons goes to a steward chat, the answer flows back into the session, and the dashboard "Decisions" page lists them
- Languages: English and Traditional Chinese for chat replies, menus, CLI and dashboard; `/lang` per chat (see "Language")
- Several machines: a central hub shares message history and the bot roster; tokens and client certificates rotate without restarts, optional mutual TLS, rate limits shared across hub processes, and primary / standby daemons (see "Central hub")
- Full-text search over message history (`tgmux history --query`, hub `/v1/search`; even two-character Chinese terms are found); reply to (quote) a message and then address the bot, and the bot sees the quoted content and attachments

## Installation

```bash
git clone <this repo> tgmux && cd tgmux
npm install && npm run build
npm link            # optional: put the `tgmux` command on your PATH
```

Requires Node.js 20 or later, tmux (needed by tmux-type agents), and at least one installed and logged-in AI CLI (`claude`, `codex`, `agy`, ...).

## Quick start

```bash
tgmux setup      # interactive setup, just follow the prompts
tgmux doctor     # check the environment
```

`tgmux setup` walks through these steps:

1. **Create a bot**: explains how to create one with `/newbot` in @BotFather, asks you to paste the token (hidden as you type) and verifies it with `getMe` (goes through `HTTPS_PROXY` / `TGMUX_PROXY`). The token is stored in `~/.tgmux` with mode 600; never put it in a repo.
2. **Pick the default agent**: lists `config.agents` and marks which CLIs were found on your PATH.
3. **Pick the default working directory** and the **permission mode** (`default`, `acceptEdits`, `plan`, `bypassPermissions`).
4. **Pairing**: while the allow-list is still empty, prints a one-time pairing code (valid for 10 minutes).
5. Asks whether to start in the background right away.

Once the daemon is up, send a private message to the bot from your own Telegram account:

```
/pair ABCD-EFGH
```

On success your user id is added to `allowedUsers`, and the first person to pair also becomes an admin (`admins`). To add others, run `tgmux pair` on the host to generate a new pairing code. Only a hash of the code is stored; it is void once used or expired. The same person who guesses wrong 5 times in a short period is temporarily blocked, and a code is invalidated after 10 wrong attempts in total.

Group usage: turn privacy mode off with `/setprivacy` in BotFather (so the bot can see messages that do not @ it), create a supergroup with Topics enabled and add the bot; each topic is an independent session.

### Scripted setup

```bash
echo "$BOT_TOKEN" | tgmux setup --non-interactive --token-stdin \
  --agent claude --cwd ~/projects/app --permission-mode acceptEdits \
  --allowed-users 123456789 --start
```

You can also provide the token via the `TGMUX_BOT_TOKEN` environment variable. See `tgmux setup --help` for all options.

### config.json

| Field | Default | Description |
|---|---|---|
| `allowedUsers` | `[]` | Telegram user ids allowed to use the bot; an empty array denies everyone. Usually added automatically by `/pair` |
| `admins` | `[]` | Admins (a subset of `allowedUsers`); the first person to pair is added automatically |
| `defaultCwd` | `~` | Working directory for new sessions |
| `defaultMode` | `stream` | `stream` or `tmux` |
| `permissionMode` | `acceptEdits` | Passed to `claude --permission-mode` |
| `claudeBin` | `claude` | Claude Code executable |
| `extraArgs` | `[]` | Extra arguments added every time claude is launched |
| `idleMinutes` | `30` | How long an idle stream-mode process lives before being stopped (the session is kept and resumed next time) |
| `editIntervalMs` | `1500` | Minimum interval between two edits of a streaming message |
| `agents` | built-in list | Customize or override agents: `{"id": {"driver": "tui", "command": ["opencode"], "options": {...}, "sandbox": false}}`, see "Supported CLIs" below |
| `replyMode` | `send` | How answers get back to Telegram. `send`: the agent replies itself with `tgmux send`, and tgmux does not touch the CLI (no hooks, no transcript reading); `observe`: the old behaviour, where tgmux reads the CLI's output and forwards it (intrusive, see "Reply modes") |
| `showUsageInFooter` | `true` | When the CLI reports usage, show input / output tokens and context usage at the end of the reply |
| `streamMode` | `auto` | Streaming method. `auto`: private chats use Telegram's native streaming (`sendRichMessageDraft`: status line with live seconds, tool steps, a `<tg-thinking>` thinking block and the reply text, with a native stop button), and `sendRichMessage` leaves the full reply when the turn ends; groups edit an HTML message. `edit`: always edit messages. `draft`: private chats stream with `sendMessageDraft` (HTML) and finish with an HTML message. `rich`: use Rich Messages everywhere (private chat streaming same as `auto`). When a chat rejects a draft method (400 / 404), it degrades automatically (rich draft → HTML draft → edit), logged once per chat |
| `screenshot` | auto-detected | Terminal screenshots: `fonts` (font file paths for `mono`, `cjk`, `emoji`), `fontSize` (default 14), `scale` (default 1.5), `intervalMs` (live screenshot interval, default 10000); see "Status bar and terminal screenshots" below |
| `timezone` | host timezone | IANA timezone used by scheduled tasks (e.g. `Asia/Taipei`); the `TGMUX_TIMEZONE` environment variable takes precedence |
| `locale` | `en` (see "Language") | UI language: `en`, `zh-TW` or `auto`; can also be set per bot with `bots[].locale` |
| `bots` | none (single bot) | Multiple bots, see "Multi-bot collaboration" below; `tgmux setup --add-bot` guides you through adding one |
| `groupContext` | `{"enabled": true, "maxMessages": 20, "maxChars": 4000}` | Group context sharing: when called, first catch up on group messages missed since the last reply (requires message history to be on) |
| `workCalendar` | `~/.tgmux/work-calendar.json` | Holiday list file used by `--workdays`; format in "Scheduled tasks → Work calendar" |
| `dashboard` | `{"enabled": true, "host": "127.0.0.1", "port": 7895}` | The admin dashboard; you can also set `publicUrl` (the URL behind a reverse proxy) and `termLinkMinutes` (minutes a writable-terminal link stays valid, default 60) |
| `ipc` | `{"turnGraceSeconds": 120, "sessionSecret": "grace"}` | Per-turn IPC credentials: how many more seconds a credential stays valid after the turn ends; when the session secret may act on the chat (`grace`: during a turn and the grace period, `always`: old behaviour, `never`: only per-turn credentials are accepted); `secretInEnv: true` keeps the long-lived secret in the CLI's environment variables (not passed by default); `restartWindowMinutes` (default 30) is how long a credential for a turn that was in flight before a daemon restart remains usable, `0` means do not persist. See "Security" below |
| `pricing` | none | Price table (inline object or JSON file path), used to estimate cost when the CLI reports none; see "Pricing and budgets" below |
| `budgets` | none | Daily budgets: `{"chatDaily": {"usd": 5}, "botDaily": {"usd": 20, "tokens": 50000000}, "chats": {"<chatId>": {...}}, "bots": {"<bot name>": {...}}, "warnAt": 0.8}` |

To go through a proxy, set `HTTPS_PROXY` (or `TGMUX_PROXY`).

## Language

tgmux speaks English and Traditional Chinese (`en`, `zh-TW`).

- **Per chat**: `/lang en|zh-TW|auto|reset` sets the UI language of the current chat (`reset` removes the chat override).
- **Config**: `locale` sets it globally, and `bots[].locale` per bot. Values: `en` | `zh-TW` | `auto`. `auto` follows the Telegram app language of the sender: `zh*` becomes `zh-TW`, anything else becomes `en`.
- **Priority**: chat > bot > global > default.
- **Default**: a fresh install defaults to English (or Traditional Chinese if `LANG` / `TGMUX_LOCALE` starts with `zh`). An existing config without `locale` keeps Traditional Chinese, so upgrades do not change what you see.
- **CLI output** follows the config `locale`, or `LANG` when it is unset.
- **Dashboard**: there is a language switch in the header.
- **Agent-facing prompts**: the routing prompts given to the agent follow the chat language.

## Running and operations

```bash
tgmux start -d           # run in the background, logs go to ~/.tgmux/logs/tgmux.log
tgmux status             # daemon state, keep-alive method, current sessions (--json: machine-readable, includes busy)
tgmux logs [-f] [-n 50]  # view logs (-f keeps following)
tgmux stop | restart
tgmux start              # run in the foreground
tgmux start --console    # no Telegram; simulate a chat in the terminal, handy for testing
tgmux list               # list sessions
tgmux attach <id prefix>    # enter a tmux-mode session (press Ctrl-b d to leave)
tgmux dashboard          # print the dashboard login link (the first line is just the link)
tgmux dashboard rotate   # rotate the token; old links, logged-in browsers and terminal links all stop working
```

### Start on boot, restart on crash

```bash
tgmux service install            # installs a user unit if systemd --user exists, otherwise adds one crontab line
tgmux service install --dry-run  # only print what would be written
tgmux service uninstall
```

- **systemd**: writes `~/.config/systemd/user/tgmux.service` (`Restart=on-failure`); once enabled, `tgmux start/stop/restart` use `systemctl --user` instead. To keep running after you log out of a server, run `sudo loginctl enable-linger $USER` once.
- **cron**: calls `scripts/run.sh` every 5 minutes and starts the daemon if it is not running. After `tgmux stop` it is not brought back by cron until you run `tgmux start` again.
- Both methods read `~/.tgmux/env` (`KEY=VALUE`, one per line); put `PATH` (the directories of node, claude, etc.) and `HTTPS_PROXY` there. Set this file's mode to 600.
- With a non-default `TGMUX_HOME`, the unit name carries a hash, so several instances can coexist.

`tgmux doctor` checks the Node version, tmux, each agent's executable and `--version`, whether the token exists (it is not printed), whether Telegram is reachable through the proxy, the socket path length, file permissions inside `~/.tgmux`, and systemd/cron status; every failure comes with a fix. Add `--offline` if you do not want it to use the network.

## Chat commands

| Command | Effect |
|---|---|
| `/new [path]` | Start a new session |
| `/stop` | Interrupt the current turn |
| `/status` | Show session status |
| `/cd <path>` | Change the working directory (starts a new session, because Claude's history is stored per directory) |
| `/mode stream\|tmux` | Switch run mode |
| `/attach` | Show the tmux attach command |
| `/term` | Get a writable web terminal link (always sent by private message, never posted in a group) |
| `/close` | Close the session (history is kept; come back later with `/resume`) |
| `/sessions` | List running and recently closed sessions of this chat (all topics included); closed ones have a "▶ Resume" button |
| `/resume [id]` | Restore a closed session: same agent, directory and CLI session (tmux-type ones are re-attached or restarted with resume). Without an id it restores the most recently closed one here; when a session already exists here, `/resume` without an id is passed to the CLI as is. With the full session id from another chat, it copies the session here like `/fork` |
| `/retry` | Resend the session's previous message (10-second cooldown; `/stop` first if it is running) |
| `/rename <name>` | Name the session; shown in `/status`, `/sessions`, the dashboard and `tgmux list`. While the CLI is running it also syncs its own session name: Claude (tmux) gets `/rename <name>` (sent after the turn ends if one is in progress), Codex uses the app-server's `thread/name/set`; other CLIs only change tgmux's name. `/rename` **without a name** (Claude tmux, when idle): passes `/rename` to Claude as is, Claude names the conversation itself, and tgmux reads the `custom-title` back from the transcript and stores it as the session name (matches botmux's bareRenamePassthrough); other agents just get the usage |
| `/restart` | Restart the CLI process and continue the original context with resume |
| `/fork <task>` | Fork a new session and use the task as its first message. Claude uses `--resume <id> --fork-session`, Codex uses `thread/fork`, inheriting the full context; other CLIs get a summary of the original session's recent conversation attached. In forum supergroups (the bot needs the manage-topics right) and private chats with topics enabled it creates a new topic; in other chats the new session replaces the current one (the original can be reached with `/resume`) |
| `/forklist` | List sessions forked from the current one: status, how context was inherited, topic link (supergroups) |
| `/cot on\|off` | Show or hide the tool timeline and thinking snippets in replies, for the whole chat (the status line is still shown) |
| `/screenshot` (`/shot`) | Send a current terminal screenshot (tmux-type agents) |
| `/display screenshot\|hidden` | Live-screenshot switch for this session (persisted, on by default): while a turn runs, post a new screenshot every 10 seconds and delete the previous one |
| `/usage` | Token usage of the current session and of this chat today and over the last 7 days |
| `/budget` | How much of today's budget is used; admins can `/budget override` to lift this chat's limit for today and `/budget clear` to restore it |
| `/schedule …` | Scheduled tasks: `/schedule 每天9:00 content` adds one (accepts options such as a new topic, silent, `--workdays`, `--if '…'`), `/schedule list`, `/schedule runs <id>`, `/schedule update <id> --…`, `/schedule remove\|pause\|resume\|run <id>` manage them |
| `/bots` | List this daemon's bots and whether they are in this chat; with a hub connected, also lists bots on other machines |
| `/workflow …` | `/workflow list`, `/workflow run <name> [param=value …] [input text]`, `/workflow new <goal>`, `/workflow status`, `/workflow runs`, `/workflow cancel <runId>`, `/workflow save …`; see "Workflow" below |
| `/context-sharing on\|off\|default` | Group context sharing switch for this group (overrides the global setting); without an argument it shows the current state |
| `/g [name] [options]` (`/group`) | One dedicated space per task (a new topic or a real group), see "One task, one space" below |
| `/t [title]`, `/tw [title]` | Open a new topic and session in this forum group; `/tw` creates a git worktree first |
| `/reply-mode chat\|topic\|group` | How each new message in a private chat opens a session |
| `/lang en\|zh-TW\|auto\|reset` | UI language of this chat, see "Language" |
| `/workspace` | Admin: make the current forum group the `/g` workspace |
| `/admin …` | Admin only (`admins`), see below |
| `/introduce` | The bot introduces itself: which agent it uses, what it can do, how to call it, and the other bots of the same daemon; it warns you when privacy mode is on |

Any other message starting with `/` is passed to Claude as is.

**Quoted messages**: when you reply to (quote) a message and then address the bot, the prompt is prefixed with "The user quoted message #N (who): "content""; if the quoted message has images or files they are downloaded too and the paths are handed to the agent (up to 20 MB each, same as ordinary attachments). The automatic "topic opening" in forum topics does not count as a quote.

### Admin commands (`/admin`)

Admins only; everyone else is refused and the attempt goes to the audit log. Changes are written back to `config.json` with the same atomic write as pairing (other fields are preserved) and take effect immediately, no restart needed.

- **Per-bot admins**: a bot with `bots[].admins` set only honors its own list (without it the global `admins` is used). On such a bot `/admin promote|demote` edit its own list, and `/admin sessions|kill` only see its own sessions; `/admin revoke` always removes from every list.
- **The command menu depends on identity**: everyone sees the normal commands; admins additionally see `/admin` in their private chat with the bot (Telegram `BotCommandScope`, `scope: chat`). It updates immediately after promote / demote / revoke and after the first pairing. The menu in groups does not depend on identity (Telegram can only distinguish "group administrators", which differ from tgmux admins); you can still type `/admin` directly in a group.

| Command | Effect |
|---|---|
| `/admin users` | List `allowedUsers` (★ marks admins), and each bot's own list |
| `/admin pair` | Generate a one-time pairing code, always sent to you by private message (even when used in a group, the code is not posted there); if you have not messaged the bot privately yet it asks you to send `/start` first |
| `/admin revoke <userId>` | Remove from `allowedUsers`, `admins` and every bot's list; refused from the next message on. You cannot remove yourself, nor the last admin |
| `/admin promote <userId>` / `demote <userId>` | Make / stop being an admin (the person must already be in `allowedUsers`; the last admin cannot be demoted) |
| `/admin sessions` | Running sessions across all chats and all bots (bots with their own admin list only list their own) |
| `/admin kill <id>` | Close a session in any chat (id prefix, must be unique) |

## Reply modes (`replyMode`)

### `send` (default): the agent replies with `tgmux send`

Same as botmux's default mode: users can't see the terminal in Telegram, so the agent has to run `tgmux send` itself to deliver its answer. tgmux **does not intrude on the CLI**:

- It writes no hooks (no hook `--settings`, no global hook installed for agy, no OpenCode plugin loaded), does not read transcripts or the CLI's database as the reply, and does not modify user or global settings.
- It only uses flags and environment variables that the CLI officially supports and that apply to this process alone: for Claude, `--append-system-prompt` (routing rules), `--plugin-dir` (tgmux's skills, placed in `$TGMUX_HOME/plugins/claude`), `--session-id` (tgmux assigns the session id itself and resumes with `--resume` after a restart, so no SessionStart hook is needed), `--allowedTools 'Bash(tgmux send:*)' …`, and `CLAUDE_ENV_FILE` (pointing to `$TGMUX_HOME/run/claude-env.sh`, so Claude's Bash tool can still find `tgmux` after a login shell resets PATH); for agy, `AGY_CLI_OSC7501` (a status signal the CLI emits itself) and `--settings '{"permissions":{"allow":["command(tgmux send)", …]}}'` (agy applies `--settings` to this session only and never saves it; without it agy asks before every `tgmux send`, even in `auto` mode; the allow list covers `tgmux send|history|skill|bots`; leave it out with agent option `"allowTgmux": false`, or pass your own `--settings` in `args`, which then replaces it).

**`tgmux send`** (full reference: `tgmux skill show tgmux-send`)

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

**Instructions for the agent**: Claude gets `<tgmux_routing>` from the system prompt (how to reply, reply kinds, the silent marker, @ rules) and the four skills `tgmux-send`, `tgmux-history`, `tgmux-schedule`, and `tgmux-bots` from `--plugin-dir`. Codex gets the same routing rules from the thread's developer instructions; other CLIs get the routing rules in the first message of the session and read skill content with `tgmux skill show <name>`. Every message is wrapped in a short envelope: the first message of a session has `<session_id>`, `<chat>`, `<sender>`, and `<attachments>`; after that there is only a one-line `<tgmux_reminder>` and `<sender>`. The CLI's own slash commands (for example `/compact`) are sent as-is, with no envelope and no expected reply.

**How a turn ends** (tmux type, no Stop hook): sending a message starts the turn; the end is detected from the screen: the screen has not changed for a few seconds, the CLI's input box is visible, and there is no "esc to interrupt" (Claude), or the CLI's own OSC 7501 status (agy). When the turn ends:

1. A final was sent → the turn is complete.
2. A `TGMUX_NOTHING_TO_SEND` line appeared on screen (the message was not addressed to it, or it already answered fully with a regular send) → silent end, and the status card is removed.
3. Neither → a reminder is pasted into the CLI once, asking it to deliver with `tgmux send --response-kind final` or print the silent marker; if there is still neither, the chat receives an explanation and a terminal screenshot, and the turn ends.

Permission prompts and menus (Claude's "Do you want to proceed?" and AskUserQuestion menus, agy's approval dialogs) are detected from the screen (agy: its OSC 7501 `blocked` state); Telegram shows "🔐 <agent> is waiting for you: <what it asks>" with the CLI screen and matching number buttons, and pressing one sends the keystroke. For a menu without numbers (agy), the Enter button is labelled with the highlighted option.

**Terminal-less (protocol) agents** (`claude-headless`, `codex`, `codex-headless`, ACP): they are protocol clients to begin with, so this is not intrusion, and tools and thinking are still shown on the status card from protocol events. The reply is still defined by the `tgmux send` final; if the agent doesn't send one, the protocol's own final text is used as a fallback (footer labeled "protocol final output"), and the reminder/explanation flow above applies only when the protocol has no text either.

**Usage**: `send` mode does not read transcripts, so token usage and context size for Claude (tmux) and agy do not appear in the footer or the usage ledger; protocol agents (stream-json, Codex app-server, ACP) report as usual.

**Restart**: for a turn in progress, which sends have been made, whether a final was sent, and whether a reminder was issued are stored in `state.json`, with no dependence on transcripts. After a restart, tmux-type sessions reattach to the same status card and wrap up using the rules above once the screen goes idle.

**Test isolation**: `TGMUX_TMUX_SOCKET` lets a test daemon use a different tmux server (default `tgmux`), so it doesn't share a server's global environment with the running daemon.

### `observe`: tgmux reads the CLI's output (intrusive)

The old behavior: Claude (tmux) gets `SessionStart` / `Stop` / `Notification` / `PreToolUse` / `PermissionRequest` hooks via `--settings`, and tgmux reads Claude's transcript, agy's transcript, OpenCode's SQLite, or the screen text, and streams the output as the reply; permissions and questions are turned into "Allow / Always allow / Deny" buttons via hooks, OpenCode loads a question plugin via `OPENCODE_CONFIG_CONTENT`, and agy questions require `tgmux agy-hook install` (which writes the global `~/.gemini/config/hooks.json`). Suitable for people who want live text streaming and don't mind tgmux intruding on the CLI. Set `"replyMode": "observe"`. `tgmux send` also works in this mode (proactive messages, attachments, @), but a final does not replace the streamed reply.

### Differences from botmux

- **@ mentions**: Telegram uses a user id (`tg://user?id=`) or `@username`; private chats don't enforce the pick-one-of-three rule.
- **Cards**: Telegram has no interactive cards, so `--card-json`, `card patch`, `--diff` collapsible panels, `--attention` boards, and `--urgent` escalation don't exist; the final answer is a single Markdown (rich or HTML) message, and formatting Telegram doesn't support is downgraded.
- **`--buttons`**: botmux uses `botmux ask` to block until answered; tgmux buttons don't block, and a click becomes the next message.
- **Turn end**: botmux's Claude relies on Stop / UserPromptSubmit hooks; tgmux's `send` mode only looks at the screen and protocol events, so the per-turn reminder is written into the envelope (not a hook-injected system-reminder).
- **No final delivered**: botmux falls back to the transcript's final text; tgmux does not read transcripts for tmux-type agents, so it instead "reminds once → explanation plus screenshot". Only protocol-type agents fall back to protocol text.
- **Auto-forwarding the final reply**: botmux's `replyDelivery: "transcript"` corresponds to tgmux's `observe`, but `observe` streams all output, not just the last message, and doesn't yet have the silent marker or the "don't forward once a final has been sent" handling.
- **Progress**: in botmux, progress is a separate message by default (the card is updated only with the unified reply card); tgmux always writes it into the status card (a native draft in private chats), and only progress with an @, attachments, or buttons is a separate message.

## Status bar and terminal screenshots

Each turn's reply is split into a status bar and content:

```
🔵 Replying · claude · 1m05s · 🧩 1 subtask running
┃ …12 more tools
┃ ✓ Read: src/reply.ts
┃ ✗ Bash: npm test
┃ ▸ Edit: src/status.ts          ← expandable quote block
┃ 💭 Let me see why the test fails first…          ← thinking snippet (when the CLI provides it)

(reply content)

Input 12k · Output 1.2k · Context 45k/200k (23%)
```

- Statuses (colors follow botmux card header colors): 🔵 thinking / running a tool / replying, 🟡 waiting for your response (permission or question), 🟢 done, 🔴 error, 🟠 interrupted. Elapsed time updates automatically (every 5 seconds in private chats, every 10 seconds in groups).
- **No progress for a long time**: if a running turn produces no output, tool, or thinking events for more than 2 minutes (time spent waiting for your response doesn't count), the status changes to "⚠️ No progress for a long time · last action 3m ago", and below it are listed buttons you can try (📸 check whether the screen is stuck on a confirmation prompt, 🖥 open the terminal, 🔄 restart the CLI, ⏹ stop and then 🔁 retry), including an extra 🔄 Restart CLI (equivalent to `/restart`, keeps context).
- **Subtask count**: while Claude's Task / Agent tools (sub-agents) are still running, the status bar shows "🧩 N subtasks running". Codex collab agents are only counted once the runner reports collab tool events (currently the Codex runner does not forward such events).
- Tool results (✓ / ✗) come from Claude (stream-json and the tmux transcript), Codex, ACP, and best-effort parsing of screen-scraped TUIs (see "Supported CLIs"). Thinking snippets come from Claude's thinking, Codex's reasoning summary, ACP's thought, and Gemini's on-screen "⠏ topic (esc to cancel…)". `/cot off` hides the tool timeline and thinking snippets.
- Long replies are split into multiple messages, with the status bar at the start of the last one; content is never truncated because of the status bar.
- Buttons while running: ⏹ Stop, 📸 Screenshot, 🖥 Terminal (tmux-type agents; 🖥 follows the `/term` flow, and links are always sent privately). After finishing: 🔁 Retry, 📸 Screenshot.

**Terminal screenshots** (tmux-type agents): the screen is captured with `tmux capture-pane -e` and drawn into a PNG with `@napi-rs/canvas` (dark theme, 16 / 256 / true color, bold, CJK characters take two cells).

- `/screenshot` sends one screenshot; pressing 📸 after the turn ends does the same.
- The cursor position is drawn as a block (`#{cursor_x},#{cursor_y}`; not drawn when the cursor is hidden); OSC 8 hyperlinks are drawn as blue underlined text (the URL itself does not appear in the image).
- When the pane is scrolled up in copy mode, the screenshot shows the scrolled-to portion (`#{scroll_position}`), and the caption says "Scrollback view (N lines up)".
- Symbols that no font on the host has (for example Claude Code's ⏵⏵, or ⏺ which only color emoji fonts have) are replaced with similar legacy characters (⏵→▶, ⏴→◀, ⏺→●, ⎿→└, ✻/✶→*…) so no tofu boxes appear; when a font has them, they are kept as-is (determined with `fc-list`; without fontconfig, always replaced).
- Terminal-less (remote protocol) agents (`claude-headless`, `codex-headless`, the various ACP agents) have no screen: `/screenshot`, 📸, and `/display` simply explain this instead of pretending a screenshot failed.
- Live screenshots (on by default for tmux-type sessions, turned off with `/display hidden`, stored per session; change the default with `screenshot.defaultMode`): while a turn runs, every 10 seconds a fresh screenshot is posted first and then the previous one is deleted (`screenshot.update: "resend"`, the default), so the latest screen is always at the bottom of the chat; if deletion fails (older than 48 hours, or the group has no permission) it falls back to editing in place, and `screenshot.update: "edit"` always edits in place. It updates once more 1 second after you send a message or press a button; if the screen hasn't changed, no update is made. In groups, at most one per 10 seconds, sharing the 20-messages-per-minute quota with the status bar's per-second updates. When the turn ends, the last screenshot is left in place (without buttons) and then the final reply is sent, so the reply is the last message. Pressing 📸 while running toggles this switch.
- Screenshot uploads to the same chat are at least 3 seconds apart.
- `@napi-rs/canvas` is an optional dependency (`npm install` installs it by default; prebuilt binaries exist for the platform). If it isn't installed or fails to load, the screenshot falls back to a `<pre>` text screen. Set `TGMUX_NO_CANVAS=1` to force text.
- Fonts are not bundled with the project. They are searched for in this order: `screenshot.fonts` in `config.json`, the environment variables `TGMUX_FONT_MONO` / `TGMUX_FONT_CJK` / `TGMUX_FONT_EMOJI`, `~/.tgmux/fonts/`, common system paths (DejaVu Sans Mono, Noto Sans CJK, Noto Color Emoji, macOS's Menlo / PingFang), and finally `fc-match`. On Debian / Ubuntu you can install `fonts-dejavu-core fonts-noto-cjk fonts-noto-color-emoji`.

## Restarts don't interrupt turns

- `replyMode: "send"` (default) does not depend on transcripts; see "Reply modes → Restart". The following describes `observe` mode behavior.
- When the daemon receives SIGTERM, it first flushes pending edits; the turn in progress (reply message id or draft id, start time, position in Claude's transcript) is stored in `state.json`.
- After a restart, Claude tmux sessions reattach to the same reply message (or the same draft) and re-read the transcript from the start of the turn (nothing missed, nothing duplicated), with elapsed seconds counted from the original start time. If Claude finished answering while the daemon was down and the Stop hook couldn't be delivered, the turn is wrapped up using the transcript's end-of-turn records (`stop_hook_summary` / `turn_duration`) or screen idleness.
- codex (tmux) and the other tmux TUIs keep the open turn too, bound to the same reply: Codex replays the turn's items from `thread/resume` (and keeps following it if it is still running, or ends it as recorded); agy / OpenCode re-read their transcript / database from the turn's start; screen-scraped TUIs only pick up lines that appear after the reattach. A turn whose pane is gone is marked "interrupted". The processes of terminal-less agents exit with the daemon, so on shutdown the reply is simply marked interrupted.
- Codex, first turn of a new conversation: Codex saves nothing resumable (no rollout) until that turn completes, so `thread/resume` fails after a restart. If the app-server in tmux is still running and still has the thread loaded, tgmux rejoins that thread (a metadata-only resume, or else it polls `thread/read` until the turn ends and then subscribes); if the app-server is gone too, a new conversation is started and the open reply ends with an error that says so; use /retry to send the message again. This applies in both reply modes.
- `tgmux stop` / `tgmux restart` warn and wait (up to 60 seconds) when a turn is in progress; `--force` doesn't wait; you can check `busy` first with `tgmux status --json`.

## Rich Messages (`"streamMode": "rich"`)

Bot API 10.1 added `sendRichMessage` / `sendRichMessageDraft` (grammY 1.48 already has the types), and `editMessageText` can also carry `rich_message`. After setting `"streamMode": "rich"`:

- Replies are sent as Rich Markdown: the agent's original Markdown (headings, tables, lists, task lists) is rendered natively by Telegram, a single message holds up to about 30,000 characters, and long replies rarely need splitting. The status bar stays at the top.
- To keep ordinary text as written, `$` (formulas), `||` (spoilers), and `==` (highlights) outside code are escaped, and unrecognized `<tags>` are converted to text.
- In private chats the body is streamed with `sendRichMessageDraft` and the full message is sent at the end; in groups the same rich message is edited directly.
- When the server doesn't recognize these methods (for example an older self-hosted Bot API server), that message is resent as regular HTML and all later replies use HTML directly; when the content is rejected, only that message falls back to HTML.

## Supported CLIs

Switch with `/agent <id>`. For tmux types you can `/attach` or `/term` to see the real TUI; terminal-less types use a structured protocol.

| id | Method | Output source | Status |
|---|---|---|---|
| `claude` | tmux TUI | `send`: `tgmux send` + screen-based turn detection; `observe`: transcript + hooks | Tested |
| `codex` | app-server + tmux TUI | JSON-RPC | Tested |
| `agy` | tmux TUI | `send`: `tgmux send` + OSC 7501; `observe`: transcript + OSC 7501 | Tested (observe) |
| `opencode` | tmux TUI | OpenCode's SQLite (`opencode.db`); falls back to screen diff when `sqlite3` or `python3` is missing | Tested (SQLite path, via python3) |
| `cursor` | tmux TUI (`cursor-agent --trust`) | Screen diff (tool ✓ / ✗, thinking: generic rules) | Untested |
| `kimi` | tmux TUI (`PI_PROGRAM_STATUS=1`, OSC 7501) | Screen diff | Untested |
| `copilot` | tmux TUI | Screen diff | Untested |
| `gemini` | tmux TUI | Screen diff (tool ✓ / ✗, thinking: Gemini rules) | Untested (tested with screen samples) |
| `grok` (profile `grok`) | tmux TUI | `send`: `tgmux send`; screen diff | Tested (one short conversation) |
| `pi` / `codebuddy` / `kiro` / `qwen` (same-name profiles) | tmux TUI | Screen diff | Untested (not installed locally) |
| `claude-headless` / `codex-headless` | stream-json / app-server stdio | Structured events | Tested |
| `agy-acp` / `opencode-acp` / `gemini-acp` / `qoder-acp` | ACP | Structured events | agy tested |

**Tools and thinking for screen-scraped TUIs** (`generic`, `cursor`, `gemini` profiles): there is no transcript to read, so they are inferred on a best-effort basis from the per-second screen diff, with deliberately conservative rules: a line counts as a tool only if it has both a status symbol and a known tool name, for example Gemini's "✓ ReadFile package.json" and "x Shell npm test" (⊷ / o / ? mean running, and the result is filled in when it later becomes ✓ or x), while the generic rule only recognizes "✓ / ✗ + Read / Write / Edit / Bash / Shell / Grep…". Ordinary "- list items" and "x = 1" are not treated as tools. Thinking snippets are taken from "⠏ topic (esc to cancel…)" and "Thinking: …". Lines recognized this way no longer appear in the reply body. You can add your own rules in the agent's `options`: `toolPattern` (a regular expression with named groups `status`, `name`, and `args`; for status, ✓ / ok / done count as success, ✗ / x / fail / error count as failure, and anything else counts as running) and `thinkingPattern` (group `text`, or the first group).

`options` for TUI-type agents: `model` (the model flag passed to the CLI), `args` (an array of extra arguments; the global `extraArgs` applies only to Claude), `readyPattern` (overrides the screen rule for "input box ready"). cursor's `force`, kimi's `auto`, copilot's `allowAllTools`, and gemini's `yolo` turn on their respective "no approval" flags, and are off by default. Codex's `requestUserInput: true` lets the app-server ask the user questions even in normal mode (`--enable default_mode_request_user_input`).

### Question forwarding (Ask)

When an agent asks a question, the chat shows a question message, one question at a time:

- Single choice: click an option to submit; multiple choice: click options to toggle ✅, then press "Submit"
- "✏️ Other" or a plain-text question: send a text message as the answer (that text is not passed to the agent as a new message)
- "Skip", or no answer within 30 minutes: the agent receives "the user did not answer"

| CLI | How it is wired |
|---|---|
| Claude (tmux) | tgmux adds a `PreToolUse` hook via `--settings` (intercepting only `AskUserQuestion`); the hook waits for the Telegram answer and returns it via `updatedInput.answers`; the TUI no longer draws the menu |
| Claude (stream-json) | `can_use_tool` control request, answered with `allow` + `updatedInput.answers` |
| Codex | The app-server's `item/tool/requestUserInput` request, answered by question id |
| Claude permission prompts (tmux) | The same `--settings` adds a `PermissionRequest` hook: when Claude is about to show a permission dialog, Telegram shows "✅ Allow / ✅ Always allow (this session) / ❌ Deny", and the result is returned via the hook's `decision` (verified on 2.1.346). "Always allow" applies the `permission_suggestions` that Claude itself provides, but always restricted to this session only (`destination: "session"`), without writing to user or project settings files; note that Claude's suggestion is sometimes "switch this session to acceptEdits mode". If nobody presses a button within 15 minutes, it is denied. If the daemon is unreachable or the turn has ended, the hook outputs nothing and Claude shows the terminal dialog as usual; the original Notification + on-screen option buttons remain as a fallback. To opt out, set `"options": {"permissionHook": false}` on the agent |
| OpenCode (tmux) | tgmux generates a plugin `~/.tgmux/run/opencode/tgmux-ask.js`, loaded only through `OPENCODE_CONFIG_CONTENT` of this CLI process (OpenCode merges it with your config and the plugin lists are added together, without touching `~/.config/opencode`). When the plugin receives `question.asked` it calls `tgmux hook ask-opencode`, the answer is returned via `/question/{id}/reply`, and "Skip" uses `/reject`. Plugin loading was verified with `opencode debug config` (1.19.4); **the actual question flow has not yet been run end to end with a real model** (the model API failed at the time of testing). `"options": {"askPlugin": false}` turns it off |
| Cursor, Kimi | Not supported. Cursor Agent has a `preToolUse` hook and an AskQuestion tool, but the local `cursor-agent` cannot start (it requires installing the Cursor IDE), so this could not be verified; there is no Kimi CLI locally |
| Antigravity | agy only reads the global `~/.gemini/config/hooks.json` (`--settings` does not accept hooks), so you have to run `tgmux agy-hook install` manually once; it only adds one entry named `"tgmux"` and leaves other entries untouched; `tgmux agy-hook uninstall` removes only that entry. The hook does nothing outside tgmux sessions |

When the daemon is unreachable, the hook outputs nothing and the CLI asks in the terminal as usual.

### Usage

Each runner emits one `usage` event at the end of a turn (containing only this turn's increment): Claude reads the stream's `result` (cost is derived from cumulative values) or the transcript's `message.usage`; Codex reads `thread/tokenUsage/updated`; ACP reads `usage_update` and the `usage` returned by `session/prompt`; agy reads each step's token fields in the transcript; OpenCode reads `tokens` and `cost` in the database. The context window size is filled in only when the CLI reports it.

### File sandbox (optional)

Add `"sandbox": true` to the agent config (or `{"rw": ["~/data"], "ro": ["~/refs"]}` to add paths), and the CLI is launched with bubblewrap:

- An empty tmpfs root; system directories such as `/usr` and `/etc` are read-only; `/tmp` is shared (so `tgmux send --file /tmp/...` works)
- The home directory is replaced by `~/.tgmux/sandbox/home` (a persistent private directory); only these are mounted from the real home: the working directory (writable), this CLI's own state directory (writable, for example `~/.claude`, `~/.codex`, `~/.gemini`), and the tools on PATH plus node (read-only)
- `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.tgmux`, and the like are never mounted; the working directory cannot be the home directory itself
- Claude's `~/.claude.json` is copied once into the private home the first time, and the two are independent afterwards
- Linux only; requires `bwrap` and unprivileged user namespaces; if these are missing, opening a session reports an error directly, and `tgmux doctor` checks for them too
- The network is unrestricted by default. `"sandbox": {"net": false}` adds `--unshare-net` (only loopback remains, and even DNS can't be resolved); tgmux's IPC is a unix socket and is unaffected. **Most agents need network access to call model APIs and won't run without it**, so this only suits local models or tools that need no network; that is why it is left on by default, and a warning is logged at startup
- Codex inside bwrap: Codex's own sandbox (`workspace-write`) can nest, verified on Linux 5.4 with `codex sandbox` (0.163.0): the working directory is writable, the private home is made read-only by Codex, and seccomp is enabled. Nesting requires the host to allow unprivileged user namespaces one level deeper; if your host doesn't, Codex's commands will fail, in which case set that agent's `"options": {"sandbox": "danger-full-access"}` and let bwrap enforce the filesystem restrictions instead
- macOS: uses `sandbox-exec` with a generated profile (in the home directory only the working directory, the CLI state directory, and PATH tools are readable; writes are limited to the working directory, the state directory, the temp directory, and tgmux's run directory; `~/.ssh` and the like, as well as other sessions' credentials, are always blocked; `net: false` blocks outbound IP). **Only the profile text has unit tests; it has not been run on a real Mac**, and `sandbox-exec` has also been marked deprecated by Apple

```json
{ "agents": { "claude-box": { "driver": "claude-tmux", "command": ["claude"], "sandbox": true } } }
```

## Usage ledger and `tgmux usage`

The token usage the CLI reports each turn (input, output, cache read, cache write, plus cost and context usage when available) is written to `~/.tgmux/usage/usage-YYYY-MM-DD.jsonl` (UTC date, append-only, permissions 600), in a format aligned with botmux's usage ledger: each line carries its own `recordId`, time, session / bot / chat / topic, the triggering user id, this turn's increment, and the session's cumulative values; when the CLI starts and when the CLI session id is first obtained, a zero-valued `kind:"ownership"` marker is written. Statistics de-duplicate by `(bot, recordId)`, exclude markers, and sum only the increment fields.

Only numbers reported by the CLI itself are recorded, never estimated from text; a CLI that doesn't report usage has no records, and nothing is shown at the end of its replies either.

### Pricing and budgets

tgmux **ships no prices of its own**. To estimate cost the CLI doesn't report, add `"pricing"` to the config (an inline object, or a file path such as `"~/.tgmux/pricing.json"`); see [`docs/pricing.example.json`](docs/pricing.example.json) for the format: the unit is US dollars per million tokens, `models` is matched by model id (exact match first, then `*` wildcards, more specific wins), and `agents` is consulted when nothing matches. The numbers in the example file only illustrate the format, so **check them yourself against the provider's pricing page**. The estimated amount is written to the ledger's `estCostUsd` (with the matched `priceKey`), separate from the CLI-reported `costUsd`; `tgmux usage` gains an "Est. USD" column.

`"budgets"` sets daily limits (`usd` and/or `tokens`): `chatDaily` is per chat (including all topics, separate for each bot), `botDaily` is for the whole bot, and `chats` / `bots` can override individually. Spend = the cost reported by the CLI, or the estimate if there is none; "today" follows `timezone`. When `warnAt` (default 80%) is reached, the chat receives a one-time warning; at 100% the current turn finishes, after which new messages (including scheduled tasks) are blocked with an explanation, and resume automatically the next day, or an admin can send `/budget override` in that chat to lift the limit for the day (kept in memory, so it is lost when the daemon restarts). Agents that report no usage and have no price table are not counted, and the budget cannot stop them.

```bash
tgmux usage                       # last 7 days, by date
tgmux usage --since 30d --by agent
tgmux usage --by chat --json      # --by day|agent|chat|session|model
```

## Dashboard and web terminal

When the daemon starts, it opens a dashboard on `127.0.0.1:7895` where you can see the session list (name, agent, chat / topic, directory, status, attach command), interrupt turns, close sessions, view token usage by date / agent / chat / session / model, and also view the config (sensitive fields masked), whether each agent's executable can be found, and the daemon's recent logs.

The "Closed" tab lists recently closed sessions (name or last message, agent, chat / topic, close time); pressing "Resume" returns to its original chat or topic and continues the same CLI session (same as the ▶ button of `/sessions` in the chat; if there is a session in progress there, it is closed first and the chat is notified).

```bash
tgmux dashboard          # prints http://127.0.0.1:7895/?token=…, open it in a browser
```

- After you open the token link for the first time, the browser remembers the login (an HttpOnly, SameSite=Strict cookie, 30 days), and the token is stripped from the address bar.
- It only listens locally. To open it from another computer, use SSH forwarding: `ssh -L 7895:127.0.0.1:7895 <host>`; or put it behind a TLS reverse proxy and set `dashboard.publicUrl`.
- The link is equivalent to the admin password, so don't paste it into a group. If it leaks, run `tgmux dashboard rotate`.

**Web terminal**: tmux-type agents (`claude`, `codex`, `agy`, `opencode`, etc., whose driver is `claude-tmux`, `codex-tmux`, or `tui`) all have a web terminal.

| | Read-only | Writable |
|---|---|---|
| How to open | "Read-only terminal" in the dashboard's session list | "Writable terminal" in the dashboard, or send `/term` in the chat |
| Credential | Dashboard login cookie | A per-session link credential, expiring after 60 minutes by default |
| What you can do | View the live screen | Type, press keys (Esc, Tab, arrow keys, Ctrl+C…), paste multi-line text |

The writable link's credential sits after the `#` in the URL, so the browser doesn't send it to the server, and it is also removed from the address bar after the page loads. Anyone who gets a writable link can operate that session, so don't forward it. The screen is captured with `tmux capture-pane` and sent over WebSocket; the front end is plain HTML and loads nothing from an external CDN. Opening several terminal windows for the same session shares a single capture loop (every 400 ms, stopped when nobody is watching); the first send is the full screen, after that only changed rows are sent (when scrolling, "shift up N rows + new rows"), a full screen is resent every 15 seconds, and the front end automatically requests a full screen when it gets out of sync.

## Scheduled tasks

When the time comes, the daemon sends the prompt into the session of the target chat (topic). If there is no session, it starts one, and the reply streams back into the chat as usual.

```text
/schedule 每天9:00 整理昨天的 issue
/schedule 0 9 * * 1-5 檢查 CI，有紅燈才說
/schedule 每30分鐘 靜默 檢查服務，掛了才用 tgmux send 報警
/schedule list            /schedule remove <id>     /schedule pause|resume|run <id>
```

Inside a session, the CLI uses `tgmux schedule` (like `tgmux send`, it authenticates with the session's own secret, and it can only see and change tasks belonging to its own bot and chat):

```bash
tgmux schedule add "every 2h" "Inspect services" [--name N] [--silent] [--top-level]
tgmux schedule add "2026-12-31T10:00" "Release reminder"
tgmux schedule add "7 10 * * *" "After PR #123 is merged, switch back to the trunk" --until-done --deadline 2026-12-20 [--retry-every 6h]
tgmux schedule list [--all] [--json]
tgmux schedule update <id> --schedule "0 9 * * 1-5" --prompt "New content"
tgmux schedule pause|resume|remove|run <id>
tgmux schedule done <id|self> --note "Switched back to the trunk"
```

- **Time expressions**: a 5-field cron (macros such as `@daily` also work), `every 30m` (intervals that divide 60 minutes / 24 hours evenly are aligned to the clock), `30m` / `in 2h` (one-shot), an ISO time, `每天9:00`, `工作日每天9:00`, `每週一10:00`, `每月1號9:00`, `每小時`, `30分鐘後`, `明天9:00`. Cron and the Chinese forms are evaluated in the configured `timezone`; an ISO time without a time zone also uses that time zone. (The Chinese forms are the only natural-language forms the parser accepts; the English forms are cron, `@` macros, `every <duration>`, `in <duration>` / `<duration>` and ISO times.)
- **Location**: by default, the chat and topic where the task was created; `--top-level` switches to the chat's main page. From a host terminal (outside a session), add `--chat <id> [--thread <id>] [--bot <name>]`; there you can see and manage all tasks.
- **Silent** (`--silent`, `/schedule … 靜默 …`; the English keyword `silent` also works there): no start notification is sent and the streamed reply is not delivered; when the agent needs to notify someone, it calls `tgmux send` itself.
- **Until done** (`--until-done`): on each run, the end of the prompt gets the run number, the deadline and how to mark completion; the task only ends after the agent confirms the work is finished and runs `tgmux schedule done <id>`. If a one-shot task finishes without being marked done, it runs again after `--retry-every` (default 1 day); a failed delivery is retried within 1 hour. When `--deadline` is reached, one last wrap-up run happens, and the task is then closed as "expired".
- **Storage**: `~/.tgmux/schedules.json` (mode 600, atomic writes), recording the next run time, the slot of the last run, and a ledger (runs, failures, missed runs).
- **Restarts and catch-up**: the "next run time" is written to the file before delivery, so a daemon crash or restart never runs the same slot twice (a run interrupted mid-delivery is recorded as failed and not resent). Anything within 5 minutes after the scheduled time counts as on time. For slots missed while the daemon was down: recurring tasks jump straight to the next occurrence (recorded as "missed"); one-shot tasks are caught up once if within 24 hours, otherwise closed as "missed"; `--until-done` tasks are caught up immediately once, then rejoin their original rhythm. Slots that fall during a pause are not made up after resuming.
- The "Scheduled tasks" tab in the dashboard lets you add, edit (the form validates fields and previews the next 5 run times), pause, resume, run now and delete tasks; each task has a "Runs" page.
- The local socket has mode 600, so any program under the same system account (including the agent itself) can connect. Session scoping is meant to prevent accidental operations, not to be a security boundary against programs running under the same account.

### Advanced options

These options can be set via `tgmux schedule add|update`, `/schedule` and the dashboard, and are all stored in `schedules.json`:

```bash
tgmux schedule add "0 9 * * *" "Prepare the daily report" --workdays             # workdays only (uses the holiday list file)
tgmux schedule add "every 30m" "Check deploy result" --if 'test -f deploy.done' --if-timeout 20s
tgmux schedule add "每天17:30" "Generate today's discussion summary" --new-topic    # open a new topic on every run
tgmux schedule add "every 30m" "Check services, report only if abnormal" --silent --agent codex --model gpt-5-mini
tgmux schedule add "every 1h" "Inspection" --notify-failures 3          # notify the creator after 3 consecutive failures (default 3, 0 = never notify)
tgmux schedule add "每天9:00" "Prepare the daily report" --task-topic --reasoning-effort high   # one fixed topic, reasoning effort high
tgmux schedule add "0 18 * * 1-5" "Today's to-dos" --dm --run-as 123456789          # DM the run-as identity
tgmux schedule add "every 1h" "Inspection" --chats '-100123,-100456/7'                 # also deliver to other chats
tgmux schedule add "every 30m" "Check disk" --if 'df -h / >&3; test -f /srv/ready'   # output on FD 3 is appended to the prompt
tgmux schedule claim <id>                                       # claim the task; it then runs as you
tgmux schedule update <id> --no-workdays --no-if --no-new-topic --no-agent --no-model --no-task-topic --no-dm --no-chats --no-run-as
tgmux schedule runs <id>                                         # recent run records
tgmux schedule preview "0 9 * * *" --workdays                    # the next 5 runs
```

```text
/schedule 每天9:00 新話題 --workdays Summarize yesterday's issues
/schedule update <id> --if 'test -f /srv/ready.flag'
/schedule runs <id>
```

- **Work calendar** (`--workdays`, or `--calendar <name>` to pick a calendar): only automatically triggered recurring tasks consult the calendar, and non-working days are skipped (recorded as "skipped", not a failure and not made up later). Manual runs, message triggers and the wrap-up run at an `--until-done` deadline ignore the calendar; one-shot tasks cannot use it. If you want the task to also run on make-up working days that fall on a weekend, write the schedule as every day (`0 9 * * *`), not `1-5`. tgmux ships no holiday data for any country, so maintain `~/.tgmux/work-calendar.json` yourself (the path can be changed with config `workCalendar`); changes take effect without a restart. Without this file, the `default` calendar simply uses Monday to Friday; if the file is broken, the named calendar does not exist, or the date is outside `coverage`, the task does not run and is recorded as failed. `tgmux schedule calendars` prints the current calendars and the format:

  ```json
  {
    "version": 1,
    "calendars": {
      "default": {
        "timeZone": "Asia/Taipei",
        "workWeek": [1, 2, 3, 4, 5],
        "restDates": ["2027-01-01", "2027-02-05"],
        "workDates": ["2027-02-20"],
        "coverage": { "start": "2027-01-01", "end": "2027-12-31" }
      }
    }
  }
  ```

  | Field | Description |
  |---|---|
  | `version` | Always `1` |
  | `calendars` | Calendar name → definition; a name is 1–64 alphanumeric characters, `_` or `-` |
  | `timeZone` | Optional; the time zone used to decide "what day is today"; defaults to the scheduled task's time zone |
  | `workWeek` | Optional; the regular working days of the week, `0` is Sunday; defaults to `[1,2,3,4,5]` |
  | `restDates` | Extra rest days (public holidays, company holidays), `YYYY-MM-DD` |
  | `workDates` | Extra working days (make-up working days on weekends) |
  | `coverage` | Optional; the date range for which the data has been verified; outside it the task does not run, reminding you to update the data |

  All dates above are examples and do not represent the actual holidays of any region.

- **Bash precondition** (`--if '<command>'`): before every run, the command is executed on the host with `bash -c`; only exit 0 sends the prompt to the agent, and any other exit code is recorded as "skipped". A timeout (`--if-timeout`, default 30 seconds, at most 10 minutes) or a failure to execute is recorded as a failure. The command runs in the target session's working directory under the daemon's own system account (it does not switch to another user and does not go through sudo); `TGMUX_*` environment variables are removed (neither the bot token nor the session secret is visible), and on timeout the whole process group is killed. Manual runs also check the precondition. **Risk**: this effectively lets whoever creates the task run arbitrary commands on the host, outside the agent's sandbox. Therefore sessions and chats whose agent runs in a sandbox (`"sandbox": true`) cannot set `--if`; it can only be set from the host terminal or the dashboard. The first 300 characters of output are stored in the run record, so do not print sensitive data.
- **New topic on every run** (`--new-topic`, or `/schedule … 新話題 …`): every run opens a new topic with `createForumTopic` (named after the task name or the start of the prompt plus the date and time) and runs in a new session in that topic. If the chat is not a Forum group, or the bot lacks the "Manage Topics" permission, the run falls back to the task's original location, and the run record notes this.
- **Specify agent / model** (`--agent <id>`, `--model <name>`): only affects new sessions that this task opens itself (with `--new-topic` every run is a new session, so it always applies). If a session already exists at the target location, its existing agent and model are kept, and the run record notes this. Claude-family agents use the `--model` argument; other CLIs use the agent's `options.model`.
- **Consecutive-failure notification** (`--notify-failures N`, default 3): after N consecutive failures the creator is notified once (by DM; if they have never messaged the bot privately, the bot @-mentions them in the task's chat instead); the count restarts after one success. Failures include: delivery failed, a turn ended with an error, the precondition timed out, a broken calendar file.
- **Run-as identity**: a task runs as the first valid person among "claimer → `--run-as <user id>` → creator". That person is the initiator of those turns (`tgmux send --dm caller` DMs them, and usage is billed to them). If that person is removed from `allowedUsers`, the task still runs but has no identity, and a reminder with a "🙋 Claim" button is posted once a day in the task's chat; when someone presses it (or uses `/schedule claim <id>` or `tgmux schedule claim <id>`), they become the new run-as identity. `--run-as` can only be set from the host terminal or the dashboard.
- **Permission levels** (config `schedule.permissions`): `create` (`allowed`｜`admins`, who may create), `manage` (`allowed`｜`creator`｜`admins`, who may modify, pause and delete; default `creator`: the creator, the claimer and admins), `claim` (`allowed`｜`admins`, who may claim a task that has lost its identity; while the identity is still valid, claiming requires manage permission). When `admins` is empty, all `allowedUsers` count as admins. `tgmux schedule` inside a session uses the identity of the initiator of the current turn; a turn without an initiator (for example the task's own turn) can only pause / remove / done `self`.
  ```json
  "schedule": { "permissions": { "create": "allowed", "manage": "creator", "claim": "allowed" } }
  ```
- **Dedicated task topic** (`--task-topic`, or `/schedule … 專屬話題 …`): the first run opens a topic (named after the task name), and every later run happens in that same topic and the same session; if the topic is deleted it is reopened automatically, and the run record notes this. You can choose either this or `--new-topic` (a new topic every run), not both.
- **DM delivery** (`--dm`, or `/schedule … 私訊 …`): every run is delivered to the private chat of the run-as identity (they must have messaged the bot privately first). It cannot be set when there is no run-as identity.
- **Binding multiple chats** (`--chats '-100123,-100456/7,42'`, set from the host terminal or the dashboard): on each run the same task is also delivered to these chats (`chatId[/topic id]`, up to 4 more; private-chat targets must be in `allowedUsers`), and each location runs in its own session. On partial failure the run record states which ones failed; it only counts as a failure if all of them fail. `--no-chats` removes the binding. It cannot be combined with `--dm` or `--task-topic`.
- **Extra information from the precondition (FD 3)**: whatever the `--if` command writes to file descriptor 3 (up to 8000 characters) is appended to the prompt, labeled "Precondition supplementary information (FD 3)", for example `--if 'df -h / >&3; test -f ready'`. stdout / stderr still only go into the run record. **Note**: the FD 3 content is sent directly to the model, so do not write sensitive data to it.
- **Reasoning effort** (`--reasoning-effort low|medium|high|xhigh|max|minimal`, `--no-reasoning-effort` to remove): like `--agent` / `--model`, it only affects sessions newly opened by the task. Claude uses `--effort` (`minimal` not supported); Codex uses the app-server's `model_reasoning_effort` setting (`xhigh` and `max` not supported); other CLIs do not support it, and it is rejected when such an agent is specified.
- **Run records**: each task keeps its most recent 50 runs (`~/.tgmux/schedule-runs.json`, mode 600): start time, trigger type (scheduled, catch-up, manual, message trigger), status (completed, failed, skipped, interrupted), duration (until the CLI turn ends; a run that has not ended within 30 minutes is recorded as submitted), location, a note, and a link to the start-notification message (a t.me link exists only for supergroups). They can be viewed with `tgmux schedule runs <id>`, `/schedule runs <id>`, and the dashboard's "Runs" page.

### Message triggers

```bash
tgmux schedule add --on-message '部署失敗|deploy failed' "Investigate the cause of the failure and summarize it for everyone" [--from-bot ci] [--max-per-hour 6] [--debounce 30s]
tgmux schedule add "0 9 * * *" "Daily inspection" --on-message '巡檢一下'     # scheduled and message triggers can be combined
tgmux schedule add --on-message '.' "Fetch data as requested" --trigger-include '取數,撈資料' --trigger-exclude '測試' --max-per-day 20
tgmux schedule update <id> --no-on-message
```

```text
/schedule --on-message '部署失敗' Investigate the cause of the failure
```

- In the chat the task belongs to (only the bound topic if the task is bound to one), any message matching the regular expression (case-insensitive) runs the task's prompt once. The triggering message is appended to the prompt as JSON, labeled "untrusted data"; what to do is determined by the task content.
- Messages that are matched: messages from people in `allowedUsers`, messages from other bots of the same daemon (including their replies, matched only after streaming ends), and this bot's `allowedBots`. Messages from other strangers in the group never trigger. `--from-bot <name|@username|id>` watches only one bot.
- It never triggers itself: messages sent by the task's own bot are always ignored.
- A creator is required: for tasks created in Telegram, the person who sent the message is recorded; for tasks created with `tgmux schedule` inside a session, the speaker of the current turn is recorded; when created from the host terminal or the dashboard, add `--creator <Telegram user id>` (who must be in this bot's `allowedUsers`). If the creator is later removed from `allowedUsers`, triggering stops.
- Flood protection: multiple matching messages within `--debounce` (default 30 seconds) are merged into one run (at most 5 attached); each task runs at most `--max-per-hour` times per hour (default 6, max 60), and all tasks in the same chat / topic together run at most 20 times per hour, with a notice posted once in the chat when exceeded; while a task is still running, new triggers wait for it to finish before running (waiting at most 10 minutes). These limits also stop infinite loops where two bots trigger each other.
- **Keyword filters**: `--trigger-include '取數,報表'` requires the message to also contain at least one of the keywords, and `--trigger-exclude '測試'` suppresses the trigger if any of them is contained (case-insensitive, comma-separated, up to 20 each); they are evaluated after the regular expression.
- **Daily cap**: `--max-per-day N` (max 500): the task triggers at most N times within 24 hours; the count is stored in the task and does not reset on restart.
- **Quoted attachments**: when the triggering message is a reply to (quotes) another message, the data section includes the quoted message's id, author and content; if the quoted message has files, they are downloaded at run time and their paths are attached too (if a download fails, the reason is noted).
- With only `--on-message` and no time, the task is triggered by messages alone; after it is paused, messages no longer trigger it. One-shot tasks and `--until-done` tasks cannot have message triggers.
- Telegram limitation: bots in groups have privacy mode on by default and only receive commands, @-mentions and replies to them; ordinary messages from others are not received and therefore cannot trigger. To match all messages, turn off privacy mode in @BotFather or make the bot a group admin (see "Group context sharing" below). Messages from bots of the same daemon are unaffected, since they are matched directly inside the daemon.

## One task, one space: `/g`

`/g <name>` (also spelled `/group`) creates a dedicated space for one task, and **the whole space is one CLI session**; it answers inside without needing an @ to the bot. This mirrors botmux's "one-click new session group".

A Telegram bot cannot create groups by itself (Bot API 10.5 has no method for creating groups), so `/g` has three backends, used the same way (`group.backend`, or `/g --space topic|group|real` per call):

| | Topic (`topic`) | Group you create (`request_chat`, default) | Real group (`mtproto`, optional) |
|---|---|---|---|
| What gets created | A new topic in a Forum supergroup | A group you create (or pick) in Telegram's own chat picker | A new supergroup |
| Requires | A topic-enabled "workspace" group where the bot is an admin who can manage topics | Nothing: the bot sends you a button in your private chat | `tgmux group login`: creates the group with **your own Telegram account** |
| Other bots (`--agents`) | Bots already in the workspace | One-tap "add to group" links in the receipt (bots cannot add bots) | Automatically added to the new group and made admins |
| Receipt | The topic's t.me link | A group invite link | A group invite link |

**Group you create (`request_chat`, default)**: `/g <name>` sends a reply-keyboard button (Bot API `KeyboardButtonRequestChat`) to your private chat with the bot; Telegram only shows that button in private chats, so a `/g` sent in a group points you there. Tap it and choose "Create a new group" (or one of your own groups): Telegram adds the bot with the requested admin rights and tells tgmux which chat it was (`chat_shared`). From then on the whole group is one session, like a real group. A name given to `/g` renames the group; otherwise the name you typed in Telegram is kept. `✖️ Cancel` drops the request; a request is valid for a day.

Prefer forum topics? Use `/g --topic <name>` (or `--space topic`) for one call, or set `"group": { "backend": "topic" }` to make topics the default again.

### Topic mode: setting up the workspace

1. Create a group in Telegram → group settings → enable "Topics"
2. Add the bot and make it an admin, with at least "Manage Topics" ticked
3. Send `/workspace` in that group (only `admins` can use it), or write `"group": { "workspaceChatId": -100… }` in `config.json`; `tgmux setup` also asks about it, and `tgmux setup -y --workspace-chat <id>` can be scripted

Where `/g` opens: if sent in a Forum group, it opens in that group; elsewhere it opens in the workspace; with no workspace, a private chat gets a private-chat topic (requires Threaded Mode in @BotFather). If none of these work, it replies with the three steps above. `tgmux doctor` checks whether the workspace has topics enabled and whether the bot has the Manage Topics permission.

### Usage

```text
/g 卡片競態 bug                          Open a topic named "卡片競態 bug" and wait for you to describe the task inside it
/g                                      The name starts as "新會話 MM/DD HH:mm" and a title is generated automatically after the first message
/g --start 排查購物車價格顯示錯誤          The body is the task: start working right after creation, with an auto-generated title
(quote a message) /g --start             The task is the quoted message
/g 支付重構 --agents codex --dir ~/pay --branch feat/refactor
```

| Option | Effect |
|---|---|
| `--start` / `--no-start` | Treat the body as the task and start working immediately / only create without starting (overrides `autoStart`) |
| `--agents a,b` / `--no-agents` | Bring along other bots of this daemon (name, @username or id); @-mentioning them in the command works the same way. Messages with no @ are answered by the bot that created the space; whoever is @-mentioned takes over |
| `--dir <path>` | Bind a working directory: every bot in the space uses it when opening sessions |
| `--branch <branch>` | Create a git worktree from the repository in `--dir` (or the current directory) and bind it. It checks that the repository exists, the branch name is valid, the branch is not in use by another worktree, and the target path does not exist (it never overwrites). By default it is placed in `<repo>-worktrees/<branch>`, changeable with `group.worktreeDir` |
| `--space topic\|group\|real` | Use a topic / a group you create in the picker / a real group this time (`--topic` and `--real` are short forms) |
| `--color <color>` | Topic icon color: blue, yellow, purple, green, pink, red (rotating by default) |
| `--tag <tag>` / `--no-tag` | A color name (or an emoji from Telegram's topic icon set) sets the topic icon; any other text is a name prefix `[tag]`, kept when the title is generated automatically |
| `--avatar name\|<image>\|<emoji>\|off` | Group photo: the initials of the name (needs `@napi-rs/canvas`) or a `.jpg`/`.png` file on the host. Topics cannot have photos, only an emoji icon |
| `--card` / `--no-card` | Pin a project progress card in the new space (the same card as `/project`); the bot keeps it up to date with `tgmux project` |
| `--role-profile <name>` | Every bot of the new group applies its entry of this `/role profile` (real groups only: roles are per chat) |
| `--` | Everything after it counts as the name or the task |

- Options are only recognized on the first line; from the second line on, the text is taken verbatim as the task; quote values that contain spaces. Missing values, duplicate options, bots that cannot be found and invalid branches are all reported as errors before creation.
- With `--start`, the first-round input is your original words plus their origin (source chat, message id, topic, quoted message content), without the context of the original session; quoted messages and command messages with attachments are forwarded into the new space.
- The receipt goes back to where you issued the command: the topic link or invite link (if the command is issued in a group, the link is posted in that group).
- When several bots are in the same group, the first @-mentioned bot does the creation; with no @, the first bot in `bots` that is in this group does it.

**Auto-title**: when no name is given, a one-off, cheap CLI call generates a title of at most 20 characters and renames the topic (the group name for a real group), and also renames the tgmux session. Claude uses `claude -p --model haiku` (no tools or MCP loaded, session not saved), Codex uses `codex exec`, and Antigravity, OpenCode and Gemini use their own one-shot modes; the child process's environment first has `TGMUX_*`, `BOTMUX_*`, `CLAUDECODE` and `CLAUDE_CODE_*` cleared, and it has a timeout. On failure it is retried on later messages (at least 30 seconds and 2 minutes apart, three attempts in total), and finally it falls back to the first 20 characters. If the agent has a sandbox enabled, `group.autoTitle.enabled: false` is set, or the CLI has no one-shot mode, the first 20 characters are used directly. Once someone has manually renamed the topic / group, it is no longer renamed automatically.

```json
"group": {
  "backend": "topic",
  "workspaceChatId": -1001234567890,
  "iconColor": "auto",
  "autoTitle": { "enabled": true, "maxLen": 20, "timeoutMs": 45000 },
  "worktreeDir": "~/worktrees"
}
```

`autoTitle.command` can be replaced with any one-shot command (the prompt is appended as the last argument).

**Per-bot defaults** (`bots[].groupCreation`; options in the command take precedence):

```json
{ "name": "main", "groupCreation": { "agents": ["codex"], "autoStart": true, "dir": "~/projects/app", "backend": "auto", "privateReplyMode": "chat", "tag": "ops", "avatar": "name", "card": false, "roleProfile": "collab-main" } }
```

**Inside a `/g` space**:

- `/invite all`: creates an invite link and sends it privately to the people who wrote in the chat `/g` came from (those who never started the bot cannot be messaged by it; the reply says how many). For a topic, the message also carries a link to join the workspace group.
- `/dismiss`: in a topic, closes its sessions and closes the topic (messages are kept; the workspace is not left). In a group, closes every session of this daemon's bots and they leave. Bots cannot delete groups; for a group created with your account, `/dismiss delete` deletes it with that account. Only the creator of the space or an admin can use either.

**Dashboard**: Collaboration → "Create group" is the same form (bot, space, name, task, other bots, directory, branch, tag, avatar, role profile, card). It acts as if you sent `/g` in your private chat with the bot: receipts, the group picker and private topics go there.

### `/t`, `/tw`: open a topic in the current Forum group

- `/t <title>`: opens a new topic and a new session in this group (or a topic-enabled private chat), reusing the current directory and agent; if you write the task after a line break, it starts working right away. Without a title it first uses "新會話 MM/DD HH:mm" and then generates a title automatically.
- `/tw <title>`: same, but first creates a git worktree from the repository in the current directory (`--branch` specifies the branch; if not given, `tgmux/<MMDD-HHmm>-<title>` is used).
- `--dir`, `--branch` and `--color` are also accepted.

### Private chat mode: `/reply-mode`

| Command | Effect |
|---|---|
| `/reply-mode chat` (default) | The whole private chat is one continuous session |
| `/reply-mode topic` | Each top-level private message opens a private-chat topic with its own session; replying inside a topic continues that session (requires Threaded Mode, otherwise it warns and falls back to ordinary private chat) |
| `/reply-mode group` | Each top-level private message opens a dedicated space and starts working, like `/g --start` |
| `/reply-mode inherit` | Go back to the bot's default (`groupCreation.privateReplyMode`) |

Telegram commands cannot contain `-`, so the menu entry is `/reply_mode`; typing `/reply-mode` directly also works.

### Real group mode (optional, uses your own account)

```bash
tgmux group login     # api_id / api_hash (https://my.telegram.org), phone number, login code, two-step verification password
tgmux group status
tgmux group logout    # revokes the session on the Telegram side and deletes the local copy
```

After logging in, set `"group": { "backend": "mtproto" }` (or `"auto"`: use real groups if logged in), or use `/g --real` each time. `/g` then uses your account to create a supergroup (`channels.createChannel`, megagroup), adds the bot and makes it an admin (it sees all messages, unaffected by privacy mode; it can rename the group, manage topics and invite people, but cannot add admins), and exports an invite link back to you. tgmux records which groups were created this way, and each such group is one session. This mode needs an MTProto library, installed by you and loaded only when used: [teleproto](https://www.npmjs.com/package/teleproto) (preferred: the maintained fork of gramjs) or [gramjs](https://github.com/gram-js/gramjs) (npm package `telegram`, archived upstream). tgmux tries `teleproto` first, then `telegram`; teleproto keeps the gramjs calls tgmux uses and reads gramjs session strings, so switching needs no new login (`npm uninstall telegram && npm install teleproto`). Only SOCKS or MTProxy proxies are supported, not HTTP proxies: when needed, set `group.mtproto.proxy` (`{ "ip", "port", "socksType": 5 }`) or `group.mtproto.useWSS: true` (with teleproto this becomes its WebSocket transport).

**Risks; please read before enabling**:

- The logged-in session is equivalent to the **full permissions of your account** (it can read all your chats and send messages as you). tgmux only uses it to create groups and add bots, and the session is stored only in encrypted form in the secret store (`tg-user-session`), never logged or displayed; but programs under the same system account (including the AI CLI itself) could in theory decrypt it, so do not log in on a shared or untrusted host.
- Telegram rate-limits group creation and invitations by user accounts (flood wait); abuse or reports can restrict or even ban the account, and there is also a cap on the number of groups an account can join. When tgmux hits a rate limit it reports how long to wait and does not retry automatically.
- This automates a personal account (a userbot); please check for yourself that it complies with Telegram's Terms of Service before using it. It is off by default and is only used after you run `tgmux group login` and set the backend.
- When not in use, run `tgmux group logout`, or end the session named tgmux under Telegram settings → Devices.

## Multi-bot collaboration

One daemon can run multiple Telegram bots at the same time, each bound to a different default agent. Put them in the same group and one can write while another reviews.

```json
"bots": [
  { "name": "main", "defaultAgent": "claude" },
  { "name": "codex", "defaultAgent": "codex", "defaultCwd": "~/projects/app" }
]
```

- Each bot's token is stored in an encrypted secret: the first bot keeps using `bot-token`, the others use `bot-token-<name>` (renamable with `tokenSecret`); write it with `tgmux secret set bot-token-codex`, or set the environment variable `TGMUX_BOT_TOKEN_CODEX`.
- Each bot can have its own `allowedUsers` and `admins` (global ones are used if unset; see "Admin commands").
- Sessions, preferences (`/cd`, `/agent`) and message history are all separated per bot: in the same topic, two bots each have their own session. The session key is `<bot>/<chatId>:<threadId>`; state from the old single-bot version is automatically assigned to the first bot at startup. When `bots` is not configured, the bot is named `main`, so when going from a single bot to multiple bots, name the first bot `main` so that existing sessions still connect.
- `/sessions`, `/resume` and `/fork` only see and restore sessions of the current bot; `/cot` and `/usage` are also computed per bot.
- Without a `bots` field, behavior is the same as before.
- The easiest way to add a bot: `tgmux setup --add-bot` (interactive), or `tgmux setup -y --add-bot codex --token-stdin --agent codex < token.txt`. It validates the token, stores it as `bot-token-<name>`, adds the bot to `bots` (when there was no `bots` before, the existing bot is recorded as `main`), and reminds you about privacy mode; run `tgmux restart` afterwards. At its end, `tgmux setup` also asks whether to add another bot.

Inside a session:

```bash
tgmux bots                              # which bots this daemon has, and whether they are in this chat
tgmux handoff codex <<'MSG'
Handoff:
- Current conclusion: payment callback timeouts are concentrated in 09:00–09:10
- Context: service pay-gateway, most recent change PR #1234
- Expected next step: decide whether to roll back #1234
- Done criteria: give the root cause and the rollback decision
MSG
```

`tgmux handoff` makes the current bot post a visible handoff message (@-mentioning the other bot) in the same chat / topic, and at the same time delivers the content directly, inside the daemon, to the other bot's session in this topic; the other bot's reply streams back as usual. It is refused if the other bot is not in this chat. In the same topic, at most 12 handoffs are allowed within 10 minutes, to keep two bots from throwing work back and forth forever. Handoff is mainly for groups: private-chat topics belong to each bot separately and do not cross between bots.

### Group context sharing

Each bot records the messages it can see in a group (including those that do not @ it) in its message history. Later, when it is called in some group or topic, the prompt is preceded by a "recent group activity" section: messages that appeared after its last statement there and that it did not take part in, from oldest to newest, labeled with who said them (name / @username, other bots marked "(bot)"), excluding its own messages and slash commands. Replies from other bots of the same daemon and the messages they saw are also counted, so even if this bot has privacy mode on, as long as one bot can see a message, everyone can catch up.

```json
"groupContext": { "enabled": true, "maxMessages": 20, "maxChars": 4000 }
```

- **Per-group toggle**: `/context-sharing on|off` only changes this group (stored in state.json and audited), `/context-sharing default` goes back to following the global setting, and with no argument it shows the current status. Even when the global `enabled: false`, you can turn it on for only some groups.
- **Edits and deletions**: for messages the user has edited, the recent activity shows the edited content (`edited_message` updates the record). The Telegram Bot API does **not** notify bots when a message is deleted, so deleted messages still appear in the recent activity and in the history; this is a platform limitation and cannot be worked around.
- It only takes effect in groups (nothing is missed in private chats); it only looks back 7 days; when `maxMessages` messages or `maxChars` characters are exceeded, the newest are kept and the number of omitted messages is noted. A single message is capped at 600 characters.
- This text counts toward the model's input tokens; set `"enabled": false` if you don't want it. When message history is turned off (`history.enabled: false`), this feature does not work either.
- **Telegram privacy mode**: by default, a bot in a group only sees commands, @-mentions and replies to it. To let it see all messages, send `/setprivacy` to @BotFather → choose the bot → `Disable` (after changing it, remove the bot from the group and add it back for it to take effect), or make the bot a group admin. `tgmux doctor` checks each bot using `can_read_all_group_messages` from `getMe`, and `/introduce` also reminds you in groups.

`/introduce` makes the bot introduce itself in the chat: which agent it uses, what it can do, how to call it in the group, and which other bots the same daemon has (and whether they are in this chat). Send it once from each bot right after adding several bots to the same group, so everyone knows whom to call.

**Bots on other machines (hub roster)**: a daemon with `hub` configured registers its bots (name, username, default agent, `capabilities`, `description`) with the hub after startup and every 10 minutes; `tgmux bots` and `/bots` then list an extra "Other machines" section, with entries not updated for 30 minutes marked "offline". You only see bots within the scope of the hub token (`--bot`); the roster is self-reported by each daemon and only lets people and agents know who can be called, not an authorization basis. `tgmux bots --local` lists only the local machine.

```jsonc
"bots": [{ "name": "main", "capabilities": ["review", "ops"], "description": "Reviews PRs, watches monitoring" }],
"hub": { "url": "https://hub.example.com", "machineName": "build-box", "roster": true }
```

**Bots across daemons**: by default, a Telegram bot cannot see messages from other bots. Starting with Bot API 10.0 (May 2026), you can enable bot-to-bot communication for a bot in @BotFather (both sides must enable it). Once enabled, add the other bot's user id to this bot's `allowedBots`, and when the other bot @-mentions your bot or replies to its messages, they are handled as ordinary requests. Bots within the same daemon do not need this setting: their handoffs go through internal delivery, and messages they receive from each other via Telegram are always ignored so nothing is processed twice.

## Workflow

Write multi-step work as a flowchart (DAG): nodes with no dependencies run in parallel, nodes can have conditional branches, loops, and human approval, and the output of upstream nodes is passed to downstream nodes automatically. The model is the same as botmux's v3 workflow, landed on Telegram. Definitions live in `~/.tgmux/workflows/<name>.json` (the workflow library; configurable via `workflows.dir`), or you can have the agent draft one on the spot with `/workflow new <goal>`.

```json
{
  "description": "Research → review → fix until tests pass → announce after approval",
  "params": { "repo": { "default": "." } },
  "nodeTarget": "here",
  "concurrency": 3,
  "nodes": [
    { "id": "research", "title": "Research", "prompt": "Research the current state of {{params.repo}}", "target": "topic" },
    { "id": "spec", "title": "Spec", "bot": "writer", "prompt": "Write the spec", "target": "topic" },
    { "id": "review", "depends": ["research", "spec"], "prompt": "Review", "result": { "verdict": { "enum": ["ok", "fix"] } } },
    { "id": "fix", "depends": [{ "from": "review", "when": { "field": "verdict", "equals": "fix" } }],
      "type": "loop", "maxIterations": 3, "until": { "node": "test", "field": "pass", "equals": true }, "output": "code",
      "body": [
        { "id": "code", "agent": "codex", "effort": "high", "cwd": "~/src/app", "prompt": "Fix according to the review feedback (round {{loop.iteration}})\n{{loop.feedback}}" },
        { "id": "test", "depends": ["code"], "prompt": "Run the tests", "result": { "pass": { "type": "boolean" } } }
      ] },
    { "id": "announce", "depends": ["review", "fix"], "trigger": "any", "send": "Done: {{nodes.fix.output}}", "gate": true }
  ]
}
```

```text
/workflow list                         /workflow show <name>
/workflow run <name> repo=api extra notes    /workflow status [runId]   /workflow runs   /workflow cancel <runId>
/workflow new Research the pricing of three competitors and compile a comparison table    (/workflow <goal> also works)
/workflow save <runId|last|draftID> <name>   /workflow clone <name> <new name>   /workflow delete <name>
/workflow approve|reject <runId> <node>     /workflow edit <runId> <node> <content>
/workflow retry <runId> [node]   /workflow skip <runId> <node>   /workflow grant <runId> [node]
```

```bash
tgmux workflow validate my.json                     # No daemon needed; prints a flowchart summary
tgmux workflow run review-fix --param repo=api --input "look at #123"   # Inside a session: the current chat / topic
tgmux workflow run review-fix --chat -100123 --thread 7            # From a host terminal you must specify the location
tgmux workflow draft <draftID> --file spec.json      # The agent submits a draft (--stdin also works)
tgmux workflow status|runs|cancel|approve|reject|edit|retry|skip|grant|save|clone|delete …   # tgmux workflow --help
```

- **Nodes**: `prompt` (agent node: sent into the session, waits for the turn to end; the output is the final reply of that turn, and in send mode it is the last `tgmux send --response-kind final` message), `send` (post a message), `type: "gate"` (human decision only; the button option is the output), `type: "loop"`. Each agent node can specify `bot`, `agent`, `model`, `effort`, `cwd` (the last four only take effect for newly started sessions), `timeout` (default 30 minutes), and `retries` (0–3 automatic retries).
- **Placement**: `target: "here"` (default; the chat / topic where the workflow is run) or `"topic"`: opens a new topic in a forum group for the node, containing a node card (status updated in place) and a brand-new session. `nodeTarget` sets the default for the whole workflow; `topic: "new"` opens the progress board itself in a new topic. The same bot has only one session per chat / topic, so nodes landing in the same place run in turn; for true parallelism use different bots or `"topic"`. If someone is currently talking to that session, the node waits until it is idle.
- **Dependencies and branches**: `depends` is a node id or `{ "from": id, "when": condition }` (if the condition is false, that edge does not count). `trigger`: `all` (default, all complete), `any`, `{"quorum": N}`, `done` (wait for them to finish regardless of success or failure). If not satisfied, the node is skipped at no cost. Condition syntax: `{ "node": id, "contains"|"matches"|"equals"|"notEquals"|"gt"|"gte"|"lt"|"lte"|"status": … }`; `field` tests a field of the structured result, `param` tests a parameter, and `"not": true` inverts it. A node-level `when` that is false skips the node, and `abortIf` being true aborts the whole workflow.
- **Structured results**: `result: { "field": { "type": "string|number|boolean", "enum": [...] } }` requires the agent to append a ```json block at the end of its reply; if a field is missing or has the wrong type, the node is blocked. In templates use `{{nodes.ID.result.field}}`.
- **Output passing**: `{{nodes.ID.output}}`, `{{nodes.ID.choice}}`, `{{nodes.ID.status}}`, `{{prev.output}}` (the first dependency), `{{inputs}}`, `{{input}}`, `{{params.X}}`, `{{loop.iteration}}`, `{{loop.feedback}}`, `{{loop.prev.ID.output}}`, `{{run.id}}`. When a prompt does not reference upstream nodes, the outputs of direct dependencies are appended automatically (`inputs: false` turns this off, or list the ones you want). Only nodes on the dependency chain can be referenced, which `validate` checks; output beyond 8000 characters is truncated.
- **Loops**: `body` is a small flowchart; after each round `until` is checked (it tests a node inside the body). If it holds, the loop ends and the output is the node named by `output` (default: the `until` node); if not, the result is fed back as `{{loop.feedback}}` and another round runs. Reaching `maxIterations` (at most 20) blocks the node, and the card offers "➕ Add 1 round", "✅ Use last result", and "⏭ Skip". The body cannot contain human gates or nested loops.
- **Human gates**: `gate: true` or `{ "prompt": "…", "options": ["A", "B"], "approvers": [userID], "edit": true }`. Before the node starts, an approval card is posted where the progress board lives: "✅ Approve" (or the individual options), "❌ Reject", "✏️ Edit" (reply to that message with the edit: for a send node it replaces the message, for an agent node it appends the edit instructions, and you then approve again). On rejection the node is recorded as "rejected", and nodes depending on it are skipped.
- **Blocking and rollback**: when a node fails, `onError` applies: `block` (default; posts a blocked card: 🔄 Retry / ⏭ Skip / ⏹ Cancel), `fail` (the whole workflow fails), `continue` (record the failure and continue). `revisitTo: ["upstream id"]` lets a node put `"revisit": "<id>", "reason": "…"` in its JSON result to send an upstream node, together with its downstream, back for redo; the reason is appended to the upstream node's next prompt. The count is capped by `revisitBudget` (default 1 per pair, 8 per workflow); when exhausted, the blocked card offers "➕ Allow revisit +1" or "➡️ Don't send back, continue". A failed, cancelled, or interrupted workflow can be restarted from the point of failure with `/workflow retry`.
- **Progress board**: one message is posted at the start and then edited in place (node status, round count, choices, topic links, elapsed time); when the run ends unsuccessfully, a separate result message is posted. The buttons on approval and blocked cards still work after the daemon restarts.
- **Resuming**: each run is saved as `~/.tgmux/workflow-runs/<runId>.json` (permissions 600, the most recent 200). After a daemon restart it resumes automatically: nodes that were running are rerun as a new attempt, and those waiting for approval or blocked stay as they were. The legacy `workflow-runs.json` is imported on first startup.
- **Ad-hoc workflows (`/workflow new`)**: the goal is handed to this chat's agent, which first clarifies requirements one question at a time (with a suggested answer), then writes the workflow as JSON and submits it with `tgmux workflow draft <ID> --file …`; format errors are returned directly to it to fix. A confirmation card appears in the chat (flowchart summary plus "▶️ Start", "✏️ Edit", "💾 Save to library", "✖️ Cancel"), and nothing runs until you press Start. Unlike botmux, requirements clarification and orchestration happen in the same agent conversation, with only one confirmation gate.
- **Workflow library**: `/workflow save` stores the definition actually used by a run (or draft) as a file, and `clone` and `delete` manage it. On Telegram only admins (all allowed users when `admins` is not set) can modify the library; the agent in a session cannot, and can only submit drafts.
- **Dashboard**: the Workflow tab has the library (view, JSON editing and checking, run, clone, delete), drafts, and run history; opening a run shows the flowchart (SVG), a timeline, and every attempt of every node (prompt, output, error), and lets you approve / reject / retry / skip / add rounds directly. Read-only logins cannot see prompts, outputs, or parameters. See [docs/dashboard-api.md](docs/dashboard-api.md) for the API.
- **Format compatibility**: the v1 `steps` format still works; on load it is automatically upgraded to sequentially dependent nodes (`trigger: "done"`, `onError` defaulting to `fail`, behaving as before).
- **Limits**: at most `workflows.maxConcurrent` (default 5) workflows run at once, and each workflow runs at most `concurrency` (1–8, default 3) nodes at once. At most 50 nodes. The initiator of `/workflow run` is the initiator of every node's turn. Not supported compared with botmux: changing a workflow while it runs (versions), creating scheduled tasks inside outward-action nodes, the report command for handing a node off to other bots in the group (`botmux report`), and the sidebar H5 view.

## Integrations: hooks, Trigger API, webhooks, chatless sessions, voice

See [docs/integrations-api.md](docs/integrations-api.md) for details:

- **Hooks** (`$TGMUX_HOME/hooks.json`): run your command or HTTP call on events such as session start / end, end of each turn, tool calls, and joining a group; `prompt.submit` and `chat.bot_added` can be intercepted synchronously.
- **Trigger API** (`tgmux api token add`): `POST /api/trigger` starts a turn from a script or CI, with synchronous waiting for results, asynchronous polling, and idempotency keys; external data is always wrapped as untrusted content before being handed to the CLI.
- **Webhook** (`tgmux webhook add`): token or HMAC verification, replay protection, and call logs (sensitive fields masked); it can be pinned to a chat, specified by the request, or open a topic per event.
- **Chatless sessions** (`tgmux session start|send|wait|bind|publish`): run a turn in a terminal or CI, and bind it to a chat afterwards to continue. `tgmux serve --api-only` runs only the API without connecting to Telegram.
- **Voice**: voice messages are transcribed automatically; `/tts` reads the previous reply aloud as a voice summary of at most 5 sentences. It can connect to OpenAI-compatible services, whisper.cpp, edge-tts, piper, or a custom command.
- **Attaching to a CLI that is already running**: `/adopt` lists the CLIs in local tmux and recent Claude / Codex conversations; `/detach` disconnects, leaving the original CLI unaffected.
- **Skills and prompts**: `tgmux skills add`, `tgmux prompt set`; the dashboard's "Customize" page can edit built-in prompts and skills, with snapshots for rollback.
- **Auto recovery**: transient errors resume automatically, and when quota runs out a fallback agent takes over (`recovery`); `resources` limits concurrent runs and minimum available memory.

## Architecture

```
Telegram ──long polling──▶ tg.ts ──▶ manager.ts ──▶ runners/stream.ts  (claude -p, stream-json)
   ▲                                   │   ▲        runners/tmux.ts    (tmux + transcript + hooks)
   └──── reply.ts (throttled edits) ◀──┘   │
                                  ipc.ts ◀─┴── `tgmux send` / `tgmux hook`  (unix socket + per-session secret + per-turn token)
```

- `reply.ts` plus `status.ts`: the reply's status line, tool timeline, thinking snippets, long periods without progress, and subtask counts; `rich.ts`: Rich Messages; `display.ts` plus `screenshot.ts`: tmux screen screenshots (PNG or text, including cursor, links, copy mode, and missing-glyph substitution); `tui-scrape.ts`: tool and thinking detection for screen-scraping TUIs.
- `dashboard/termhub.ts`: the shared capture loop for the web terminal, with row-by-row diff updates.

- The session key is `<bot>/chatId:threadId`. State is stored in `~/.tgmux/state.json` (permissions 600).
- Child processes cannot get the bot token: environment variables such as `TGMUX_*`, `BOTMUX_*`, and `CLAUDECODE*` are cleared first. tmux mode uses a separate socket (`tmux -L tgmux`).
- `tgmux send` and hook calls must carry each session's own secret (commands that act on the chat additionally need the per-turn credential), and can only operate on their own session.

## Security

The bot can run commands on your machine, which makes it equivalent to a remote shell. `allowedUsers` must be set. `permissionMode: bypassPermissions` is recommended only in isolated environments. See [SECURITY.md](SECURITY.md) for the full threat model.

- **Dashboard**: the dashboard token (`~/.tgmux/dashboard-token`, permissions 600) and the writable terminal link are likewise for your own use only. `allowedUsers` must be set, and the token file must keep 600 permissions. `permissionMode: bypassPermissions` is recommended only in isolated environments.

- **Encrypted storage of sensitive data**: the bot token and hub token are stored in `~/.tgmux/secrets.json`, encrypted with AES-256-GCM (a random nonce per entry). The key is in `~/.tgmux/secrets.key` (generated on first use, permissions 600); you can instead use the environment variable `TGMUX_MASTER_KEY`, or put it in the system keychain (see below). A legacy plaintext `~/.tgmux/token` is moved into the encrypted file and deleted automatically at startup.
  - The key file and the data live on the same machine: this prevents leaks of backed-up or copied-out data, but it **cannot stop** programs running under the same system account (including the AI CLI itself). When stronger isolation is needed, keep `TGMUX_MASTER_KEY` in a separate secret-management tool.
  - Credential files whose permissions are not 600, whose owner is not you, or that are symlinks are always refused.
- **Managing sensitive data**: `tgmux secret list`, `tgmux secret set bot-token` (reads from stdin), `tgmux secret rm <name>`. No command is provided to print plaintext.
- **Master key rotation**: `tgmux secret rekey` re-encrypts all sensitive data with a new key. It first makes backups (`secrets.json.rekey-backup`, `secrets.key.rekey-backup`, permissions 600), and deletes them only after the write is verified; on failure midway it restores them, and on a power loss midway the next read automatically uses the old key from the backup, after which running `rekey` once more completes the job. If you use `TGMUX_MASTER_KEY`, put the new value in `TGMUX_NEW_MASTER_KEY` before running it, and after success replace `TGMUX_MASTER_KEY` with the new value. Run `tgmux restart` when done.
- **System keychain**: `tgmux secret backend keychain` moves the master key into the system keychain (on Linux via libsecret's `secret-tool`, on macOS via `security`) and deletes `secrets.key`; `tgmux secret backend file` moves it back to a file; `tgmux secret backend` shows the current location. The keychain usually needs an unlocked desktop session (D-Bus), so headless hosts or systemd services may not be able to read it. The macOS part has not been tested on real hardware yet.
- **No long-lived secret in the CLI environment anymore**: newly started CLIs have no `TGMUX_SECRET` in their environment variables. Hooks of tmux-based agents and read-only commands outside a turn (`tgmux history`, `bots`) use the process credential in `~/.tgmux/run/turn/<session>/session` instead (a new one on every start / reattach, revoked by `/close` and `/restart`); headless uses `TGMUX_TURN_TOKEN`. The process credential can be read at any time, but actions on the chat are still valid only during a turn and the grace period. The daemon stores only the SHA-256 hashes and expiry times of these credentials (`~/.tgmux/run/turn/state.json`, permissions 600, invisible inside the sandbox), so a turn in progress can still `tgmux send` when the daemon restarts (up to `ipc.restartWindowMinutes`). **Compatibility**: tmux sessions that were already running before the upgrade still have the old secret in their environment and keep working as before (per `ipc.sessionSecret`); after `/restart` they switch to the new approach. If you need the old behavior (for example your own script reads `TGMUX_SECRET`), set `ipc.secretInEnv: true`
- **Per-turn IPC credential**: at the start of each turn the daemon generates a new short-lived credential. tmux-based agents read it from `~/.tgmux/run/turn/<session>/token` (permissions 600, inside the sandbox you can see only your own), and headless agents get it from the environment variable `TGMUX_TURN_TOKEN` (one per process). `tgmux send`, `schedule`, `handoff`, and question forwarding are valid only while a turn is in progress and during the grace period after it ends (default 120 seconds); `/close` and `/restart` revoke it immediately. The secret of an old session still works during a turn (`ipc.sessionSecret`); set it to `never` to accept only per-turn credentials. A background program that tries to send a message after the turn ends is rejected and recorded in the audit log.
- **Audit log**: `~/.tgmux/audit/YYYY-MM.jsonl` records events such as rejected users, IPC authentication failures, session creation / closing, sensitive-data writes, history reads, and hub authentication failures, with token-type fields masked automatically.
- Child processes cannot get the bot token; `tgmux send` and `tgmux history` must carry the session's own credential and can only access their own chat.
- **`/g` real-group mode**: optional; it creates groups using your own Telegram account, the session has the account's full permissions and is stored only encrypted on the local machine; there are Telegram rate limits and account risks, see "Real-group mode" above and SECURITY.md.
- **Proactive DMs**: `tgmux send --dm caller 'content'` (or `--dm <userId>`) can DM only the initiator of this turn or an admin. If the recipient has never messaged the bot privately, Telegram refuses (403), and the command reports "ask them to send /start to the bot first" rather than falling back to posting in the group.

## Message history and `tgmux history`

The Telegram Bot API cannot read chat history, so tgmux stores its own: incoming user messages, messages the bot sends (for streamed replies the final text is recorded once finalized), and file paths, stored per chat and topic in `~/.tgmux/history/` (JSONL, permissions 600). Messages in a group that do not @ the bot are also saved as context (privacy mode must be turned off to receive them); private messages from unauthorized users are not stored.

Inside a session, the CLI can query like this:

```bash
tgmux history                          # The most recent 50 messages in the current topic
tgmux history --scope session          # Only messages during this session
tgmux history --scope chat --since 2h  # The whole chat, last two hours
tgmux history --query deploy --limit 20 --json
tgmux history --scope chat --query '"build failed" prod'   # All terms must appear; quoted text is a whole phrase
tgmux history --scope chat --reply-to 1234                  # Messages that replied to (quoted) message 1234
```

- **Full-text search**: `--query` is split on whitespace into several terms, all of which must appear (case-insensitive, in any order), and `"…"` is a whole phrase; it matches text, sender, attachment names, and the content of quoted messages. Next to each chat there is an index file `<chat>.fts` (a character-bigram inverted index, so two-character Chinese words can be found), updated incrementally and rebuilt automatically if broken or deleted; it is only a cache, and candidate results are finally checked once more against the original records.
- **Quotes**: each record notes which message it replied to (quoted) (number, author, content snippet, attachments), and `tgmux history` shows it as "↪ reply to msg N". The bot's own replies also record which message they replied to.
- **Edits**: when a user edits a message, the record is changed to the edited content (same key, newer version). Telegram does not notify about message deletion, so deleted messages remain in the records.
- **Why not SQLite**: Node 20 has no built-in SQLite, so using it would mean spawning an external `sqlite3` / `python3` process on every write, while records are written on the synchronous path of receiving messages; whether FTS5 is compiled in also varies by system, and the trigram tokenizer cannot find two-character Chinese words. So JSONL is kept (directly `grep`-able, one bad line does not affect the others), plus a disposable index file. The storage interface `HistoryBackend` is still abstract, so a SQLite backend can be added once Node 22's `node:sqlite` is widespread.

`--since` / `--until` accept ISO times or relative times such as `30m`, `2h`, `7d`. Retention can be set in config.json:

```json
"history": { "enabled": true, "retentionDays": 180, "maxPerChat": 50000 }
```

## Central hub (shared context across machines)

One machine runs the hub, and the tgmux daemons on other machines push messages to it and also read from it:

```bash
# hub machine
tgmux hub serve --port 8787                       # Binds only to 127.0.0.1 by default
tgmux hub serve --host 0.0.0.0 --tls-cert cert.pem --tls-key key.pem --rate 300
tgmux hub token create --name laptop              # The token is shown only once
tgmux hub token create --name ci --bot 123456 --chat -100123 --read-only
tgmux hub token list
tgmux hub token revoke <id>
```

```jsonc
// config.json on the daemon machine
"hub": { "url": "https://hub.example.com", "tokenFile": "~/.tgmux/hub.token" }
// Instead of tokenFile you can also use: tgmux secret set hub-token, or the environment variable TGMUX_HUB_TOKEN
```

- The daemon always keeps a local record; before pushing it writes to a local spool, retries with backoff when the hub is unreachable, and resumes pushing after a restart, so no data is lost. When the hub cannot be read, it reads locally instead.
- API: `POST /v1/events` (batched, idempotent by message key), `GET /v1/history`, `GET /v1/search`, `GET /healthz`. Authentication uses `Authorization: Bearer <token>`, and the hub stores only the SHA-256 of the token. Each token can be restricted by bot, chat, and read/write permission.
- The API also has `GET /v1/search?q=…` (full-text search, same rules as above) or `?reply_to=<message number>`, and `GET /v1/history` also accepts `reply_to`; the `replyTo` field in records is stored as is. `GET|POST /v1/bots` is the cross-machine bot roster (see "Multi-bot collaboration").
- **TLS**: `tgmux hub serve --tls-cert cert.pem --tls-key key.pem` serves HTTPS directly (the PEM files are re-read when they change, so renewing a certificate needs no restart). You can also still put a TLS reverse proxy (Caddy, nginx) in front, or go through an SSH tunnel / WireGuard; do not expose the plaintext port directly to the network.
- **Rate limiting**: each token may make at most `--rate` requests per minute (default 600, `0` turns it off; `--rate-burst` is how many can be made back to back), with a search counting as 5; a source IP with failed authentication gets at most 30 attempts per minute. When exceeded, it returns `429` with a `Retry-After` header, the daemon waits accordingly when pushing, and the event is recorded in the hub's audit log (`hub.rate_limited`).
- **Several hub processes**: by default the rate-limit buckets, node last-seen, primary/standby leases and the bot roster live in small locked files under the data directory (`state/`, `bots.json`), so several `tgmux hub serve` processes on the same `--data` (for example behind one load balancer) share one per-token budget. Across machines this needs a shared file system with atomic `O_EXCL` create and rename (NFSv3+); otherwise run one hub. `--memory-state` keeps that state per process.

### Credential hot reload

A running hub re-reads `tokens.json`, the certificate files and the revocation list within 2 seconds of a change, and `kill -HUP <hub pid>` forces it. `tgmux hub token revoke` and `tgmux hub cert revoke` therefore take effect at once. On the daemon side the token in `hub.tokenFile` and the client certificate in `hub.tls` are read again when they change, so rotating a node credential is: create the new one, replace the file on the node, revoke the old one. No restarts.

### Mutual TLS (optional)

```bash
# hub machine (needs openssl)
tgmux hub cert init --san hub.example.com --san 10.0.0.5   # private CA + hub server certificate in <data>/pki
tgmux hub serve --mtls --host 0.0.0.0                      # HTTPS; clients must present a certificate from that CA
tgmux hub cert issue laptop --out ./laptop-cert            # laptop.key, laptop.crt, ca.crt for that node
tgmux hub cert list
tgmux hub cert revoke laptop                               # or a serial number
tgmux hub cert renew-server --san hub.example.com          # new server certificate, picked up live
```

```jsonc
// config.json on the node
"hub": { "url": "https://hub.example.com:8787", "tokenFile": "~/.tgmux/hub.token",
         "tls": { "ca": "~/.tgmux/hub/ca.crt", "cert": "~/.tgmux/hub/laptop.crt", "key": "~/.tgmux/hub/laptop.key" } }
```

The bearer token is still required: the certificate proves the machine, the token decides what it may read and write. The CA key stays in `<data>/pki` (mode 600); client keys are written only to `--out`. Revocation is a serial list in `<data>/pki/index.json` that the hub checks on every request (no CRL to distribute: the hub is the only party that checks these certificates). `hub.tls.ca` alone (no `cert`/`key`) is also useful: plain TLS with a private CA.

Without openssl, make the files by hand and start with `--tls-cert server.crt --tls-key server.key --tls-ca ca.crt`:

```bash
openssl req -x509 -new -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -keyout ca.key -out ca.crt -days 3650 -subj "/CN=tgmux hub CA"
openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -keyout server.key -out server.csr -subj "/CN=hub"
printf "subjectAltName=DNS:hub.example.com\nextendedKeyUsage=serverAuth\n" > server.ext
openssl x509 -req -in server.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 825 -extfile server.ext -out server.crt
openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -keyout laptop.key -out laptop.csr -subj "/CN=laptop"
printf "extendedKeyUsage=clientAuth\n" > client.ext
openssl x509 -req -in laptop.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 365 -extfile client.ext -out laptop.crt
```

Any other tool that makes a CA and certificates with those key usages works too (for example step-ca or cfssl). To revoke a hand-made certificate, add `{ "serial": "<hex>", "name": "laptop", "kind": "client", "notAfter": "…", "issuedAt": "…", "revokedAt": "<now>" }` to `certs` in `<data>/pki/index.json` (or pass `--tls-ca` and keep your own list there).

### Primary / standby daemons

Run the same bots on two machines; only the one that holds the hub lease polls Telegram:

```jsonc
"hub": { "url": "…", "primary": { "enabled": true, "ttlSeconds": 30 } }
```

- At start the daemon asks the hub for the lease of its first bot (`POST /v1/lease`). Held: it starts normally and renews every `ttlSeconds / 3`. Taken: it logs `telegram: standby` and checks again on the same interval, taking over once the lease expires.
- A primary that cannot renew (the hub is unreachable for most of a lease, or someone else holds it) stops and exits with code 75; the service manager restarts it and it comes back as a standby. A clean stop releases the lease, so the standby takes over at once.
- The lease holder is `hub.primary.holder`, else `hub.machineName`, else the host name, so a quick restart keeps the lease.
- The hub token needs write scope for that bot.
- What does not move: sessions, tmux panes and `state.json` stay on each machine, so a standby that takes over starts with no running sessions (history is on the hub). This is the part of botmux's `BOTMUX_COORDINATION_MODE=primary` that fits Telegram: botmux also moves sessions, schedules and dashboard logins between replicas through an external coordination store, which tgmux does not have.

### Hub status

`GET /v1/status` lists nodes (one per token), last seen, rate-limit use, client certificates, certificate expiry and leases; tokens made with `tgmux hub token create --admin` see every node, other tokens only their own. `tgmux hub status` prints the same from the data directory, and the daemon dashboard has a "Hub" page (`/api/hub`).

## Development

```bash
npm run build && npm test
```

The QA end-to-end suite (`test/e2e-*.test.ts`, `test/ext-e2e.test.ts`) starts the real daemon in a child process against a fake Telegram Bot API, a fake Claude TUI and an isolated tmux server, and checks what a user would see in the chat (messages, edits, buttons). The harness is `test/fixtures/e2e.ts`. It runs as part of `npm test`.

`node --test` runs test files in parallel, and other checkouts on the same machine may run the suite at the same time, so tests never share fixed resources: every file gets its own tmux server (`test/fixtures/isolate.ts`, preloaded by `npm test`, gives each process `tgmux-test-<pid>` unless the file picks its own name; the e2e harness uses `tgmux-qa-<name>-<pid>`), ports come from the kernel (`listen(0)`; the daemon's dashboard port is picked free and the harness restarts the daemon on another one if it was taken meanwhile), and waits are conditions with generous upper bounds instead of fixed sleeps. Do not add fixed socket names, fixed ports or `tmux kill-server` on a shared name.

