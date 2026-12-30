# Integrations: events, hooks, trigger API, webhooks, headless sessions, voice

Everything here is optional and off the hot path: with no hooks, tokens or connectors configured,
tgmux behaves as before. Shapes and names follow botmux (hooks.md, api-task-trigger.md, webhook.md,
headless-session.md, turn-results.md, voice.mdx, adopt.mdx) where Telegram allows.

Code: `src/events.ts` (event bus), `src/hooks/` (hooks, recovery, schedule events),
`src/api/` (trigger API, webhooks, turn results, headless sessions, dashboard routes, CLI),
`src/voice/`, `src/skills/`, `src/runners/adopt.ts`, `src/runners/profiles-extra.ts`.

## Event bus

`events.subscribe(name | '*', fn)` in-process; hooks, webhooks, turn results and the dashboard all
build on it. Each payload has `event`, `emittedAt` and, where it applies, `bot`, `chatId`,
`threadId`, `sessionId`, `agent`, `cwd`, `title`. Virtual (no-chat) sessions have `chatId: -1`.

| Event | When | Extra fields |
| --- | --- | --- |
| `topic.new` (alias `message.new`) | first message of a new conversation | `messageId`, `sender`, `content`, `attachments` |
| `thread.reply` | message continuing a session | same |
| `prompt.submit` | right before a prompt goes to the CLI. **Gate** | `turnId`, `content`, `attachments` (names only), `source: user\|auto` |
| `outbound.send` | the bot posted a new message (not streaming edits) | `messageId`, `content`, `kind` |
| `agent.send` | the agent ran `tgmux send` | `text`, `files`, `responseKind` |
| `schedule.fired` | a schedule ran / was skipped / failed | `id`, `name`, `schedule`, `status`, `error` |
| `session.start` | CLI started | `reason: new\|resume\|adopt` |
| `session.exit` | CLI exited / session closed | `reason`, `code` |
| `session.idle` | idle ↔ busy (deduplicated within 10 s for hooks) | `transition`, `prevState`, `newState` |
| `session.requires_attention` | permission prompt, agent question, failed turn | `reason`, `message` |
| `turn.finished` | a turn ended | `turnId`, `status`, `terminalStatus`, `error`, `output` |
| `tool.finished` | a CLI tool call finished (dashboard insights) | `tool`, `target`, `ok`, `durationMs` |
| `chat.bot_added` | bot added to a group (`my_chat_member`). **Gate**: deny → the bot leaves | `operator`, `chatTitle`, `chatType` |

Gates (`prompt.submit`, `chat.bot_added`) apply to messages from Telegram users. Automated
messages (schedules, workflows, hand-offs, the trigger API, webhooks) are configured by an admin
beforehand and are not gated (same as botmux).

## Hooks

Config, first found wins: env `TGMUX_HOOKS_JSON`, env `TGMUX_HOOKS_FILE`, `$TGMUX_HOME/hooks.json`,
`hooks` in config.json. The file is re-read when it changes; a broken file disables all hooks.

```json
[
  { "event": "turn.finished", "command": "/usr/local/bin/notify.sh --quiet" },
  { "event": "turn.finished", "url": "https://hooks.example.com/tgmux" },
  { "event": "prompt.submit", "mode": "sync", "command": "/usr/local/bin/gate.sh", "timeoutMs": 3000, "onError": "deny",
    "filter": { "bot": "main", "chatId": -1001234567890 } }
]
```

- Commands run **without a shell** (argv split with quotes), JSON payload on stdin, environment
  scrubbed to `PATH HOME TMPDIR SHELL USER LOGNAME LANG LC_* TZ TERM` plus `TGMUX_HOOK_EVENT`
  (and `BOTMUX_HOOK_EVENT`). Timeout (default 5 s; gates ≤ 60 s) kills the whole process group.
- HTTP hooks (`url`) POST the same JSON with `x-tgmux-hook-event`; 2xx = success; no redirects.
- Text fields over 600 characters are cut, with `<field>Length` / `<field>Truncated`
  (`redact.fullContentEvents` keeps them whole). Gates always get the full payload.
