# Permissions

[← README](../../README.md)

Who may do what in tgmux, and where it is set. Storage of secrets and the threat model: [Security](security.md).

## The idea

1. **Talking to an agent is close to having a shell.** An agent without a sandbox can do whatever the system account of the daemon can do. Give access only to people you would let use that account.
2. **What hands out power is decided on the host.** A bot or a Telegram login may take rights away or use the ones it has; the settings that create new power need a terminal on the host or the token login.
3. **Each bot has its own circle.** The admin of one bot is not an admin of the others, and not of the host.

## People

| Who | Set in | Can |
|---|---|---|
| Host | a terminal of the host, or the token link from `tgmux dashboard` | everything |
| Global admin | `admins` | manage all bots, `/admin pair`, manage people on every list |
| Admin of a bot | `bots[].admins` | the same kind of management, for that bot only |
| User | `allowedUsers`, or `bots[].allowedUsers` | all chat commands and buttons of the bot |
| Guest | a grant, an on-call group, an open private chat | talk to the agent, a few harmless commands |
| Anybody else | | nothing; in a group they can ask for access |

A bot with its own non-empty list uses **only** that list; with an empty or missing one it uses the global list. So emptying a bot's list opens the bot to the global users, it does not close it. And the first id you put on it shuts out everybody who is not on it, you included: add yourself too. The same goes for `bots[].admins`: in the chats of that bot only the admins on its own list count (the dashboard still accepts global admins).

## Guests

Guests get in through `/grant` (one person with a time and message limit, or the whole group), an approved request card, `/oncall`, or `p2pOpen`. They share the session and the agent of the chat they are in.

- They can talk, send files, answer the questions of a turn they started, and use `/help`, `/start`, the read-only forms of `/role`, `/mention_mode` and `/assistant`, and `/close` for a topic they started.
- They cannot use other commands, permission prompts, stop or terminal buttons, answer for somebody else, or leave a scheduled task behind.
- `restrictGrantCommands` takes all commands away from people with a personal grant; `canTalkDaemonCommands` allows more. `blockedUsers` keeps somebody out, except users and admins of the bot.

- Assistant mode (`assistantMode`) is meant for strangers: private chats are open to everybody, and whoever adds the bot to a group owns it there. That is why it forces a sandbox. `/revoke <user>` ends the ownership.

A guest can still ask the agent to do something, so for guests use a sandboxed agent or a separate system account.

## Chat commands

| Commands | Who |
|---|---|
| Sessions, agents, folders, `/term`, `/schedule`, `/workflow`, `/g`, `/revoke` | users of the bot |
| `/admin`, `/grant` and approving requests, `/oncall bind\|unbind`, `/assistant owner`, `/role team\|cap`, saving role profiles, `/cot`, `/models <value>`, `/budget override` | admins of the bot |
| `/admin pair`, `/dash local\|public\|url`, `/dash shell lock\|off`, `/workspace`, changing the workflow library | global admins |

- `/admin revoke` by the admin of one bot only changes that bot's lists. It also ends the person's grants. It refuses to take the last person off a bot's own list, because an empty list would open the bot to the global users.
- Changing somebody else's scheduled task needs its creator or an admin ([`schedule.permissions`](schedules.md)).
- A workflow gate with `approvers` waits for one of them; skipping it needs one of them too. Gates and blocked steps are decided by people, never by the agent in a session.
- A button only works through the bot it belongs to.
- An agent acts for the person who started the turn. When several people write into one turn, the one with the fewest rights counts, and only the person who started it (or a user of the bot) answers its questions. Handing work to another bot (`tgmux handoff`) needs everybody in the turn to be allowed there.
- Where the agent runs in a sandbox, only an admin of the bot can switch to one without (`/agent`, `/schedule --agent`, a workflow with such a node). A sandboxed session cannot hand work to one.
- `/term` links are credentials. They stop working after `dashboard.termLinkMinutes`, or when the listed user they were made for loses access. A guest's link works until it expires.

## Dashboard

