# Dashboard API

The web dashboard (`src/dashboard/`, `web/dashboard/`) is a plain `node:http` server plus a
no-framework ES-module front end. Features add JSON APIs through a **route registry**, so they never
edit `server.ts`. This page covers the conventions, the core APIs and the shapes that other
features implement (the UI pages for them already exist).

## Auth and roles

| Role | How | Can |
| --- | --- | --- |
| `owner` | token link (`tgmux dashboard`), or one-time code and device key | everything, incl. host terminals and adding bots |
| `admin` | Telegram Mini App login, user in `admins` (global or the bot's) | management; not what runs commands on the host or hands out access |
| `viewer` | Mini App login, allowed user, only when `dashboard.miniApp.viewers: true` | read-only pages, entries of the bots they may use |

- Owner cookie `v1.<iat>.<nonce>.<hmac>` (30 d; without the nonce, from older versions, it still logs in but cannot unlock the host terminal). Login with code and device key: `v3.<iat>.<nonce>.<device>.<hmac>` (30 d), good while that device is enrolled. Mini App cookie `v2.<iat>.<role>.<uid>.<bot>.<init>.<hmac>` (24 h; `init` names the initData),
  all HMAC'd with the dashboard token, so `tgmux dashboard rotate` logs everyone out.
- Mini App users are re-checked against the **live** config on every request: removing someone from
  `admins` demotes them at once, removing them from `allowedUsers` logs them out.
- An admin of single bots (not in the global `admins`) keeps the role `admin`, but every change must name bots they manage, and lists hold only the entries of those bots.
  `src/dashboard/scope.ts` lists the routes; **a route that is not listed there answers 403 to them, read or write**. `GET /api/me` has `bots`, the ones they manage.
  - Refused reads: `config`, `logs`, `hooks`, `connectors`, `skills`, `customization`, `plugins`, `model-proxy`, `hub`, `system`, `trigger/:id`, `turns/:id`, `workflows/library/:name`. `usage` too, if the ledger cannot tell bots apart.
  - Cut down: `/api/agents` is `{ id, description }`; `/api/settings` has the `bots.*` fields and values of their bots, `values.global` is `{}`; `/api/overview` has no `budgets`; whiteboards and projects only of chats their bots know.
  - `/api/monitor` stays as it is: load of the host and totals of all sessions, no entries.
  - `sessions/start`, `dispatch` and schedules (`chatId` and every entry of `chats`) take only chats that bot has seen (`/api/chats`); a chat that only a schedule names does not count.
- Viewers get no `cwd`, `attach` or `lastPrompt` of sessions, no prompt, precondition, result or error of schedules and their runs, no background, reason or answer text of decisions.
- Owner only, whatever the admin: schedule preconditions, webhooks and tokens (create, rotate, toggle), hooks, plugins, installing and updating skills, `options.env` / `options.workingDir` of a trigger, settings marked `owner` (`steward.*` among them).
- A terminal link made by or for a Telegram user stops working when that person is off the bot's lists. One made for a guest, who is on no list, is marked `guest` (audit: `dashboard.term_link_guest`) and works until it expires.
- The login limiters count by client address; behind a proxy or tunnel on this host, by the last `X-Forwarded-For` entry. The right token is never refused by them.
- Command lines (`/api/agents`, `/api/config`, `repro`) and hook targets come with secrets masked, for every role; the owner's edit form `GET /api/agents/:id` has the command as it is.
- Telegram Web runs the Mini App in a cross-site iframe where `SameSite=Strict` cookies are not
  sent. There the login response also returns `session`, which the page sends as `X-Tgmux-Session`.
- Every POST needs same-origin (`Origin`/`Referer`) and the `X-Tgmux-Csrf` header from `GET /api/me`.
- Host header check (DNS rebinding), strict CSP and `frame-ancestors 'none'` stay as they were;
  `/app` (Mini App entry) may be framed by `https://web.telegram.org` only, `/term/*` and `/host/*`
  by the dashboard itself.

### Mini App login

`POST /api/auth/telegram` `{ initData, embedded? }` → `{ ok, role, userId, bot, csrf, session? }`

`initData` is validated as in the Telegram docs: `secret = HMAC_SHA256("WebAppData", bot_token)`,
`hash = hex(HMAC_SHA256(secret, data_check_string))`, where `data_check_string` is every field except
`hash`, sorted, `key=value` lines. `auth_date` must be within `dashboard.miniApp.maxAgeSeconds`
(default 3600). Each bot's token is tried; tokens never leave the daemon. Off unless
`dashboard.publicUrl` is https. Failures are rate limited and audited.

Config:

```json
"dashboard": {
  "publicUrl": "https://dash.example.com",
  "miniApp": { "enabled": true, "viewers": false, "maxAgeSeconds": 3600, "menuButton": true }
}
```

`/dash` in a private chat answers with a `web_app` button; with `menuButton` the bot's menu button
in each admin's private chat opens the dashboard.

Whoever holds a bot's token can make such a hash for any user. So a login through a bot other than the primary one,
by somebody who manages more than that bot (global admin, or admin of another bot), also needs a valid `signature`:
Ed25519 with Telegram's public key over `<bot_id>:WebAppData\n` + the same lines without `hash` and `signature`.
Without it: 403, open the dashboard from the primary bot.

The page gets the same `initData` again on every reload, so it may log in more than once, from the same address (IPv6: /64) and
`User-Agent`, or with a session made from it. Anything else, and any use after a logout, is 401. Which clients used it is kept in
memory: after a daemon restart the next client counts as the first.

### Login with code and device key

Off unless set up on the host (`tgmux dashboard otp`, `src/dashboard/device-login.ts`); no route can turn it on. POST with JSON, without a
session; `Origin` must be exactly the origin of `dashboard.publicUrl` (or `http://localhost:<port>`). Binary values are base64url.

| Path | Body | Result |
| --- | --- | --- |
| `/api/auth/device/start` | `{}` | `{ id, challenge, rpId, timeout }`; 404 when it is off |
| `/api/auth/device/login` | `{ id, code, credential: { id, authenticatorData, clientDataJSON, signature } }` | `{ ok }` and the cookie; 401 without saying which factor was wrong; 429 while locked |
| `/api/auth/device/enroll/start` | `{ code }`, the one-time code from the terminal | `{ id, challenge, rp, user, algs, exclude, timeout }` |
| `/api/auth/device/enroll/finish` | `{ id, credential: { clientDataJSON, attestationObject } }` | `{ check }`; the device counts after a `y` in the terminal |

A challenge is valid for 3 minutes and for one answer.

### Logout

`POST /api/logout` ends the session on the server (`~/.tgmux/dashboard-login/ended.json`, until it would have expired): copies of the cookie,
open web terminals and terminal links made in it stop working. For a Mini App: every session from the same `initData`.

## Route registry

```ts
import { registerRoutes, ApiError } from './dashboard/routes.js';

registerRoutes('/api/grants', [
  { method: 'GET', path: '', role: 'viewer', handler: (c) => ({ grants: list(c.url.searchParams.get('bot')) }) },
  { method: 'POST', path: '/:id/revoke', body: true, handler: (c) => {
      if (!c.body.reason) throw new ApiError(400, '請填寫原因', { field: 'reason' });
      return { ok: true };
  } },
]);
```

- Prefix: `/api/<name>`, registered once; register at daemon start, before the dashboard starts.
- `path`: `''` or `/...`; `:name` matches one segment `[A-Za-z0-9_.:@-]+` (`c.params.name`, decoded).
- `role`: lowest role allowed. **Default `admin` for GET too**: mark read routes `viewer` on purpose.
- `body: true` (POST only): JSON body, `Content-Type: application/json`, up to `maxBody` (64 KiB).
- Handler context: `{ req, url, params, body, who: { role, userId?, bot? }, remote }`, and what the caller sees:
  `sees(c, bot?)` (no name: the primary bot) and `seesAll(c)` (owner, global admin) from `routes.ts`. **Filter every list with `sees`.**
- Return any JSON value (sent with 200). Throw `ApiError(status, zhTwMessage, extraFields?)` for
  errors; the response is `{ error, ...extra }`. Other exceptions become 500 with a generic message.
- `GET /api/me` lists the registered prefixes in `apis`; pages for missing APIs show "not available".
- Dev: `TGMUX_DASHBOARD_FIXTURES=1` registers in-memory fixtures (`src/dashboard/fixtures.ts`) for
  every prefix in "APIs other features provide" that nobody registered. They show the shapes below.

### Other extension points

- `registerConfigFields(fields)` (`src/config-writer.ts`): adds fields to the settings form and
  `POST /api/settings/patch`. `{ path, type, group, label, help?, apply: 'live'|'new-sessions'|'restart', min?, max?, maxLen?, optional?, values?, check?, owner? }`.
  `bots.*.x` paths are per-bot. `live` fields are applied to the running config in place and
  `configEvents` emits `change` `{ paths, bots, by }`.
- `registerChatSetting(provider)` (`src/dashboard/core-api.ts`): a row in 群組 → 設定.
  `{ key, label, type: 'bool'|'enum'|'string'|'int', values?, help?, chats?: 'group'|'private'|'any', global?, get(bot, chatId), set(bot, chatId, value, by) }`.
  `global: true`: counts for every bot in the chat (`contextSharing`), so only the owner and global admins change it (403 otherwise).
  `set(…, undefined)` = back to default; throw an `Error` with a zh-TW message to refuse.
- `dash2.recordToolEvent(e)` (from `makeDashboardWiring`): tool spans for 數據洞察.
  `{ at, sessionId, bot?, chatId?, agent?, cwd?, tool, ok, durationMs?, target?, error? }`. Hook it
  to the event bus `tool.finished` event.

## Core APIs

| Method | Path | Role | Body / query | Result |
| --- | --- | --- | --- | --- |
| GET | `/api/me` | any | | `{ authed, csrf, role, userId?, bot?, apis[] }` / `{ authed:false, miniApp, deviceLogin }` |
| GET | `/api/overview` | viewer | | counts, bots, attention list, running turns |
| GET | `/api/sessions/board` | viewer | | `{ sessions[] (+locked, attention, column, link), closed[≤30], bots[], agents[] }` |
| POST | `/api/sessions/batch-close` | admin | `{ ids[] }` | `{ results[{ id, ok, error? }] }` |
| POST | `/api/sessions/cleanup` | admin | `{ hours: 1|24|72|168|336|720|0, dryRun? }` | `{ hours, matched, closed, failed, results[] }` |
| POST | `/api/sessions/:id/lock` | admin | `{ locked }` | `{ locked }` |
| POST | `/api/sessions/:id/restart` | admin | | `{ message }` |
| POST | `/api/sessions/:id/rename` | admin | `{ title }` (1–64 characters) | `{ title }` |
| POST | `/api/sessions/start` | admin | `{ bot, chatId, threadId?, text }`; only chats tgmux knows | `{ sessionId }`; 409 when the chat already has an open session |
| GET | `/api/sessions/:id/repro` | admin | | `{ command }` |
| POST | `/api/sessions/:id/send` | admin | `{ text ≤8000 }` | backend result |
| POST | `/api/sessions/:id/term-grant` | admin | `{ scope: 'read'|'write' }` | `{ path, exp, scope }` |
| GET | `/api/sessions/:id/messages` | admin | `?limit` | `{ messages[] }` |
| GET | `/api/settings` | admin | | `{ rev, fields[], values: { global, bots }, agents[] }` |
| POST | `/api/settings/patch` | admin | `{ ops: [{ path, value } \| { path, unset: true }], rev? }` | `{ rev, changed, live, newSessions, restart }`; fields marked `owner` in the schema: 403 without the token login |
| GET | `/api/bots` | viewer | | `{ bots[{ name, username?, online, primary, ... }], canAdd }` |
| POST | `/api/bots` | owner | `{ name, token, agent? }` | `{ name, ..., restartRequired: true }` (token goes to the secrets store) |
| GET/POST | `/api/bots/:name/profile` | admin | `{ name?, description?, shortDescription? }` | `{ name, description, shortDescription }` / `{ updated[] }` |
| POST | `/api/bots/:name/photo` | admin | `{ jpegBase64 }` | `{ ok }` |
| GET | `/api/chats` | admin | | `{ chats[], settings[] (provider metadata) }` |
| GET | `/api/chats/:bot/:chatId` | admin | | `{ bot, chatId, title?, type?, admins, botStatus, settings, link }` |
| POST | `/api/chats/:bot/:chatId/settings` | admin | `{ <key>: value \| null, ... }` | `{ changed[] }` |
| GET | `/api/chats/:bot/:chatId/messages` | admin | | `{ messages[{ ..., recallable }] }` (bot's own, from history) |
| POST | `/api/chats/:bot/:chatId/recall` | admin | `{ messageIds[≤50] }` | `{ results[] }` |
| POST | `/api/chats/:bot/:chatId/leave` | admin | | `{ ok }` |
| GET | `/api/monitor` | viewer | | host / daemon / sessions snapshot, thresholds, overload[] |
| GET | `/api/insights` | admin | `?since=7d&agent=` | overview, tools, sessions, hotspots |
| GET | `/api/system` | admin | | `{ version, commit, commitAt, git, auto, update, busy, pid, uptimeS }` |
| POST | `/api/system/check` | admin | | `{ commits[] }` (titles not installed yet; runs `git fetch`) |
| POST | `/api/system/update`, `/cancel`, `/restart` | admin | | as `tgmux update --when-idle`, `--cancel`, `tgmux restart` |
| POST | `/api/system/auto` | admin | `{ on }` | `{ auto }` |
| GET | `/api/whiteboards` | admin | | `{ enabled, boards[] }` |
| POST | `/api/whiteboards/enabled` | admin | `{ on }` | `{ enabled }` |
| GET | `/api/monitor/history` | viewer | `?since=6h` | `{ points: [{ at, mem, load, busy, active }] }`, one a minute, 24 h kept |
| GET | `/api/agents/:id` | owner | | the agent without environment values (`envNames` only) |
| POST | `/api/agents` | owner | `{ id, from, ...fields }` | `{ id }`; a copy of `from` with the changes |
| POST | `/api/agents/:id` | owner | `{ command[]?, description?, model?, models[]?, efforts[]?, env?: { NAME: value \| null }, sandbox?, modelProxy? }` | `{ id, restart }` |
| POST | `/api/agents/:id/delete` | owner | | back to the shipped definition, or removed; 409 while in use |
| GET | `/api/dispatch` | admin | | `{ bots[], records[] }` |
| POST | `/api/dispatch/recommend` | admin | `{ text }` | `{ ranked: [{ bot, score, matched[], busy }] }` |
| POST | `/api/dispatch` | admin | `{ bot, chatId, threadId?, text }` | `{ sessionId }`; into the open session, else a new one |
| POST | `/api/grants/requests/:tok` | admin | `{ approve }` | `{ message }`; pending ones are in `GET /api/grants` → `requests[]`. `chatId: "global"` in `/api/grants` = every chat of the bot |
| GET | `/api/host-terminals` | owner | | `{ state: off \| locked \| pending \| open, code?, left?, last?, terminals[] }`; `left` in ms, shells only when open |
| POST | `/api/host-terminals/unlock` | owner | | same; sends the confirmation card (429 after 6 in 10 minutes, 502 when no card could be sent) |
| POST | `/api/host-terminals/lock` | owner | | `{ locked }`; this browser session |
| POST | `/api/host-terminals` | owner | `{ cols? }` | new shell `{ name, path }`; 423 while locked |
| POST | `/api/host-terminals/:name/kill` | owner | | `{ ok }`; 423 while locked |

Config writes are atomic (temp file + fsync + rename, mode 0600), validated per field and as a whole
(default agent exists, bot names valid and unique, at least one admin when there is an allow-list,
https for the Mini App), audited as `config.patch` (paths only, never values), and refused with 409
when `rev` is stale.

## APIs other features provide

The UI pages exist; until a prefix is registered they show "not available". Times are ms epoch.
POST bodies are JSON. Errors: `ApiError` with a zh-TW message.

### Grants (群組 → 成員授權) `/api/grants`

- `GET ?bot=&chatId=` (admin) → `{ grants: [{ bot, chatId, userId, name?, quota?: { messages, used }, expiresAt?, grantedBy?, at }], blocked: [{ bot, chatId?, userId, at }] }`
- `POST ''` `{ bot, chatId, userIds: number[≤50] | all: true, quota?: { messages }, expiresAt? }` → `{ results: [{ userId, ok, error? }] }`
- `POST /revoke` `{ bot, chatId, userId }` → `{ ok }`
- `POST /block` `{ bot, chatId?, userId, blocked: boolean }` → `{ ok }`

### Roles (角色) `/api/roles`

- `GET ''` → `{ roles: [{ id, scope: { bot, chatId? }, mode: 'append'|'replace', text, version, updatedAt, updatedBy? }] }`
- `POST ''` `{ bot, chatId?, mode, text }` → role
- `POST /:id` `{ mode, text }` → role (new version)
- `GET /:id/versions` → `{ versions: [{ version, text, mode, at, by? }] }`
- `POST /:id/rollback` `{ version }` → `{ ok }`
- `POST /:id/delete` → `{ ok }`

### Feedback (回饋) `/api/feedback`

- `GET ?since=7d` (admin) → `{ coverage: { turns, rated, up, down }, recent: [{ at, bot, chatId, sessionId, rating: 'up'|'down', comment?, by? }], failures: [{ at, sessionId, error }] }`

### Hooks `/api/hooks`

Adding and changing hooks needs the `owner` role: a hook runs a command on the host.

- `GET ''` → `{ hooks: [{ id, event, kind: 'command'|'http', target, enabled, lastRun?: { at, ok, ms, error? } }], events: string[] }`
- `POST ''` `{ event, kind, target, enabled }` → hook
- `POST /:id/update` `{ enabled?, target?, event? }` → `{ ok }`
- `POST /:id/delete` → `{ ok }`
- `POST /:id/test` → `{ ok, ms?, error? }`

### Connectors (接入點: inbound webhooks / triggers) `/api/connectors`

- `GET ''` → `{ connectors: [{ id, name, kind: 'webhook'|'trigger', path, target: { bot, chatId, threadId? }, enabled, createdAt, secretHint }] }`
- `GET /:id/logs` → `{ logs: [{ at, status, ms, remote?, summary }] }`
- `POST ''` `{ name, kind, target, prompt? }` → `{ connector, secret }` (secret shown once)
- `POST /:id/rotate` → `{ secret }`
- `POST /:id/toggle` `{ enabled }` → `{ ok }`
- `POST /:id/delete` → `{ ok }`

### Skills `/api/skills`

- `GET ''` → `{ skills: [{ name, description?, source: { kind: 'git'|'dir', url?, ref?, path? }, installedAt, enabled, agents: string[] }] }`
- `POST /install` `{ source }` → skill
- `POST /:name/toggle` `{ enabled }`, `POST /:name/update`, `POST /:name/remove` → `{ ok }`

### Customization (自訂: prompt / skill overrides) `/api/customization`

- `GET ''` → `{ items: [{ key, label, kind: 'prompt'|'skill', default, value?, overridden }], snapshots: [{ id, at, by?, note? }] }`
- `POST /:key` `{ value: string | null }` (null = back to default) → `{ ok }`
- `POST /reset-all`, `POST /rollback` `{ snapshot }`, `POST /import` `{ bundle }` → `{ ok }`
- `GET /export` → bundle (JSON)

### Workflows (Workflow) `/api/workflows`

Registered by `src/workflow/api.ts` (`registerWorkflowRoutes`). Viewers get structure and progress;
prompts, outputs, results, parameters, inputs and errors read `（僅管理者可見）`.

- `GET ''` (viewer) → `{ dir?, workflows: [{ name, description?, version, nodes, params[], paramSpecs[{ name, default?, required?, description? }], gates, loops, mtime, error? }], runs: [{ id, workflow, status, startedAt, finishedAt?, target, via, version, nodes, done, attention?: 'gate'|'blocked', reason?, draft? }], drafts[] (admin), bots[] }`
- `GET /runs/:id` (viewer) → `{ run }`: `{ id, workflow, def, target, params, input, status, startedAt, finishedAt?, startedBy, nodes: NodeRun[], events: [{ at, kind, node?, text? }], revisits, reason? }`; NodeRun `{ id, kind, loop?, status, attempt, iteration?, maxIterations?, output?, result?, choice?, error?, bot?, threadId?, gate?, block?, attempts: [{ n, iteration?, startedAt, finishedAt?, status, error?, prompt?, output?, sessionId?, bot? }] }`
- `GET /runs/:id/nodes/:node` → `{ node, def, events }` (node log)
- `POST /runs/:id/{cancel|retry|skip|accept|grant|approve|reject|edit|save}` `{ node?, option?, text?, name?, overwrite? }` → `{ message, run }`
- `POST /start` `{ name, chatId, threadId?, bot?, params?, input? }` → `{ run }`
- `POST /validate` `{ def, name? }` → `{ ok, def, summary }`
- `GET /library/:name` → `{ name, raw, def?, summary?, error? }`; `POST /library/:name` `{ def, overwrite? }`; `POST /library/:name/clone` `{ to }`; `POST /library/:name/delete`
- `POST /drafts/:id/{start|save|cancel}` `{ name?, overwrite? }`

### Plugins (插件) `/api/plugins`

Registered by `src/plugins/wiring.ts`. Admin; every change needs owner.

- `GET ''` → `{ plugins: [{ id, packageName, version, source, linked?, installedAt, enabled, bots[], displayName?, description?, broken, capabilities[], skills[{ name, description? }], mcp?: { transport }, commands[{ name, description }], dependencies[], service?: { state, pid?, restarts, lastExit?, mode, port? } }], bots[] }`
- `POST /install` `{ source, link? }` → plugin
- `POST /:id/enable` `{ enabled, bot? }` → plugin
- `POST /:id/service` `{ action: 'start'|'stop'|'restart' }` → status
- `GET /:id/logs` → `{ out: string[], err: string[] }`
- `POST /:id/remove` → `{ ok }`

### Model proxy (模型代理) `/api/model-proxy`

- `GET ''` (admin) → `{ port, running, requests, errors, fallbacks, upstreams[{ name, protocol, baseUrl, key: boolean }], routes[], recent[{ at, session, protocol, path, model?, upstream?, tried[], status, ms, tokens?, error? }] }`

### Create group (建立群組) `/api/group-create`

Registered by `src/group/dashboard.ts`. Admin. Runs the same code as `/g` sent in the private chat of
the Telegram user behind the request (Mini App user; token login: the bot's first admin), so
receipts, request_chat keyboards and private topics land there.

- `GET ''` → `{ bots: [{ name, username?, online }], backend: 'topic'|'request_chat'|'mtproto' (the bot's /g default; request_chat unless configured), loggedIn, workspaceChatId?, backends[], colors[], profiles[] }`
- `POST ''` `{ bot?, name?, task?, start?, agents?: string[], dir?, branch?, backend?, tag?, avatar?, card?, roleProfile? }` → `{ receipt (Telegram HTML), pending (request_chat: waiting for the user to pick the group), userId }`; errors `400 { error }`

### Hub `/api/hub`

Registered by `src/hub/dashboard.ts` when `hub.url` is set. The daemon asks its hub for
`GET /v1/status` (cached 10 s) and adds what it knows locally. An admin hub token
(`tgmux hub token create --admin`) sees every node; other tokens see only their own.

- `GET ''` (admin) → `{ url, reachable, error?, pending, primary: { enabled, role: 'primary'|'standby'|'off', holder? }, local: { clientCert, ca }, remote: null | { now, hub: { tls, mtls, sharedState, rate }, certs: null | { server, ca, issued?[{ serial, name, kind, notAfter, issuedAt, revokedAt?, revoked }] }, nodes[{ tokenId, name, revoked, admin, scope, lastSeen, ip?, cert: { cn, serial, notAfter, revoked } | null, machines[{ machine, bots, seenAt }], rate: { perMinute, burst, available, usedPct } | null }], leases[{ name, holder, epoch, acquiredAt, expiresAt, active }] }, at }`
  (certificates: `{ cn, serial, notAfter }`, `notAfter` in ms)

### Decisions (決策看板) `/api/decisions`

Registered by `src/decide/service.ts`.

- `GET ?state=pending|answered|cancelled` (viewer) → `{ decisions: [{ id, sessionId, bot, target, sessionTitle?, agent?, question, options[{ key, label }], recommend?, reason?, context?, state, createdAt, updatedAt, answer?: { choice?, text?, by?, byName?, via, at }, delivery?: { ok, at, error? }, activeSession }], steward: { bot, chatId: number|null } | null }`
- `POST /:id/answer` `{ choice?, text? }` (owner, or a dashboard user whose id is a decision owner) → decision
- `POST /:id/cancel`, `POST /:id/redeliver` (the same people) → decision