- Gate decision: stdout `{"decision":"allow"|"deny","reason":"…"}` (or `{"allow":false}`); otherwise
  exit 0 = allow, non-zero = deny (stderr = reason). A crash / timeout follows `onError` (default allow).
- At most 32 notification hooks run at once. `enabled: false` keeps a hook without running it.
- `tgmux hooks list`, `tgmux hooks test <event>`; dashboard: 整合 → Hooks.

## Trigger API

Served by the dashboard HTTP server, but authenticated separately with **bearer API tokens**:

```bash
tgmux api token add ci --bots main --chats -1001234567890     # shown once
tgmux api token add reader --read-only
tgmux api token list | revoke <id>
```

Tokens are `tga_<id>_<secret>`; only sha256(secret) is stored (`$TGMUX_HOME/api/tokens.json`, 0600).
Scope: bots, chats (virtual sessions are always allowed), `trigger` (may start turns), `admin`
(options.env / workingDir and every session). The dashboard lists them as connectors of kind `trigger`.

| Method | Path | Notes |
| --- | --- | --- |
| POST | `/api/trigger` | start a turn (body below) |
| GET | `/api/trigger/:triggerId` | state / result |
| GET | `/api/sessions/:id/trigger-result[?triggerId=]` | latest (or given) trigger result |
| POST | `/api/sessions/:id/turns/:triggerId/interrupt` | stop that turn |
| POST | `/api/sessions/:id/close` | close a session |
| GET | `/api/sessions/:id` | session info |
| GET | `/api/sessions/:id/turns` | turn results (needs `turnResults.enabled`) |
| GET | `/api/sessions/:id/turns/:turnId/result`, `/api/turns/:turnId` | one turn result |
| GET | `/api/headless/sessions` | virtual sessions visible to the caller |

Request (botmux shape):

```json
{
  "source": { "type": "api", "name": "ci" },
  "target": { "kind": "turn", "chatId": -1001234567890, "threadId": 42, "sessionId": "…", "botId": "main", "newTopic": false },
  "instruction": "Summarise the failing build and suggest a fix.",
  "envelope": { "trusted": false, "payload": { "build": 812, "log": "…" } },
  "presentation": { "title": "CI #812", "topicMessage": null },
  "options": { "waitForFinalOutput": true, "timeoutMs": 120000, "idempotencyKey": "build-812",
               "agent": "codex", "model": "…", "reasoningEffort": "high", "workingDir": "/srv/repo", "env": { "CI": "1" }, "dryRun": false }
}
```

- Modes: fire-and-forget (default), sync (`waitForFinalOutput`, holds the request up to `timeoutMs`
  1 000–300 000; 504 `wait_timeout` leaves the turn running), async (`asyncReturnSessionId`, only for
  a brand-new virtual session; poll the result).
- No `chatId` / `sessionId`: a **virtual session** (no chat; nothing it does reaches Telegram).
- **Untrusted data**: `instruction` is wrapped as `<tgmux_task trusted="true">`; `envelope` is JSON
  inside `<tgmux_external_event trusted="false">` with `<` escaped (`<`), so a payload can
  neither close the block nor forge a trusted one. `envelope.trusted` must be literally `false`.
- Programmatic calls (sync / async / virtual) add `<tgmux_http_response_mode>`. In send mode (default)
  the agent delivers the result with `tgmux send --response-kind final`; the program gets that text.
  Answering only `TGMUX_NOTHING_TO_SEND` gives an empty result.
- Idempotency: `idempotencyKey` (same body → same trigger, different body → 409), kept on disk.
- `options.agent`: a non-admin token cannot name an agent without a sandbox where the bot's default agent (or the
  session's) has one → 403 `agent_not_allowed`. Naming the agent the session already uses is fine.
- `options.env`: `[A-Z_][A-Z0-9_]*`, not `TGMUX_*`, `BOTMUX_*`, `LD_*`, `DYLD_*`, `PATH`, `HOME`, `NODE_OPTIONS`.
- Turns into one session run one after another. Results survive restarts; runs that were in flight
  when the daemon stopped come back as `failed` / `no_output`.