| Role | How | Can |
|---|---|---|
| owner | token link, or [code and device key](dashboard.md#log-in-with-code-and-device-key) | everything |
| admin | opened from Telegram, global admin | management, not the list below |
| admin of single bots | opened from Telegram, only in `bots[].admins` | see and change those bots only; schedules only to chats the bot has seen |
| viewer | opened from Telegram, a user, `miniApp.viewers: true` | read-only pages about the bots they may use |

**Owner login only:** user and admin lists, `permissionMode`, `extraArgs`, `schedule.permissions`, address and login of the dashboard, open private chats, default on-call, assistant mode, the decision board (`steward`), schedule preconditions, creating or rotating API tokens and webhooks, hooks, plugins, installing or updating skills, adding bots, editing agents, `allowedBots`, `restrictGrantCommands`, `canTalkDaemonCommands`, `customPassthroughCommands`, `assistantTemplateDir`.

Admins of single bots do not get the pages about the whole host (config, logs, hooks, connectors, skills, plugins, customization, model proxy, hub, system). Workflows are read-only for them there, and whiteboards of private chats are not listed. Context sharing in a group counts for every bot there: global admins only.

Whoever manages more than one bot opens the dashboard from the primary bot, or from any bot whose login Telegram has signed.

**Host terminal:** owner login, plus a global admin registered on the host, plus a confirmation in Telegram for every use ([details](dashboard.md#host-terminal)).

## Commands on the host

Commands that hand out power or change the host are refused inside a bot session, so an agent cannot be asked to run them:

| Refused in a session | Still allowed there |
|---|---|
| `setup`, `init`, `pair`, `service …`, `dashboard …`, `serve`, `attach` | `setup --help` |
| `secret set\|rm\|rekey`, `secret backend <where>` | `secret list`, `secret backend` |
| `hub serve`, `hub token create\|revoke`, changing `hub cert …` | `hub status`, `hub token list`, `hub cert list` |
| `group login\|logout`, `model-proxy key …`, `agy-hook install\|uninstall` | their `status` |
| `plugin install\|enable\|disable\|remove`, `plugin service start\|stop\|restart` | `plugin list\|info\|skill`, `plugin service status\|logs` |
| `api token add\|revoke`, `webhook add\|rotate\|enable\|disable\|rm` | `api token list`, `webhook list\|logs` |
| `voice tts\|asr\|disable`, `hooks test` | `voice status\|test-tts\|test-asr`, `hooks list` |
| `skills add\|update\|rm`, `prompt set\|reset\|rollback\|import` | `skills list\|show`, `prompt show\|history\|export` |
| `decide answer` | `decide ask\|list\|cancel` |
| `session start\|send\|close\|bind\|publish` (they act as the host) | `session list\|result\|wait` |

- Anything not known to be harmless is refused too; the list is `BOT_COMMANDS` in `src/host-only.ts`.
- `update`, `restart`, `stop` and `start` stay allowed on purpose, so you can ask an agent to update tgmux.
- `status`, `list`, `logs`, `doctor` and `usage` only read, and are allowed.
- Everything the daemon starts counts as a session: your hooks, plugin services and schedule preconditions too. Without the credential of a session, `schedule`, `workflow` and `whiteboard` are refused there as well.
- `tgmux dashboard shell on` and `tgmux dashboard otp setup`, `otp add` also need a person at an interactive terminal.

`send`, `history`, `schedule`, `handoff`, `peers`, `ask`, `assign`, `whiteboard` and `workflow` run inside a session with a credential of that session, and act on its own chat ([details](security.md#per-turn-ipc-credentials)). `peers`, `ask` and `assign` can reach other sessions of the person who asked. When a session is closed, its credentials stop working, for reading too.

## API tokens and webhooks

- **API token**: the bots and chats in its scope. Without `--admin` it cannot set `workingDir` or `env`, and `options.agent` cannot go from a sandboxed agent to one without a sandbox.
- **Webhook connector**: its own bot, and its own chat (and topic, if one is set). This also holds for `?sessionId=` and for polling results. `--allow-chats` adds chats to `--new-topic`, and limits `--request`; a `--request` connector without it reaches every chat of the bot. Details: [Integrations](integrations.md#webhooks).

## What this does not protect against

- **An agent without a sandbox.** It runs as the same system account and can read the config and the tokens. The refusals above stop requests, not a hostile program.
- **The file sandbox is not a wall.** It limits what an agent reads and writes, but it uses the same system account, network and CLI login as the host, and for most CLIs can read and change the transcripts of the other sessions (Claude: those of the same directory). For people you do not trust, use a separate system account or machine.
- **A leaked token link.** It is the host's key: rotate it with `tgmux dashboard rotate`.
- **A leaked bot token.** Whoever has it controls the bot; replace it with @BotFather. Let nobody else create the bots you add.

## Recipes

| You want | Do |
|---|---|
| Only yourself | nothing: one id in `allowedUsers` and `admins` |
| A colleague with full use of all bots | `/admin pair` |
| A colleague for one bot | their id and yours in that bot's `allowedUsers`, set with the token login |
| Somebody who runs one bot for a team | their id and yours in `bots[].admins` and `bots[].allowedUsers`, and a separate system account |
| A question from outside | `/grant` with a short time and few messages |
| Somebody out | `/admin revoke`; `/revoke` for a guest. In a group that is open to everybody, also `/revoke` or `/oncall unbind`, or block them |
