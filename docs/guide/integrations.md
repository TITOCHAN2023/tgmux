# Integrations

[← README](../../README.md)

Ways to drive tgmux from other programs, and extra input and output channels. Full reference: [docs/integrations-api.md](../integrations-api.md).

- **Hooks** (`$TGMUX_HOME/hooks.json`): run your command or HTTP call on events such as session start / end, end of each turn, tool calls, and joining a group; `prompt.submit` and `chat.bot_added` can be intercepted synchronously.
- **Trigger API** (`tgmux api token add`): `POST /api/trigger` starts a turn from a script or CI, with synchronous waiting for results, asynchronous polling, and idempotency keys; external data is always wrapped as untrusted content before being handed to the CLI.
- **Webhook** (`tgmux webhook add`): token or HMAC verification, replay protection, and call logs (sensitive fields masked); it can be pinned to a chat, specified by the request, or open a topic per event. See [below](#webhooks).
- **Chatless sessions** (`tgmux session start|send|wait|bind|publish`): run a turn in a terminal or CI, and bind it to a chat afterwards to continue. `tgmux serve --api-only` runs only the API without connecting to Telegram.
- **Voice**: voice messages are transcribed automatically; `/tts` reads the previous reply aloud as a voice summary of at most 5 sentences. It can connect to OpenAI-compatible services, whisper.cpp, edge-tts, piper, or a custom command.
- **Attaching to a CLI that is already running**: `/adopt` lists the CLIs in local tmux and recent Claude / Codex conversations; `/detach` disconnects, leaving the original CLI unaffected.
- **Skills and prompts**: `tgmux skills add`, `tgmux prompt set`; the dashboard's "Customize" page can edit built-in prompts and skills, with snapshots for rollback.
- **Auto recovery**: transient errors resume automatically, and when quota runs out a fallback agent takes over (`recovery`); `resources` limits concurrent runs and minimum available memory.
- **Turn results** (`"turnResults": {"enabled": true}`): keep recent turn results for the API to fetch.

```json
"recovery": { "transientRetries": 2, "transientDelayMs": 5000, "quotaFallbackChain": ["claude", "codex"] },
"resources": { "minFreeMemoryMB": 512, "maxLiveRunners": 8 }
```

Voice setup examples:

```bash
tgmux voice asr --engine openai --base-url https://api.openai.com/v1 --model whisper-1 --key-stdin < key
tgmux voice tts --engine edge-tts --voice en-US-AriaNeural
tgmux voice status
```

## Webhooks

What a connector reaches, for new turns, `?sessionId=` and polling alike:

| Created with | Reaches |
|---|---|
| `--chat-id` | that chat; with `--thread-id` only that topic |
| `--new-topic --chat-id` | that chat, plus the ones in `--allow-chats` |
| `--request --allow-chats` | the listed chats, and the chatless sessions it started |
| `--request` | every chat of the bot (`webhook add` warns about it) |

**HMAC signatures** (`--hmac`). Send `x-tgmux-timestamp` (Unix seconds, ±5 minutes), `x-tgmux-nonce` (new for every request) and:

```
x-tgmux-signature: v2=hex(HMAC_SHA256(key, "v2\n<timestamp>\n<nonce>\n<METHOD>\n<raw query>\n<raw body>"))
```

`<raw query>` is the query string exactly as sent, without `?` (empty if there is none). A proxy in between must not rewrite it.

```python
import hashlib, hmac, secrets, time, urllib.request
def send(url, key, body: bytes, query=""):
    ts, nonce = str(int(time.time())), secrets.token_hex(16)
    data = f"v2\n{ts}\n{nonce}\nPOST\n{query}\n".encode() + body
    sig = "v2=" + hmac.new(key.encode(), data, hashlib.sha256).hexdigest()
    headers = {"x-tgmux-timestamp": ts, "x-tgmux-nonce": nonce, "x-tgmux-signature": sig, "content-type": "application/json"}
    return urllib.request.urlopen(urllib.request.Request(url + ("?" + query if query else ""), body, headers))
```

- Every signature works once; a repeat gets 409. Sign again for each retry. The memory of used signatures is lost when the daemon restarts.
- The older form `sha256=hex(HMAC_SHA256(key, "<timestamp>.<raw body>"))` still works, but it does not cover the query. With it, `sessionId` and polling, and in `--request` connectors also `chatId` and `threadId` in the query, are refused with 400 `unsigned_target`. Two equal bodies within the same second count as a repeat.
- No version covers other headers, so an HMAC `--request` connector takes the chat from the query (v2) or the JSON body, not from `x-tgmux-chat-id`.

**Failed requests**: after 20 in a minute from one address, further ones get 429 and are no longer logged. Correctly authenticated requests still pass.
