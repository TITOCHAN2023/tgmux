# Configuration

[← README](../../README.md)

Settings live in `~/.tgmux/config.json` (mode 600). `tgmux setup` writes the basics; everything else is optional. Most changes need `tgmux restart`. Admin commands (`/admin …`) and the dashboard write the file for you and apply at once.

The data directory is `~/.tgmux` unless `TGMUX_HOME` is set.

## Core fields

| Field | Default | Description |
|---|---|---|
| `allowedUsers` | `[]` | Telegram user ids allowed to use the bot. Empty denies everyone. `/pair` adds users for you |
| `admins` | `[]` | Admins (a subset of `allowedUsers`). The first person to pair becomes one |
| `defaultCwd` | `~` | Working directory for new sessions |
| `defaultAgent` | `claude` | Agent for new sessions (a key of `agents`); see [Agents](agents.md) |
| `agents` | built-in list | Add or override agents: `{"id": {"driver": "tui", "command": ["opencode"], "options": {...}, "sandbox": false}}` |
| `permissionMode` | `acceptEdits` | Passed to `claude --permission-mode` (`default`, `acceptEdits`, `plan`, `bypassPermissions`) |
| `extraArgs` | `[]` | Extra arguments for every Claude launch |
| `idleMinutes` | `30` | Idle headless (stream-json) processes stop after this long; the session is kept and resumed next time |
| `editIntervalMs` | `1500` | Minimum time between two edits of a streaming message |
| `replyMode` | `send` | `send`: the agent replies with `tgmux send` and tgmux does not touch the CLI. `observe`: tgmux reads the CLI's output (intrusive). See [Reply modes](reply-modes.md) |
| `showUsageInFooter` | `true` | Show input / output tokens and context use at the end of a reply, when the CLI reports them |
| `streamMode` | `auto` | How replies stream: `auto`, `edit`, `draft`, `rich`. See [Status and screenshots](status-and-screenshots.md#streaming-streammode) |
| `screenshot` | auto-detected | `fonts` (`mono`, `cjk`, `emoji` font paths), `fontSize` (14), `scale` (1.5), `intervalMs` (10000), `defaultMode` (`screenshot` or `hidden`), `update` (`resend` or `edit`) |
| `locale` | `en` (see below) | Interface language: `en`, `zh-TW`, `zh-CN`, `ja`, `ko`, `es` or `auto`. Also per bot: `bots[].locale` |
| `timezone` | host time zone | IANA time zone for schedules (e.g. `Asia/Taipei`). `TGMUX_TIMEZONE` wins |
| `workCalendar` | `~/.tgmux/work-calendar.json` | Holiday file for `--workdays`; see [Schedules](schedules.md#advanced-options) |
| `schedule` | — | `{"permissions": {"create", "manage", "claim"}}`; see [Schedules](schedules.md#advanced-options) |
| `workflows` | `{"enabled": true}` | `dir` (default `~/.tgmux/workflows`), `maxConcurrent` (5); see [Workflows](workflows.md) |
| `bots` | one bot | Several bots in one daemon; see [Multi-bot](multi-bot.md). `tgmux setup --add-bot` adds one |
| `group` | — | `/g` settings: `backend`, `workspaceChatId`, `iconColor`, `autoTitle`, `worktreeDir`, `mtproto`; see [Groups](groups.md) |
| `groupContext` | `{"enabled": true, "maxMessages": 20, "maxChars": 4000}` | Catch up on missed group messages when called; see [Groups](groups.md#group-context-sharing) |
| `history` | `{"enabled": true}` | Message history: `retentionDays`, `maxPerChat`, `recordHost`; see [History and hub](history-and-hub.md) |
| `hub` | — | Central hub for several machines: `url`, `tokenFile`, `machineName`, `roster`, `tls`, `primary`; see [History and hub](history-and-hub.md#central-hub) |
| `dashboard` | `{"enabled": true, "host": "127.0.0.1", "port": 7895}` | Web dashboard; also `publicUrl` (behind a reverse proxy) and `termLinkMinutes` (writable terminal link lifetime, default 60); see [Dashboard](dashboard.md) |
| `ipc` | `{"turnGraceSeconds": 120, "sessionSecret": "grace"}` | Per-turn credentials: `turnGraceSeconds`, `sessionSecret` (`grace`, `always`, `never`), `secretInEnv` (default false), `restartWindowMinutes` (default 30, `0` = do not persist); see [Security](security.md#per-turn-ipc-credentials) |
| `pricing` | — | Price table (inline or a JSON file path) to estimate cost; see [Usage and budgets](usage-and-budgets.md#pricing) |
| `budgets` | — | Daily limits: `{"chatDaily": {"usd": 5}, "botDaily": {"usd": 20, "tokens": 50000000}, "chats": {...}, "bots": {...}, "warnAt": 0.8}` |
| `recovery`, `resources`, `turnResults` | — | Auto retry and quota fallback, runner limits, stored turn results; see [Integrations](integrations.md) |
| `modelProxy`, `steward` | — | Local model API proxy and decision board; see [Plugins, proxy, decisions](plugins-proxy-decisions.md) |

Legacy fields from v0.1 still load: `claudeBin` (sets the `claude` command) and `defaultMode` (`tmux` → agent `claude`, `stream` → agent `claude-headless`) when `defaultAgent` is not set.

## Chat options

These can be set globally or per bot (`bots[].<field>`; the bot's value wins). The dashboard "Bot settings" page edits them. Reference: [docs/chat-api.md](../chat-api.md#config-fields-registerconfigfields-all-per-bot-botsx-global-x-is-the-fallback).

| Field | Description |
|---|---|
| `blockedUsers` | Users ignored everywhere (admins and `allowedUsers` cannot be blocked) |
| `p2pOpen` | Anyone may DM the bot to talk (operating commands still need `allowedUsers`) |
| `regularGroupMentionMode` | Whether groups need an @: `always` (default), `topic`, `never`, `ambient` |
| `soloGroupMentionBypass` | A group with one person and this bot needs no @ (default true) |
| `defaultOncall` | `{enabled, workingDir}`: bind a group to this directory (on-call) once a user of the bot adds the bot there or speaks to it |
| `restrictGrantCommands` | Guests (granted users) may only talk, no slash commands |
| `canTalkDaemonCommands` | tgmux commands guests may run, e.g. `["status", "help"]` |
| `grantDefaultMinutes`, `grantDefaultQuota` | Defaults of the grant card (60 minutes, 3 messages) |
| `autoGrantRequestCards` | An unauthorized @ in a group posts a request card (default true) |
| `grantRequestToOwnerDm` | Send request cards to the admins' private chats instead |
| `defaultModel`, `defaultEffort` | Model and reasoning effort for new sessions |
| `pinStreamingCard` | Pin the running status card in groups (needs pin rights) |
| `cardCommandButtons` | Up to 4 slash-command buttons on the status card, e.g. `[{"label": "🗜 Compact", "command": "/compact"}]` |
| `longTaskReminderMinutes` | Post a reminder when a turn runs this long (repeats; 0 = off) |
| `footerSignature` | Text appended to the final reply footer |
| `hideLocalAddresses` | Strip host paths and local addresses from replies |
| `feedback` | 👍 / 👌 / 👎 buttons on final replies: `{"enabled": true, "reasons": [...]}` |
| `customPassthroughCommands`, `disabledPassthroughCommands` | Extra slash commands passed to the CLI, or refused |
| `assistantMode`, `assistantTemplateDir` | Personal-assistant mode: one owner per session, per-owner directory, sandbox required; template files copied into it |
| `autoStartOnGroupJoin` | Start a session and greet when an allowed user adds the bot to a group |
| `autoStartOnNewTopic` | Start a session when a forum topic is created |
| `welcomeDm` | DM the admins once when the bot first comes online (default true) |
| `idleAutoCompact` | `/idlecompact` default for new sessions: `{enabled, minutes}` |

Per bot only: `name`, `tokenSecret`, `defaultAgent`, `defaultCwd`, `allowedUsers`, `admins`, `allowedBots`, `capabilities`, `description`, `groupCreation`. See [Multi-bot](multi-bot.md).

## Proxy

Set `HTTPS_PROXY` (or `TGMUX_PROXY`, which wins; `https_proxy` and `ALL_PROXY` also work). `tgmux service install` copies the current value into `~/.tgmux/env` so the service uses it too.

## Language

tgmux speaks English and Traditional Chinese (`en`, `zh-TW`).

- **Per chat**: `/lang <code>|auto|reset` sets the language of the current chat (`reset` removes the chat override); `/lang` alone lists the languages.
- **Config**: `locale` sets it globally, `bots[].locale` per bot. `auto` follows the sender's Telegram app language, or English when tgmux does not have it. Simplified script and `zh-CN` / `zh-SG` / `zh-MY` become `zh-CN`, other Chinese `zh-TW`.
- **Priority**: chat > bot > global > default.
- **Default**: a new install follows `LANG` / `TGMUX_LOCALE`, else English. An existing config without `locale` keeps Traditional Chinese, so upgrades do not change what you see.
- **CLI output** follows the config `locale`, else `LANG`.
- **Dashboard**: language switch in the header.
- **Agent prompts**: the routing prompts given to the agent are Chinese in Chinese chats and English in all others.
- **Quality**: English and Traditional Chinese are written by hand. Simplified Chinese is converted from Traditional; Japanese, Korean and Spanish are machine translated. A text that a language lacks is shown in English. Corrections are welcome.

To add a language: add it to `LOCALE_INFO` in `src/i18n/types.ts` and to `LOCALE_NAMES` in `web/dashboard/i18n.js`. Then `node --import tsx scripts/i18n.mts missing <code> todo.json` writes the texts to translate, and `... import <code> todo.json` adds them. The same two commands fill in texts added later.

## Environment variables

| Variable | Effect |
|---|---|
| `TGMUX_HOME` | Data directory (default `~/.tgmux`) |
| `TGMUX_BOT_TOKEN` | Bot token instead of the secret store (`TGMUX_BOT_TOKEN_<NAME>` for other bots) |
| `TGMUX_PROXY`, `HTTPS_PROXY` | Proxy for Telegram |
| `TGMUX_LOCALE` | Default language of a new install |
| `TGMUX_TIMEZONE` | Time zone for schedules |
| `TGMUX_MASTER_KEY` | Master key of the secret store instead of `secrets.key`; see [Security](security.md) |
| `TGMUX_SOCK` | IPC socket path (default `~/.tgmux/run/tgmux.sock`) |
| `TGMUX_TMUX_SOCKET` | tmux server name (default `tgmux`), to isolate test daemons |
| `TGMUX_NO_CANVAS` | `1` = text screenshots only |
| `TGMUX_FONT_MONO`, `TGMUX_FONT_CJK`, `TGMUX_FONT_EMOJI` | Screenshot fonts |
| `TGMUX_NO_SYSTEMD` | Make `tgmux service install` use cron instead of systemd |
| `TGMUX_NODE` | Node binary used by `bin/tgmux` and the cron script |
