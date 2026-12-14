# Chat features: APIs, config and storage

Package B (`src/access/`, `src/roles/`, `src/chatcmd/`, `src/feedback/`, `src/whiteboard/`,
`src/project/`). Everything is registered through the dashboard extension points
(`registerRoutes`, `registerConfigFields`, `registerChatSetting`) from `src/chatcmd/wiring.ts`;
`server.ts` is untouched. All routes need the `admin` role (the registry default).

## HTTP APIs

### Grants — `/api/grants` (shape of docs/dashboard-api.md)

| | |
| --- | --- |
| `GET ?bot=&chatId=` | `{ grants: [{ bot, chatId, userId, name?, quota?: { messages, used }, expiresAt?, grantedBy?, at }], chatAll: [{ bot, chatId, at, by? }], blocked: [{ bot, chatId?, userId, at }] }` |
| `POST ''` | `{ bot, chatId, userIds: number[≤50] \| all: true, quota?: { messages }, expiresAt? }` → `{ results: [{ userId, ok, error? }] }` (`all` = whole-chat grant, `userId: 'all'`) |
| `POST /revoke` | `{ bot, chatId, userId \| all: true }` → `{ ok }` |
| `POST /block` | `{ bot, chatId?, userId, blocked }` → `{ ok }`; no `chatId` = every chat of the bot. Admins / allowedUsers cannot be blocked (400). |

`chatId` of a grant is `"global"` for global grants (any chat). Extra over the spec: `chatAll`.

### Roles — `/api/roles`

Role id = `<bot>:<chatId>` or `<bot>:default` (the bot's default role). Ids contain `:`; send them
unencoded (the router accepts `[A-Za-z0-9_.:@-]`).

| | |
| --- | --- |
| `GET ''` | `{ roles: [{ id, scope: { bot, chatId? }, mode, inject?, text, version, updatedAt, updatedBy? }] }` |
| `POST ''` | `{ bot, chatId?, mode?, text }` → role (new version) |
| `POST /:id` | `{ mode?, text, inject?: 'every'\|'first' }` → role (new version) |
| `GET /:id/versions` | `{ versions: [{ version, text, mode, at, by?, deleted? }] }` (newest first, last 50 kept) |
| `POST /:id/rollback` | `{ version }` → `{ ok }` (creates a new version with that text) |
| `POST /:id/delete` | `{ ok }` (recorded as a `deleted` version, so it can be rolled back) |

`mode`: `replace` (default; the chat role replaces the bot default) or `append`. Text ≤ 32 KiB.

### Feedback — `/api/feedback`

`GET ?since=7d|24h|<ms epoch>` → `{ coverage: { turns, rated, up, down, positive, progress }, recent: [{ at, bot, chatId, sessionId, rating: 'up'|'down', semantic: 'positive'|'progress'|'negative', comment?, by? }], failures: [{ at, sessionId, error }] }`.
`turns` = final answers that carried the buttons; `up` = positive + progress; `comment` = the chosen negative reason.

### Whiteboards — `/api/whiteboards`

| | |
| --- | --- |
| `GET ''` | `{ enabled, boards: [{ id, title?, chatId?, bot?, dir?, createdAt, updatedAt, size }] }` |
| `GET /:id` | board meta + `{ content, updatedAt }` |
| `POST /:id/delete` | `{ ok }` |

### Projects — `/api/projects`

`GET ''` → `{ projects: [{ chatId, title, goal, phase, focus, progress?, remaining[], blockers[], milestones[{ text, at }], nextMilestone?, status: 'active'|'closed', tasks: [{ id, title, desc?, bot, threadId?, status, note?, updatedAt }], controller: { bot, threadId? }, card?: { messageId, bot }, createdAt, updatedAt }] }`

## Per-chat settings (群組 page, `registerChatSetting`)

`mentionMode` (enum, groups), `oncall` (string dir; empty = unbind), `model` (string, = /modelpin),
`serial` (bool), `idleCloseMinutes` (int 10–43200), `cardPin` (bool), `projectMode` (bool),
`whole_chat_grant` (bool, = bare /grant).

## Config fields (`registerConfigFields`, all per bot `bots.*.x`, global `x` is the fallback)

Access: `blockedUsers`, `p2pOpen`, `restrictGrantCommands`, `canTalkDaemonCommands`,
`grantDefaultMinutes`, `grantDefaultQuota`, `autoGrantRequestCards`, `grantRequestToOwnerDm`,
`assistantMode`, `assistantTemplateDir`.
Groups: `regularGroupMentionMode`, `soloGroupMentionBypass`, `defaultOncall` (`{ enabled, workingDir }`),
`autoStartOnGroupJoin`, `autoStartOnNewTopic`, `welcomeDm`.
Messages: `pinStreamingCard`, `cardCommandButtons` (≤ 4 `{ label, command }`), `longTaskReminderMinutes`,
`footerSignature`, `hideLocalAddresses`, `feedback` (`{ enabled, reasons? }`).
Sessions: `defaultModel`, `defaultEffort`, `disabledPassthroughCommands`, `customPassthroughCommands`,
`idleAutoCompact` (`{ enabled, minutes }`). Agents: `agents.<id>.models`, `agents.<id>.efforts` (picker lists).

## Events (src/events.ts)

`session.requires_attention` with `reason`: `grant_request` (kind `access`; no sessionId),
`long_task`, `task_blocked` / `task_failed` (kind `project`).

## IPC ops (inside a session, `src/chatcmd/wiring.ts`)

`whiteboard` (read ops at `read` level, writes at `chat`), `project` (`status` read, rest chat),
`dispatch`, `report`. CLI: `tgmux whiteboard|project|dispatch|report` (`--help`).

## Storage (`$TGMUX_HOME`, all 0600, atomic writes)

`grants.json`, `roles/<bot>/{default,<chatId>}.md` + `.meta.json` + `.versions/*.jsonl`,
`roles/<bot>/cap.txt`, `roles/profiles/<name>.json`, `feedback/feedback.jsonl`,
`whiteboards/{settings,index}.json` + `wb_*/board.md|meta.json`, `projects/<chatId>.json`,
`assistants/<bot>/<owner>/`. Chat settings live in `state.json` (`chats`, `prefs`).
