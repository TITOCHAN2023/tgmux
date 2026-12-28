# Groups: `/g`, topics and group context

[← README](../../README.md)

Using tgmux in groups: a dedicated space per task (`/g`), topics (`/t`, `/tw`), private chat modes, and how bots catch up on group messages. Before using a bot in groups, turn off privacy mode in @BotFather (`/setprivacy` → Disable) so it sees messages that do not @ it; see [Group context sharing](#group-context-sharing).

In any group with the bot you can talk to it directly (by default with an @; see `/mention_mode`). In a forum supergroup (Topics enabled) each topic is an independent session.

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

## Topics groups: `/topics`

One group per project, one session per topic. Send `/topics [name]` (tgmux admins) and tap "Create a topics group" in your private chat with the bot: Telegram creates the group with Topics on and the bot as an admin with "Manage topics" (Bot API `chat_is_forum`), and tgmux makes it the workspace. For a group that already has Topics, make the bot an admin with "Manage topics" and send `/topics` (or `/workspace`) there. `"group": { "workspaceChatId": -100… }` in `config.json` and `tgmux setup -y --workspace-chat <id>` still work. There is one workspace at a time; earlier topics groups keep working on their own.

In a topics group:

- **Create a topic in Telegram** and say what you need. It takes the directory and agent of the main chat (General). If you are the only person in the group, no @ is needed; otherwise `/mention_mode` decides.
- **Close a topic** and this daemon's sessions in it close; **reopen** it and the last session resumes. Only people who may operate the bot trigger this.
- `/dismiss` in a topic ends only that topic. In General it still closes every session and the bot leaves.

Where `/g --topic` opens: if sent in a Forum group, it opens in that group; elsewhere it opens in the workspace; with no workspace, a private chat gets a private-chat topic (requires Threaded Mode in @BotFather). If none of these work, admins get the "Create a topics group" button and the topic opens once the group exists. `tgmux doctor` checks whether the workspace has topics enabled and whether the bot has the Manage Topics permission.

## Usage

```text
/g card race bug                        Create a space named "card race bug" and wait for you to describe the task inside it
/g                                      The name starts as "New session MM/DD HH:mm" (in the chat's language) and is generated after the first message
/g --start find why cart prices are wrong   The body is the task: start working right after creation, with an auto-generated title
(quote a message) /g --start             The task is the quoted message
/g payment refactor --agents codex --dir ~/pay --branch feat/refactor
/g --topic flaky test                   A forum topic instead of a new group, for this call only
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

**Session names**: a session in a `/g` space has the space's name; if another session already has it, a number follows (`fleet`, `fleet 1`, `fleet 2` …). Renaming the group or topic renames its sessions, except those named with `/rename`. The agent can give its own session a better name with `tgmux rename '<name>'` once it knows what the work is, so `tgmux list` and the dashboard tell what each session does; a `/rename` name stays. At start, the daemon names older sessions that have no name.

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

## `/t`, `/tw`: open a topic in the current Forum group

- `/t <title>`: opens a new topic and a new session in this group (or a topic-enabled private chat), reusing the current directory and agent; if you write the task after a line break, it starts working right away. Without a title it first uses "New session MM/DD HH:mm" and then generates a title automatically.
- `/tw <title>`: same, but first creates a git worktree from the repository in the current directory (`--branch` specifies the branch; if not given, `tgmux/<MMDD-HHmm>-<title>` is used).
- `--dir`, `--branch` and `--color` are also accepted.

## Private chat mode: `/reply-mode`

| Command | Effect |
|---|---|
| `/reply-mode chat` (default) | The whole private chat is one continuous session |
| `/reply-mode topic` | Each top-level private message opens a private-chat topic with its own session; replying inside a topic continues that session (requires Threaded Mode, otherwise it warns and falls back to ordinary private chat) |
| `/reply-mode group` | Each top-level private message opens a dedicated space and starts working, like `/g --start` |
| `/reply-mode inherit` | Go back to the bot's default (`groupCreation.privateReplyMode`) |

Telegram commands cannot contain `-`, so the menu entry is `/reply_mode`; typing `/reply-mode` directly also works.

## Real group mode (optional, uses your own account)

```bash
tgmux group login     # api_id / api_hash (https://my.telegram.org), phone number, login code, two-step verification password
tgmux group status
tgmux group logout    # revokes the session on the Telegram side and deletes the local copy
```

After logging in, set `"group": { "backend": "mtproto" }` (or `"auto"`: use real groups if logged in), or use `/g --real` each time. `/g` then uses your account to create a supergroup (`channels.createChannel`, megagroup), adds the bot and makes it an admin (it sees all messages, unaffected by privacy mode; it can rename the group, manage topics and invite people, but cannot add admins), and exports an invite link back to you. tgmux records which groups were created this way, and each such group is one session. This mode needs an MTProto library, installed by you and loaded only when used: [teleproto](https://www.npmjs.com/package/teleproto) (preferred: the maintained fork of gramjs) or [gramjs](https://www.npmjs.com/package/telegram) (npm package `telegram`, archived upstream). tgmux tries `teleproto` first, then `telegram`; teleproto keeps the gramjs calls tgmux uses and reads gramjs session strings, so switching needs no new login. With the installer, `install.sh --with-mtproto` (or `tgmux update` after it) installs gramjs; for teleproto run `cd ~/.tgmux/app && npm install --no-save teleproto`, and again after each `tgmux update` (it reinstalls packages from the lockfile). Only SOCKS or MTProxy proxies are supported, not HTTP proxies: when needed, set `group.mtproto.proxy` (`{ "ip", "port", "socksType": 5 }`) or `group.mtproto.useWSS: true` (with teleproto this becomes its WebSocket transport).

**Risks; please read before enabling**:

- The logged-in session is equivalent to the **full permissions of your account** (it can read all your chats and send messages as you). tgmux only uses it to create groups and add bots, and the session is stored only in encrypted form in the secret store (`tg-user-session`), never logged or displayed; but programs under the same system account (including the AI CLI itself) could in theory decrypt it, so do not log in on a shared or untrusted host.
- Telegram rate-limits group creation and invitations by user accounts (flood wait); abuse or reports can restrict or even ban the account, and there is also a cap on the number of groups an account can join. When tgmux hits a rate limit it reports how long to wait and does not retry automatically.
- This automates a personal account (a userbot); please check for yourself that it complies with Telegram's Terms of Service before using it. It is off by default and is only used after you run `tgmux group login` and set the backend.
- When not in use, run `tgmux group logout`, or end the session named tgmux under Telegram settings → Devices.

## Group context sharing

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
