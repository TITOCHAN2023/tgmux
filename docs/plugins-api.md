# Plugins, model proxy, decision board

Three opt-in extensions. Code: `src/plugins/*`, `src/proxy/*`, `src/decide/*`, glued in `src/ext-wiring.ts`.
Sessions get them through `Manager.addSessionExtender` (`src/extension.ts`): extra env, Claude args,
system-prompt lines and read-only sandbox paths, per session. tgmux never writes to a CLI's global config.

## Plugins

### Package format

An npm-style package (directory, `.tgz`, or npm spec) whose `package.json` has the keyword
`tgmux-plugin` (or `botmux-plugin`) and a `tgmux` field (`botmux` is read as a fallback):

```json
{
  "name": "tgmux-plugin-hello",
  "version": "1.0.0",
  "keywords": ["tgmux-plugin"],
  "tgmux": {
    "id": "hello",
    "displayName": "Hello",
    "description": "…",
    "dependencies": ["other-plugin"],
    "service": { "mode": "auto", "command": ["node", "./service/server.js"], "port": 18990, "env": { "LEVEL": "info" } }
  }
}
```

`id`: `^[a-z][a-z0-9._-]{0,63}$`. The content root is `dist/` when it exists, else the package root.
All paths stay inside the root (`..` is refused). Capabilities are found by path:

| Path | Meaning |
|---|---|
| `skills/<name>/SKILL.md` | Skill (front matter `name`, `description`). |
| `mcp/index.json` | MCP server: `{ "transport": "stdio", "command": ["node", "./mcp/server.js"], "env": {} }` or `{ "transport": "streamable-http", "url": "http://127.0.0.1:PORT/mcp", "headers": {} }`. |
| `commands/index.json` | `{ "endpoint": "/tgmux/commands/v1", "commands": [{ "name": "/hello", "description": "…" }] }`: 1-16 names `^/[a-z][a-z_]{0,31}$`, never a built-in. Needs a service with a `port`. |
| `service/index.json` (or `tgmux.service`) | Host service: `{ mode: "auto"|"manual", command: string[], cwd?, env?, port?, autorestart? (true), killTimeoutMs? (5000) }`. |

Manifest env keys must not start with `TGMUX_` / `BOTMUX_`.

### Storage

