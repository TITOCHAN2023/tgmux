# Commands

[← README](../../README.md)

## Chat commands

Send these in a private chat with the bot, or in a group / topic where the bot is. Any other message starting with `/` is passed to the CLI as-is (for example `/compact`), with no envelope and no expected reply.

### Sessions

| Command | Effect |
|---|---|
| `/new [path]` | Start a new session |
| `/stop` | Interrupt the current turn; the session is kept |
| `/status` | Show session status |
| `/cd <path>` | Change the working directory. Starts a new session, because Claude stores history per directory |
| `/agent [id]` (`/cli`, legacy `/mode`) | Switch the CLI; without an id, list the agents |
| `/attach` | Show the `tmux attach` command |
| `/term` | Get a writable web terminal link. Always sent by private message, never posted in a group |
| `/close` | Close the session. History is kept; come back with `/resume` |
| `/sessions` | Running and recently closed sessions of this chat (all topics included); closed ones have a "▶ Resume" button |
| `/resume [id]` | Restore a closed session: same agent, directory and CLI session (tmux agents are re-attached or restarted with resume). Without an id it restores the most recently closed one here; if a session already exists here, `/resume` without an id is passed to the CLI as is. With a full session id from another chat, it copies the session here like `/fork` |
| `/retry` | Resend the session's previous message (10-second cooldown; `/stop` first if it is running) |
| `/rename <name>` | Name the session (shown in `/status`, `/sessions`, the dashboard, `tgmux list`). While the CLI runs, the CLI's own name is synced too: Claude (tmux) gets `/rename <name>` (after the turn if one is running), Codex uses the app-server's `thread/name/set`; other CLIs only change tgmux's name. Without a name (Claude tmux, idle): `/rename` goes to Claude, Claude names the conversation, and tgmux reads the `custom-title` back from the transcript |
| `/restart` | Restart the CLI process and continue the same context with resume |
| `/fork <task>` | Fork a new session with the task as its first message. Claude uses `--resume <id> --fork-session`, Codex `thread/fork` (full context); other CLIs get a summary of the recent conversation. In forum groups (bot needs Manage Topics) and private chats with topics it opens a new topic; elsewhere the new session replaces the current one (the original is reachable with `/resume`). Queued while the source is busy |
| `/forklist` | Sessions forked from this one: status, how context was inherited, topic link |
| `/relay` | Move your session here |
| `/quote` | Quote another topic as material |
| `/adopt`, `/detach` | Attach to a CLI already running in local tmux, or a recent Claude / Codex conversation; `/detach` leaves the CLI running. See [Integrations](integrations.md) |

### Display

| Command | Effect |
|---|---|
| `/cot on\|off` | Show or hide the tool timeline and thinking snippets for the whole chat (the status line stays). Admins only, as in botmux |
| `/screenshot` (`/shot`) | Send a terminal screenshot (tmux agents) |
| `/display screenshot\|hidden` | Live screenshot while a turn runs (per session, on by default) |
| `/keys` | Terminal key pad: Esc ↑ ↓ Enter Tab ^C |
| `/card pin on\|off\|status` | Pin the status card in this group |

### Models and work

| Command | Effect |
|---|---|
| `/model`, `/effort` | Switch model / reasoning effort with buttons |
| `/modelpin <model> [effort]` | Pin model and effort for this chat |
| `/models <model\|default> [effort]` | Admins: the bot's default model for new sessions |
| `/repo` | Pick a repository and start a new session (`/repo wt` creates a worktree first) |
| `/role …` | Role (persona) of the bot in this chat: `set`, `set-mode`, `inject`, `team`, `cap`, `profile` |
| `/rewind`, `/btw <question>` | Claude (tmux): rewind; ask a side question without interrupting the work |
| `/idlecompact on\|off\|<minutes>` | Compact idle sessions automatically |
| `/autoclose <minutes>\|off` | Close idle sessions automatically |
| `/project enable\|disable\|status\|card` | Project mode and the pinned progress card |
| `/assistant [status\|claim\|owner <id>]` | Personal-assistant mode |
| `/usage` | Token usage of this session and of this chat today and over 7 days, plus a picture of the CLI's own usage screen (Claude and Antigravity `/usage`, Codex `/status`; sent after the running turn when busy; agent `options.usageCommand` overrides the command, `false` turns it off) |
| `/budget` | Today's budget use. Admins: `/budget override` lifts this chat's limit for today, `/budget clear` restores it |
| `/tts` | Read the previous reply aloud as a short voice summary |
| `/skills` | Installed skills |