- Difference from botmux: sync/async triggers into a **real chat** still show the reply in the chat.

## Webhooks

```bash
tgmux webhook add alerts --chat-id -1001234567890 --instruction "Triage this alert" --rate 30/60
tgmux webhook add gh --hmac --request --allow-chats -1001,-1002
tgmux webhook add oncall --new-topic --chat-id -100123 --dedup-path alert.id --topic-name "[{{alert.level}}] {{alert.name}}"
tgmux webhook list | rm <id> | rotate <id> | enable|disable <id> | logs [<id>] [--failed] [--since 7d] [--json]
```

- URL: `<dashboard>/webhook/<id>/<token>`; the token may also come as `?token=`, `Authorization: Bearer`
  or `x-tgmux-token` / `x-botmux-token`. Only its hash is stored.
- HMAC: `x-tgmux-timestamp`, `x-tgmux-nonce`, `x-tgmux-signature: v2=hex(HMAC_SHA256(key,
  "v2\n<ts>\n<nonce>\n<METHOD>\n<raw query>\n<raw body>"))`; ±300 s; a reused signature or nonce → 409.
  v1, `sha256=hex(HMAC_SHA256(key, "<ts>.<raw body>"))`, is still accepted, but a session or chat named in the
  query → 400 `unsigned_target` (guide/integrations.md). The key lives in the encrypted secret store.
- Reach: the connector's bot and chat (+ topic for `fixed`), also for `sessionId=` and polling; `allowChats`
  adds chats to `new_topic` and limits `request` (without it: any chat of the bot).
- More than 20 failed requests a minute from one address → 429, no longer logged; valid requests still pass.
- Delivery: `fixed` chat / topic, `request` (`?chatId=` within `allowChats`, or `wait=1` / `async=1`
  for a virtual session), `new_topic` (one topic per event; `dedupKeyPath` reuses it).
- Query: `wait=1` (sync), `async=1`, `dryRun=1`, `sessionId=`; `GET ?sessionId=&triggerId=` polls.
- Idempotency key: `x-tgmux-idempotency-key` / `idempotency-key` / `?idempotencyKey=` / a JSON path;
  10 minutes in memory (`durable=1`: on disk via the trigger API). A duplicate answers `action: ignored`.
- Call logs: `$TGMUX_HOME/api/webhook-logs/YYYY-MM-DD.jsonl` (0600, 14 days), bodies and headers
  redacted (password / token / secret / key / signature / cookie …), never the URL token.
- `trustPayload: true` renders the payload as an authenticated task request instead of untrusted data.

## Dashboard routes (route registry, cookie / Mini App auth)

Registered by `src/api/dashboard.ts` with the shapes of docs/dashboard-api.md:

- `/api/hooks`: `GET`, `POST ''`, `/:id/update`, `/:id/delete`, `/:id/test` (writes `hooks.json`).
- `/api/connectors`: webhooks (`kind: webhook`) and API tokens (`kind: trigger`, id `tok_<id>`);
  `POST ''` returns `{ connector, secret }` once; `/:id/rotate`, `/:id/toggle`, `/:id/delete`, `GET /:id/logs`.
- `/api/skills`: `GET`, `/install`, `/:name/toggle` (moves the copy to `$TGMUX_HOME/skills-disabled/`), `/:name/update`, `/:name/remove`.
- `/api/customization`: items `system` (replace), `system.append`, `skill.<built-in>`; every change
  snapshots first; `/rollback`, `/reset-all`, `GET /export`, `/import`.
- `/api/trigger`, `/api/turns`, `/api/headless`: the trigger / results API for the logged-in UI.

## Turn results

`"turnResults": { "enabled": true }` keeps the last 128 turns (16 MiB, 1 MiB each, 15 minutes after
they finish) in memory: `{ version, ref: { bot, sessionId, turnId }, source, execution: { status },
output: { status, format, source: send|reply, content }, deliveries[] }`. The output is the turn's
last `tgmux send --response-kind final`, else the reply text (transcripts are not parsed).

## Headless sessions