`$TGMUX_HOME/plugins/registry.json` (records `{ id, packageName, version, source, linked?, installedAt, enabled, bots[] }`),
`plugins/installed/<id>` (copy, or a symlink with `--link`), `plugins/home/<id>` (the plugin's own data and `logs/`),
`plugins/cc/<id>` (generated Claude plugin dir). `bots: []` = every bot.

### Sessions

- Claude: `--plugin-dir plugins/cc/<id>` (skills appear as `tgmux-<id>:<skill>`) and one
  `--mcp-config run/plugins/<session>.mcp.json` (mode 0600) holding the MCP servers of the plugins enabled for the bot.
  Stdio servers get `TGMUX_PLUGIN_ID/DIR/HOME`; the plugin dirs are added to the sandbox read-only.
- Other CLIs: the skills are listed in the first message; the agent reads one with `tgmux plugin skill <id>/<name>`.

### Host services

Children of the daemon, process group per service. Env is an allow-list (`PATH HOME USER LOGNAME SHELL LANG LANGUAGE LC_* TZ TMPDIR TERM NODE_EXTRA_CA_CERTS SSL_CERT_*`)
plus the manifest env plus `TGMUX_PLUGIN_ID`, `TGMUX_PLUGIN_DIR`, `TGMUX_PLUGIN_HOME`, `TGMUX_PLUGIN_TOKEN`, `PORT`, `TGMUX_BIN`.
The service runs under the daemon, so `TGMUX_BIN` refuses what bot sessions may not run
([permissions](guide/permissions.md#commands-on-the-host)), and `schedule` and `workflow`.
Bot tokens, the master key and `CLAUDE*` / `BOTMUX_*` never reach a service. Logs: `plugins/home/<id>/logs/{out,err}.log` (rotated at 5 MB).
Crash → restart with backoff 1 s × 2ⁿ (max 60 s); 20 quick crashes in a row → `failed`. Stop: SIGTERM, then SIGKILL after `killTimeoutMs`.

### Slash commands

The command menu gets `🧩 <description>` entries for the enabled plugins of each bot (refreshed on enable/disable/install).
A command is POSTed to `http://127.0.0.1:<port><endpoint>` with `Authorization: Bearer $TGMUX_PLUGIN_TOKEN`:

```json
{ "schemaVersion": 1, "command": "/hello", "args": "world", "bot": "main",
  "chat": { "chatId": -100123, "threadId": 7, "type": "supergroup" },
  "sender": { "userId": 42 }, "privileges": { "canOperate": true, "canTalk": true }, "messageId": 555 }
```

Reply `{ "reply": { "text": "…" } }` (plain text, sent escaped) or an empty body. 10 s timeout.
Two plugins declaring the same name for a bot: the command is disabled and says so.

### CLI

```
tgmux plugin list [--json] | info <id>
tgmux plugin install <dir|file.tgz|npm-spec> [--link]
tgmux plugin enable|disable <id> [--bot <name>]
tgmux plugin remove <id>
tgmux plugin service status|start|stop|restart|logs [<id>]
tgmux plugin skill <id>/<name>          # inside a session
```

Changes made from files while the daemon runs are picked up with a reload ping.

## Model proxy

```json
"modelProxy": {
  "enabled": true,
  "port": 0,
  "upstreams": {
    "anthropic": { "protocol": "anthropic", "baseUrl": "https://api.anthropic.com", "keySecret": "proxy-anthropic" },
    "openai":    { "protocol": "openai",    "baseUrl": "https://api.openai.com",    "keySecret": "proxy-openai" },
    "backup":    { "protocol": "anthropic", "baseUrl": "https://example-gateway", "keySecret": "proxy-backup", "headers": {}, "timeoutMs": 600000 }
  },
  "routes": [{ "match": ["claude-*"], "upstream": "anthropic", "fallback": ["backup"], "model": "optional-rewrite" }],
  "accounting": "auto",
  "enforceBudget": true
}
```

Agents opt in: `agents.<id>.options.modelProxy: true` (protocol from the driver: Claude → anthropic, Codex → openai)
or `{ "protocols": ["anthropic", "openai"], "clientToken": false }`. The session then gets
`ANTHROPIC_BASE_URL=http://127.0.0.1:P/s/<session>.<hmac>/anthropic` and/or `OPENAI_BASE_URL=…/openai/v1`
(`clientToken: true` also sets `ANTHROPIC_AUTH_TOKEN` / `OPENAI_API_KEY` to the session token).

- Binds 127.0.0.1 only. The path token is an HMAC of the session id (key in the secret store as `model-proxy-key`), so it survives restarts; the port is kept in `run/model-proxy.port`. Requests with an `Origin` header, a bad token or a closed session are refused.
- Passed on: `POST /v1/messages`, `/v1/messages/count_tokens`, `/v1/chat/completions`, `/v1/responses`, `/v1/responses/compact` and `GET /v1/models[/<id>]`; anything else is 404. All of them that generate count for the budget.
- Routing: first route whose glob matches the model, else the first upstream of the protocol. Fallback on network errors, 408, 429, 5xx, 529.
- Keys: `tgmux model-proxy key set <upstream>` (stdin, encrypted). With a key the proxy replaces the client's credentials; without one, the client's own login passes through.
- Usage: read from the response (JSON or SSE; OpenAI chat streams get `stream_options.include_usage`) and written to the usage ledger. `accounting: "auto"` = only in send mode (where the runners' own readers are off); `always` / `off`.
- Budget: with `enforceBudget`, model calls of a session whose budget is used up get 403 `budget_exceeded`.
- `tgmux model-proxy status`.

## Decision board + steward

```json
"steward": { "enabled": true, "bot": "main", "chatId": 123456, "threadId": 0, "owners": [42], "maxPendingPerSession": 5 }
```

- A session asks: `tgmux decide ask "<question>" --option "A=…" --option "B=…" [--recommend A] [--reason …] [--context …|--context-file f] [--key k]` → `{ success, id, card }`. Same `--key` again updates the open decision. Also `tgmux decide list [--all]`, `tgmux decide cancel <id>`.
- The card (inline buttons, one per option plus "skip") goes to the steward chat, or to the asking chat when `chatId` is unset. Only owners can press: `steward.owners`, else the steward bot's admins, else its allowed users.
- The answer goes back into the asking conversation as a new message: `[tgmux 決策回覆 #id]` with the question, the choice and the note. A closed session is resumed by that message.
- The steward bot's session in the steward chat can list all decisions (`tgmux decide list --all`).
- `/decisions` lists pending decisions; `/decisions <id>` re-posts a card. Dashboard tab 決策看板. Host shell: `tgmux decide answer <id> [choice] [--text …]`.
- Store: `$TGMUX_HOME/decisions.json` (last 500).
