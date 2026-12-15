# Usage and budgets

[← README](../../README.md)

The footer of each reply shows input / output tokens and context use when the CLI reports them (`showUsageInFooter`). `/usage` in chat, `tgmux usage` on the host and the dashboard "Usage" page read the same ledger.

## Usage ledger

The token usage the CLI reports each turn (input, output, cache read, cache write, plus cost and context usage when available) is written to `~/.tgmux/usage/usage-YYYY-MM-DD.jsonl` (UTC date, append-only, permissions 600), in a format aligned with botmux's usage ledger: each line carries its own `recordId`, time, session / bot / chat / topic, the triggering user id, this turn's increment, and the session's cumulative values; when the CLI starts and when the CLI session id is first obtained, a zero-valued `kind:"ownership"` marker is written. Statistics de-duplicate by `(bot, recordId)`, exclude markers, and sum only the increment fields.

Only numbers reported by the CLI itself are recorded, never estimated from text; a CLI that doesn't report usage has no records, and nothing is shown at the end of its replies either.

## Where the numbers come from

Each runner emits one `usage` event at the end of a turn (containing only this turn's increment): Claude reads the stream's `result` (cost is derived from cumulative values) or the transcript's `message.usage`; Codex reads `thread/tokenUsage/updated`; ACP reads `usage_update` and the `usage` returned by `session/prompt`; agy reads each step's token fields in the transcript; OpenCode reads `tokens` and `cost` in the database. The context window size is filled in only when the CLI reports it.

In the default `send` reply mode tgmux does not read transcripts, so Claude (tmux) and agy report no usage there; protocol agents (stream-json, Codex app-server, ACP) still do. The [model proxy](plugins-proxy-decisions.md#model-proxy) can record usage for agents that opt in.

## Pricing

tgmux **ships no prices of its own**. To estimate cost the CLI doesn't report, add `"pricing"` to the config (an inline object, or a file path such as `"~/.tgmux/pricing.json"`); see [`docs/pricing.example.json`](../pricing.example.json) for the format: the unit is US dollars per million tokens, `models` is matched by model id (exact match first, then `*` wildcards, more specific wins), and `agents` is consulted when nothing matches. The numbers in the example file only illustrate the format, so **check them yourself against the provider's pricing page**. The estimated amount is written to the ledger's `estCostUsd` (with the matched `priceKey`), separate from the CLI-reported `costUsd`; `tgmux usage` gains an "Est. USD" column.

## Budgets

`"budgets"` sets daily limits (`usd` and/or `tokens`): `chatDaily` is per chat (including all topics, separate for each bot), `botDaily` is for the whole bot, and `chats` / `bots` can override individually. Spend = the cost reported by the CLI, or the estimate if there is none; "today" follows `timezone`. When `warnAt` (default 80%) is reached, the chat receives a one-time warning; at 100% the current turn finishes, after which new messages (including scheduled tasks) are blocked with an explanation, and resume automatically the next day, or an admin can send `/budget override` in that chat to lift the limit for the day (kept in memory, so it is lost when the daemon restarts). Agents that report no usage and have no price table are not counted, and the budget cannot stop them.

## `tgmux usage`

```bash
tgmux usage                       # last 7 days, by date
tgmux usage --since 30d --by agent
tgmux usage --by chat --json      # --by day|agent|chat|session|model
```