### Groups, automation and bots

| Command | Effect |
|---|---|
| `/g [name] [options]` (`/group`) | A dedicated space per task; see [Groups](groups.md) |
| `/t [title]`, `/tw [title]` | New topic and session in this forum group; `/tw` creates a git worktree first |
| `/reply-mode chat\|topic\|group` | How each new private message opens a session (menu entry `/reply_mode`) |
| `/topics [name]` | Admins: create a topics group with one button; in a forum group, same as `/workspace` |
| `/workspace` | Admins: make this forum group the `/g --topic` workspace |
| `/invite all`, `/dismiss` | Inside a `/g` space: invite the people from the original chat; close the space |
| `/grant [count]`, `/revoke` | Let others in a group talk to the bot, admins only (whole group, or reply to / @ someone); take it back |
| `/mention_mode always\|topic\|never\|ambient` | Whether groups need to @ the bot |
| `/oncall bind <dir>\|unbind\|status` | On-call group: anyone can ask, fixed directory (changing it: admins only) |
| `/serial on\|off` | Process group messages one at a time |
| `/context-sharing on\|off\|default` | Group context sharing for this group (menu entry `/context_sharing`); see [Groups](groups.md#group-context-sharing) |
| `/schedule …` | Scheduled tasks; see [Schedules](schedules.md) |
| `/workflow …` | Workflows; see [Workflows](workflows.md) |
| `/decisions [id]` | Pending decisions of the decision board |
| `/bots` | Bots of this daemon (and, with a hub, of other machines) |
| `/peers [on\|off]` | May your other sessions read, ask and assign work to the sessions here; latest exchanges (see [Multi-bot](multi-bot.md)) |
| `/introduce` | The bot introduces itself: agent, what it can do, how to call it, the other bots; warns when privacy mode is on |
| `/dash` | Open the dashboard as a Telegram Mini App |
| `/dash local\|public [port]` | Listening mode: this host only (bring your own tunnel) / open to the network (global admins, at once) |
| `/dash shell [lock\|off]` | Host terminal in the dashboard: show, lock now, turn off ([details](dashboard.md#host-terminal)) |
| `/dash url [<domain>\|<ip:port>\|off]` | Custom address for links; without an argument shows the current setup and tests it |
| `/lang <code>\|auto\|reset` | Interface language of this chat; see [Configuration](configuration.md#language) |
| `/pair <code>` | Join the allow-list with a pairing code |
| `/admin …` | Admins only, see below |
| `/help` | Command list |

Telegram commands cannot contain `-`, so menus show `/reply_mode`, `/context_sharing` and `/mention_mode`; typing the `-` form also works.

**Quoted messages**: reply to (quote) a message and address the bot, and the prompt starts with "The user quoted message #N (who): "content"". Images and files of the quoted message are downloaded too and their paths handed to the agent (up to 20 MB each, like normal attachments). The automatic "topic opening" message of a forum topic does not count as a quote.

**Attachments**: images, files and voice messages are downloaded locally and the path is given to the CLI. Voice messages are transcribed when speech-to-text is set up ([Integrations](integrations.md)).

## Admin commands (`/admin`)

Admins only; others are refused and the attempt is written to the audit log. Changes are written back to `config.json` (atomic write, other fields kept) and apply at once.

| Command | Effect |
|---|---|
| `/admin users` | List `allowedUsers` (★ marks admins) and each bot's own list |
| `/admin pair` | Global admins. One-time pairing code, always sent by private message (even when used in a group). If you never messaged the bot privately, it asks you to send `/start` first |
| `/admin revoke <userId>` | Remove from `allowedUsers`, `admins` and every bot's lists; refused from the next message on. An admin of a single bot only removes people from that bot's own lists. You cannot remove yourself or the last admin |
| `/admin promote <userId>` / `demote <userId>` | Make / stop being an admin (must be in `allowedUsers`; the last admin cannot be demoted) |
| `/admin sessions` | Running sessions across all chats and bots |
| `/admin kill <id>` | Close a session in any chat (unique id prefix) |

- **Per-bot admins**: a bot with `bots[].admins` only honors its own list (otherwise the global `admins`). There, `/admin promote|demote` edit its own list and `/admin sessions|kill` only see its own sessions. `/admin revoke` there only touches its own lists, and `/admin pair` is refused.
- **Menus depend on identity**: everyone sees the normal commands; admins also see `/admin` in their private chat with the bot (Telegram `BotCommandScope`, `scope: chat`), updated right after promote / demote / revoke and the first pairing. Group menus are the same for everyone (Telegram only knows "group administrators"); you can still type `/admin` in a group.

## Pairing

`tgmux setup` prints a code; `tgmux pair [--ttl MIN]` makes a new one (default 10 minutes). Send `/pair ABCD-EFGH` to the bot from your own account. The first person to pair becomes an admin. Only a hash of the code is stored; it is void once used or expired. A person who guesses wrong 5 times in a short period is blocked for a while, and a code is invalidated after 10 wrong attempts in total.

## The `tgmux` command

Run `tgmux` with no arguments for the full list. Most subcommands have `--help`.

| Command | Purpose |
|---|---|
| `tgmux setup` | Interactive setup; `--help` for scripted flags. See [Operations](operations.md#setup) |
| `tgmux pair [--ttl MIN]` | New pairing code |
| `tgmux doctor [--offline]` | Check the environment |
| `tgmux start [-d] [--console]`, `stop`, `restart [--force]`, `status [--json]`, `logs [-f] [-n N]` | Daemon lifecycle; see [Operations](operations.md) |
| `tgmux service install\|uninstall` | Boot service (systemd user unit or cron) |
| `tgmux update [--check] [--dry-run] [--force]` | Pull, rebuild and restart (alias `upgrade`) |
| `tgmux init` | Create `~/.tgmux/config.json` only |
| `tgmux list`, `tgmux attach <id-prefix>` | List sessions; enter a tmux session (Ctrl-b d to leave) |
| `tgmux dashboard [current\|rotate]` | Dashboard login link / rotate its token |
| `tgmux dashboard shell [on <Telegram id>\|lock\|off]` | Who can confirm the [host terminal](dashboard.md#host-terminal); `on` only from a terminal of the host |
| `tgmux dashboard otp [setup\|add [name]\|status\|devices\|remove <id>\|off]` | [Log in to the dashboard with code and device key](dashboard.md#log-in-with-code-and-device-key); `setup` and `add` only from a terminal of the host |
| `tgmux dashboard local\|public [port]`, `tgmux dashboard url …` | Same as `/dash local`, `/dash public`, `/dash url` |
| `tgmux send`, `history`, `skill`, `bots`, `handoff`, `peers`, `ask`, `assign`, `schedule`, `workflow`, `decide`, `project`, `dispatch`, `report`, `whiteboard` | Used by the agent inside a session; see [Reply modes](reply-modes.md) and the topic pages |
| `tgmux usage` | Token usage from the ledger |
| `tgmux secret list\|set\|rm\|rekey\|backend` | Encrypted secret store; see [Security](security.md) |
| `tgmux hub …` | Central hub; see [History and hub](history-and-hub.md) |
| `tgmux group login\|logout\|status` | Your own account for real groups (MTProto) |
| `tgmux agy-hook install\|uninstall\|status` | Antigravity question forwarding |
| `tgmux serve --api-only`, `session …`, `api token …`, `webhook …`, `hooks …`, `voice …`, `skills …`, `prompt …` | [Integrations](integrations.md) |
| `tgmux plugin …`, `model-proxy …` | [Plugins, proxy, decisions](plugins-proxy-decisions.md) |
