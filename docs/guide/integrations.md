# Integrations

[← README](../../README.md)

Ways to drive tgmux from other programs, and extra input and output channels. Full reference: [docs/integrations-api.md](../integrations-api.md).

- **Hooks** (`$TGMUX_HOME/hooks.json`): run your command or HTTP call on events such as session start / end, end of each turn, tool calls, and joining a group; `prompt.submit` and `chat.bot_added` can be intercepted synchronously.
- **Trigger API** (`tgmux api token add`): `POST /api/trigger` starts a turn from a script or CI, with synchronous waiting for results, asynchronous polling, and idempotency keys; external data is always wrapped as untrusted content before being handed to the CLI.
- **Webhook** (`tgmux webhook add`): token or HMAC verification, replay protection, and call logs (sensitive fields masked); it can be pinned to a chat, specified by the request, or open a topic per event.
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