```bash
id=$(tgmux session start --agent codex --working-dir ~/repo --prompt "Find the flaky test" --no-wait)
tgmux session wait "$id" --timeout 900 --json
tgmux session send "$id" --prompt "Fix it" --wait
tgmux session list | result <id> | close <id>
tgmux session bind <id> --chat-id -100123 --topic --title "Flaky test"      # replay the last result there
tgmux session publish <id> --chat-id -100123 --name "Flaky test"             # summary turn in a new topic
```

The CLI talks to the daemon over its socket with a host credential (`$TGMUX_HOME/api/host.token`, 0600),
so it works only as the daemon's user. After bind / publish the session is a normal chat session.

## Core-only mode

`tgmux serve --api-only` runs the daemon without Telegram: the dashboard HTTP server with the
trigger API, webhooks and headless sessions; anything addressed to a real chat fails. It refuses
to start when the daemon is running and prints `tgmux api-only ready: <url>`.

## Voice

```bash
tgmux voice asr --engine openai --base-url https://api.openai.com/v1 --model whisper-1 --key-stdin < key
tgmux voice asr --engine whisper-cpp --model ~/models/ggml-base.bin
tgmux voice tts --engine edge-tts --voice zh-TW-HsiaoChenNeural
tgmux voice tts --engine openai --base-url http://127.0.0.1:8880/v1 --voice alloy
tgmux voice tts --engine command --command 'my-tts --text {text} --out {out}'
tgmux voice status | disable [asr] | test-tts "text" --out a.ogg | test-asr a.ogg
```

- ASR: a voice / audio message shows `🎤 正在轉寫語音…`, then the transcript; the text goes in front of
  the prompt (the file is still attached). On failure the message is not sent to the CLI.
- TTS: `/tts` turns the session's last reply into ≤ 5 spoken sentences (one-shot summary by the CLI
  when available, else the first sentences; code, paths and URLs are dropped) and sends a voice message.
- Keys go to the secret store (`voice-asr-key`, `voice-tts-key`), any OpenAI-compatible base URL works.
- Audio is converted with ffmpeg to OGG/Opus (`libopus` or native `opus`), or `opusenc`; an ffmpeg
  without an Opus encoder falls back to MP3, which `sendVoice` also accepts.

## Adopt

`/adopt` lists tmux panes (on your default tmux server) running this chat's CLI, plus recent
Claude / Codex conversations on disk. Picking a pane bridges it: messages are typed with
`send-keys`, new screen lines come back. tgmux never kills, resizes or otherwise changes an adopted
pane; `/detach` (or `/close`) only drops the bridge. Picking a past conversation resumes it with
`--resume` as a normal session. Sandboxed agents cannot adopt.

## Skills and prompts

```bash
tgmux skills add ./my-skill --agent claude,codex     # or a git URL[#subdir]
tgmux skills list | update <name> | rm <name> | show <name>
tgmux prompt set prompt.md [--append] | show | reset | history | rollback <id> | export | import <file>
```

## Recovery, resources, agents

```json
"recovery": { "transientRetries": 2, "transientDelayMs": 5000, "quotaFallbackChain": ["claude", "codex"] },
"resources": { "minFreeMemoryMB": 512, "maxLiveRunners": 8 },
"agents": { "cc": { "driver": "claude-tmux", "command": ["claude"], "env": { "HTTPS_PROXY": "…" }, "wrapper": ["nice", "-n", "5"] } }
```

- Transient failures (overloaded, 5xx, connection reset) are continued up to `transientRetries` times,
  then a 🔁 button. Quota / rate-limit failures switch the chat to the next agent of the chain and
  hand over the last request.
- `env` / `wrapper` prefix the CLI command (`env K=V … wrapper… cli`).
- `tgmux upgrade [--check] [--dry-run]`: git pull + build for a checkout, else `npm i -g tgmux@latest`.

Extra TUI profiles (`"driver": "tui", "options": { "profile": "…" }`): `grok` (tested: one short turn
in tmux), `pi`, `codebuddy`, `kiro`, `qwen` (untested: not installed where this was written).
