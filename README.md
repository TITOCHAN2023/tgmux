English | [繁體中文](README.zh-TW.md)

# tgmux

Use AI coding CLIs (Claude Code, Codex, Gemini, ...) from Telegram: one chat or forum topic is one CLI session.

- **Many CLIs**: Claude Code, Codex, Antigravity, OpenCode, Gemini, Cursor, Copilot, Kimi and more, in tmux or over a structured protocol. Switch with `/agent`.
- **Live status**: a status card shows state, elapsed time, tool steps and thinking; tmux agents also post a live terminal screenshot.
- **Approve from your phone**: permission prompts and the agent's questions become Telegram buttons.
- **One task, one space**: `/g` gives a task its own group (or topic), optionally with its own directory, git worktree and extra bots.
- **Automation**: scheduled tasks, message triggers, multi-step workflows, webhooks and a trigger API.
- **Runs on your machine**: a single daemon, a local web dashboard and terminal, encrypted secrets, per-turn credentials for the agent.

The design follows [botmux](https://github.com/deepcoldy/botmux) (the Lark / Feishu version); the code is a separate rewrite for Telegram. The layer that drives the agent CLIs is being ported from botmux itself (`driver: "adapter"`, [Agents → botmux CLI adapters](docs/guide/agents.md#botmux-cli-adapters-driver-adapter)); it installs botmux-style hooks in the CLI's settings.

## Quick start

**1. Install** (Linux or macOS):

```bash
curl -fsSL https://raw.githubusercontent.com/TITOCHAN2023/tgmux/main/install.sh | bash
```

The installer checks Node.js and tmux, puts tgmux in `~/.tgmux/app`, links the `tgmux` command into `~/.local/bin` and starts `tgmux setup`. Setup asks for a bot token from [@BotFather](https://t.me/BotFather), the default CLI and working directory, installs the boot service and starts the daemon.

**2. Pair**: setup ends with one line like this:

```
👉 From your own Telegram account, send this to @my_tgmux_bot (https://t.me/my_tgmux_bot):  /pair ABCD-EFGH
```

Send that message to your bot. You are now on the allow-list and an admin.

**3. Talk to your bot.** Each message goes to the CLI; the answer comes back in the chat. Try `/status`, `/screenshot` or `/new ~/projects/app`.

Other ways to install (npm, manual clone), updating and uninstalling: [Operations](docs/guide/operations.md).

## Requirements

| | |
|---|---|
| OS | Linux or macOS (the file sandbox is Linux only) |
| Node.js | 20 or later |
| tmux | needed by tmux agents (`claude`, `codex`, `agy`, ...); 3.2+ |
| git | used by the installer and `tgmux update` |
| An AI CLI | at least one installed and logged in: `claude`, `codex`, `agy`, `opencode`, `gemini`, ... |
| A Telegram bot | created with @BotFather; the host must reach `api.telegram.org` (set `HTTPS_PROXY` if needed) |

Run `tgmux doctor` to check all of this.

## Common chat commands

| Command | What it does |
|---|---|
| `/new [path]` | Start a new session (optionally in another directory) |
| `/stop` | Interrupt the current turn; the session is kept |
| `/status` | Session status: agent, directory, state |
| `/agent [id]` | Switch the CLI (Claude, Codex, ...) |
| `/cd <path>` | Change the working directory (starts a new session) |
| `/sessions` | This chat's sessions; closed ones have a Resume button |
| `/resume [id]` | Resume a closed session |
| `/retry` | Resend the last message |
| `/fork <task>` | Branch into a new session that inherits the context |
| `/screenshot` | Terminal screenshot (tmux agents) |
| `/term` | Writable web terminal link (sent to you privately) |
| `/model`, `/effort` | Pick the model and reasoning effort with buttons |
| `/usage` | Token usage of this session and chat |
| `/schedule …` | Scheduled tasks, e.g. `/schedule 0 9 * * 1-5 check CI` |
| `/g <name>` | Create a dedicated group for one task |
| `/lang <code>` | Interface language of this chat (`en`, `zh-TW`, `zh-CN`, `ja`, `ko`, `es`) |

Other messages, images and files go to the CLI. Unknown `/commands` are passed to the CLI as-is (for example `/compact`). Full list: [Commands](docs/guide/commands.md).

## Learn more

| Topic | Page |
|---|---|
| Every `config.json` field, language settings | [Configuration](docs/guide/configuration.md) |
| Chat commands, admin commands, the `tgmux` CLI | [Commands](docs/guide/commands.md) |
| How answers reach Telegram (`send` / `observe`) | [Reply modes](docs/guide/reply-modes.md) |
| Status card, streaming, terminal screenshots | [Status and screenshots](docs/guide/status-and-screenshots.md) |
| Supported CLIs, question forwarding, file sandbox | [Agents](docs/guide/agents.md) |
| Usage ledger, pricing, daily budgets | [Usage and budgets](docs/guide/usage-and-budgets.md) |
| Web dashboard and web terminal | [Dashboard](docs/guide/dashboard.md) |
| Scheduled tasks and message triggers | [Schedules](docs/guide/schedules.md) |
| `/g`, topics, private chat modes, group context | [Groups](docs/guide/groups.md) |
| Several bots, handoffs, bots on other machines | [Multi-bot](docs/guide/multi-bot.md) |
| Multi-step workflows | [Workflows](docs/guide/workflows.md) |
| Hooks, trigger API, webhooks, voice | [Integrations](docs/guide/integrations.md) |
| Plugins, model proxy, decision board | [Plugins, proxy, decisions](docs/guide/plugins-proxy-decisions.md) |
| Message history, search, central hub | [History and hub](docs/guide/history-and-hub.md) |
| Who may do what: admins, users, guests, dashboard roles | [Permissions](docs/guide/permissions.md) |
| Threat model, secrets, credentials | [Security](docs/guide/security.md) |
| Service, logs, doctor, update, uninstall | [Operations](docs/guide/operations.md) |
| Building, tests, architecture | [Development](docs/guide/development.md) |

API references: [dashboard](docs/dashboard-api.md), [integrations](docs/integrations-api.md), [plugins](docs/plugins-api.md), [chat features](docs/chat-api.md).

## Differences from botmux

- Telegram instead of Lark / Feishu: no interactive cards, so replies are Markdown messages with inline buttons; buttons do not block the agent (a click becomes the next message).
- A bot cannot create Telegram groups, so `/g` lets you create the group with Telegram's chat picker (or uses a forum topic, or your own account through MTProto).
- `send` mode detects the end of a turn from the screen or the protocol, not from hooks; without a final reply, tmux agents get one reminder, then the chat gets an explanation and a screenshot.
- Replies are never read from the CLI. Like botmux, thinking and tool progress are read passively from the CLI's transcript / protocol for display only (status card, `<tg-thinking>` draft); `/cot off` hides it, `cotEnabled: false` stops reading. See [Reply modes → Thinking side channel](docs/guide/reply-modes.md#thinking-side-channel-cot-display-only).
- Primary / standby daemons share a lease through the hub; sessions do not move between machines.

Details: [Reply modes → Differences from botmux](docs/guide/reply-modes.md#differences-from-botmux).

## Security

The bot runs commands on your machine, so treat it like a remote shell: keep `allowedUsers` short and use `bypassPermissions` only in isolated environments. See [Security](docs/guide/security.md) and [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE). Parts ported from botmux (MIT): see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
