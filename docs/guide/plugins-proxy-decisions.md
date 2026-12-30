# Plugins, model proxy and decision board

[← README](../../README.md)

Three opt-in extensions. Full reference: [docs/plugins-api.md](../plugins-api.md). tgmux never writes to a CLI's global config for them; each session gets extra environment variables, arguments and prompt lines only for itself.

## Plugins

Installable packages that add slash commands, skills, MCP servers and a supervised host service. Enabled per bot.

```bash
tgmux plugin install <dir|file.tgz|npm-spec> [--link]
tgmux plugin list [--json] | info <id>
tgmux plugin enable|disable <id> [--bot <name>]
tgmux plugin remove <id>
tgmux plugin service status|start|stop|restart|logs [<id>]
tgmux plugin skill <id>/<name>          # inside a session: read a plugin skill
```

- A plugin is an npm-style package with the keyword `tgmux-plugin` (botmux plugins with `botmux-plugin` also load) and a `tgmux` field in `package.json`.
- What it can contain: skills (`skills/<name>/SKILL.md`), an MCP server (`mcp/index.json`), slash commands (`commands/index.json`, served by its host service) and a host service (`service/index.json`).
- Claude gets plugin skills through `--plugin-dir` and MCP servers through `--mcp-config`; other CLIs see the skill list in the first message.
- Host services run as children of the daemon with an allow-listed environment: bot tokens, the master key and `CLAUDE*` / `BOTMUX_*` variables never reach them. They restart with backoff after a crash.
- Data lives in `~/.tgmux/plugins/`. The dashboard has a "Plugins" page.

## Model proxy

An optional local proxy in front of the model APIs (Anthropic and OpenAI protocols). Use it for per-session tokens, upstream fallback, usage accounting in `send` mode, and budget enforcement.

```json
"modelProxy": {
  "enabled": true,
  "upstreams": {
    "anthropic": { "protocol": "anthropic", "baseUrl": "https://api.anthropic.com", "keySecret": "proxy-anthropic" },
    "backup":    { "protocol": "anthropic", "baseUrl": "https://example-gateway", "keySecret": "proxy-backup" }
  },
  "routes": [{ "match": ["claude-*"], "upstream": "anthropic", "fallback": ["backup"] }],
  "accounting": "auto",
  "enforceBudget": true
}
```

- Agents opt in with `agents.<id>.options.modelProxy: true`. The session then gets `ANTHROPIC_BASE_URL` and / or `OPENAI_BASE_URL` pointing at `127.0.0.1` with a per-session path token.
- Keys: `tgmux model-proxy key set <upstream>` (read from stdin, stored encrypted). Without a key, the client's own login passes through.
- Only the calls the CLIs need are passed on (`POST /v1/messages`, `/v1/messages/count_tokens`, `/v1/chat/completions`, `/v1/responses`, `/v1/responses/compact`, `GET /v1/models`); anything else, such as files, batches or embeddings, gets 404.
- Fallback to the next upstream on network errors, 408, 429, 5xx and 529.
- Usage is read from responses and written to the [usage ledger](usage-and-budgets.md). With `enforceBudget`, calls of a session whose budget is used up get `403 budget_exceeded`.
- `tgmux model-proxy status`; dashboard page "Model proxy".

## Decision board

An agent can ask a person to decide and keep working on something else; the answer comes back as a new message in its session.

```bash
tgmux decide ask "Roll back PR #1234?" --option "A=Roll back" --option "B=Keep and patch" --recommend A --reason "errors started after the deploy"
tgmux decide list [--all] | cancel <id>
```

```json
"steward": { "enabled": true, "bot": "main", "chatId": 123456, "owners": [42], "maxPendingPerSession": 5 }
```

- The card with one button per option (plus "skip") goes to the steward chat, or to the asking chat when `chatId` is not set.
- Only owners can answer: `steward.owners`, else the steward bot's admins, else its allowed users.
- A closed session is resumed by the answer.
- `/decisions` lists pending decisions; `/decisions <id>` posts a card again. On the host: `tgmux decide answer <id> [choice] [--text …]`. Dashboard page "Decisions".
