# Multi-bot collaboration

[← README](../../README.md)

One daemon can run multiple Telegram bots at the same time, each bound to a different default agent. Put them in the same group and one can write while another reviews.

```json
"bots": [
  { "name": "main", "defaultAgent": "claude" },
  { "name": "codex", "defaultAgent": "codex", "defaultCwd": "~/projects/app" }
]
```

- Each bot's token is stored in an encrypted secret: the first bot keeps using `bot-token`, the others use `bot-token-<name>` (renamable with `tokenSecret`); write it with `tgmux secret set bot-token-codex`, or set the environment variable `TGMUX_BOT_TOKEN_CODEX`.
- Each bot can have its own `allowedUsers` and `admins` (the global ones are used when a bot's own list is unset or empty, as in botmux; pairing with any such bot therefore lets the user in on all of them; see [Commands → Admin commands](commands.md#admin-commands-admin)).
- Sessions, preferences (`/cd`, `/agent`) and message history are all separated per bot: in the same topic, two bots each have their own session. The session key is `<bot>/<chatId>:<threadId>`; state from the old single-bot version is automatically assigned to the first bot at startup. When `bots` is not configured, the bot is named `main`, so when going from a single bot to multiple bots, name the first bot `main` so that existing sessions still connect.
- `/sessions`, `/resume` and `/fork` only see and restore sessions of the current bot; `/cot` and `/usage` are also computed per bot.
- Without a `bots` field, behavior is the same as before.
- Per-bot fields: `name`, `tokenSecret`, `defaultAgent`, `defaultCwd`, `allowedUsers`, `admins`, `allowedBots`, `locale`, `capabilities`, `description`, `groupCreation` ([Groups](groups.md)), plus any [chat option](configuration.md#chat-options).
- The easiest way to add a bot: `tgmux setup --add-bot` (interactive), or `tgmux setup -y --add-bot codex --token-stdin --agent codex < token.txt`. It validates the token, stores it as `bot-token-<name>`, adds the bot to `bots` (when there was no `bots` before, the existing bot is recorded as `main`), and reminds you about privacy mode. A running daemon connects the new bot at once: the other bots and their sessions are not interrupted. If that fails, the reason is shown and `tgmux restart` brings it online; a restart is also needed after removing a bot, changing a token, or editing `bots` by hand, and with `hub.primary`. At its end, `tgmux setup` also asks whether to add another bot.

## Handoffs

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

## Sessions asking and assigning work to each other

A handoff switches to another bot in the same chat. To reach one of your sessions in **another group or topic**, just tell the agent "ask fleet how the 128 machine is doing". It uses these commands:

```bash
tgmux peers                      # sessions it can reach: name [id], agent, state, directory
tgmux peers read fleet           # latest messages of that chat; does not wake the session, costs no tokens
tgmux ask fleet 'How much disk space is left?'
tgmux ask --wait <request id>    # keep waiting
tgmux assign fleet 'Remove temporary files older than 30 days and report how much was freed'
```

- **The name is the address**: a session is named after its group by default, `/rename` changes it. When two share a name, use the id in brackets. Different agents (Claude, Codex, Antigravity …) can reach each other.
- **Both sides are visible**: the asking chat and the asked chat each show a notice, and the answer appears in the asked chat as usual.
- **Nobody is interrupted**: a busy session gets the question after its turn; a stopped one is woken first (a long old session reads its whole context again, which costs tokens).
- **How the answer returns**: within 90 seconds the asking agent gets it on the spot; later, the answer starts a new turn there. A question waits up to 30 minutes, assigned work up to 6 hours; a failure, a stop or a timeout is reported. After a daemon restart questions go on; half-done work is not repeated but reported as cut off.
- **Who can reach whom** depends on the person who started the turn: they must be an admin of the other session's bot or the owner of that session. Guests of a group cannot use the agent to look into your other chats. A sandboxed session only reaches sandboxed ones. The answer shows up in the asking chat, where every member can read it.
- **Turn it off**: `/peers off` in a chat hides its sessions from the others; `/peers` lists the latest exchanges.
- **Safeguards**: the other session is told that this is not the user in person, and a question is only answered, without changing files. `assign` works only in turns the user started; the other session keeps its own permission settings and asks for confirmations in its own chat. A session that is answering cannot ask back, and a question is passed on at most once. Each session may ask 12 times in 10 minutes, and 30 times a day while no person writes to it.

This works between sessions of one daemon.

## Bots on other machines (hub roster)

A daemon with `hub` configured registers its bots (name, username, default agent, `capabilities`, `description`) with the hub after startup and every 10 minutes; `tgmux bots` and `/bots` then list an extra "Other machines" section, with entries not updated for 30 minutes marked "offline". You only see bots within the scope of the hub token (`--bot`); the roster is self-reported by each daemon and only lets people and agents know who can be called, not an authorization basis. `tgmux bots --local` lists only the local machine.

```jsonc
"bots": [{ "name": "main", "capabilities": ["review", "ops"], "description": "Reviews PRs, watches monitoring" }],
"hub": { "url": "https://hub.example.com", "machineName": "build-box", "roster": true }
```

## Bots across daemons

By default, a Telegram bot cannot see messages from other bots. Starting with Bot API 10.0 (May 2026), you can enable bot-to-bot communication for a bot in @BotFather (both sides must enable it). Once enabled, add the other bot's user id to this bot's `allowedBots`, and when the other bot @-mentions your bot or replies to its messages, they are handled as ordinary requests. Bots within the same daemon do not need this setting: their handoffs go through internal delivery, and messages they receive from each other via Telegram are always ignored so nothing is processed twice.
