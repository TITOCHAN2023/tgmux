# Agents (supported CLIs)

[← README](../../README.md)

An agent is one AI CLI plus the way tgmux drives it. Switch with `/agent <id>`; set the default with `defaultAgent`. For tmux agents you can `/attach` or `/term` to see the real TUI; terminal-less agents use a structured protocol.

## Built-in agents

| id | Method | Output source | Status |
|---|---|---|---|
| `claude` | tmux TUI | `send`: `tgmux send` + screen-based turn detection; `observe`: transcript + hooks | Tested |
| `codex` | app-server + tmux TUI | JSON-RPC | Tested |
| `agy` | tmux TUI | `send`: `tgmux send` + OSC 7501; `observe`: transcript + OSC 7501 | Tested (observe) |
| `opencode` | tmux TUI | OpenCode's SQLite (`opencode.db`); falls back to screen diff when `sqlite3` or `python3` is missing | Tested (SQLite path, via python3) |
| `cursor` | tmux TUI (`cursor-agent --trust`) | Screen diff (tool ✓ / ✗, thinking: generic rules) | Untested |
| `kimi` | tmux TUI (`PI_PROGRAM_STATUS=1`, OSC 7501) | Screen diff | Untested |
| `copilot` | tmux TUI | Screen diff | Untested |
| `gemini` | tmux TUI | Screen diff (tool ✓ / ✗, thinking: Gemini rules) | Untested (tested with screen samples) |
| `grok` (profile `grok`) | tmux TUI | `send`: `tgmux send`; screen diff | Tested (one short conversation) |
| `pi` / `codebuddy` / `kiro` / `qwen` (same-name profiles) | tmux TUI | Screen diff | Untested (not installed locally) |
| `claude-headless` / `codex-headless` | stream-json / app-server stdio | Structured events | Tested |
| `agy-acp` / `opencode-acp` / `gemini-acp` / `qoder-acp` | ACP | Structured events | agy tested |

Rows with a profile name (`grok`, `pi`, ...) are not in the default list; add them yourself (see below).

## Adding or changing an agent

Entries in `agents` are merged over the built-ins:

```json
{
  "agents": {
    "grok": { "driver": "tui", "command": ["grok"], "options": { "profile": "grok" } },
    "claude-fast": { "driver": "claude-tmux", "command": ["claude"], "options": { "model": "sonnet" } }
  }
}
```

| Driver | What it runs |
|---|---|
| `claude-tmux` | Interactive Claude Code in tmux |
| `codex-tmux` | `codex app-server` plus the `codex --remote` TUI in tmux |
| `tui` | Any TUI in tmux; `options.profile` picks the screen rules (`agy`, `opencode`, `cursor`, `kimi`, `copilot`, `gemini`, `generic`, ...) |
| `claude-stream` | Headless `claude -p` with stream-json |
| `codex-app` | Headless Codex app-server over stdio |
| `acp` | Headless Agent Client Protocol over stdio |

Other per-agent fields: `description`, `models` and `efforts` (lists for the `/model` and `/effort` pickers), `sandbox` (below). Options such as `env` and `wrapper` are described in [docs/integrations-api.md](../integrations-api.md#recovery-resources-agents).

## Screen-scraped TUIs

**Tools and thinking** (`generic`, `cursor`, `gemini` profiles): there is no transcript to read, so they are inferred on a best-effort basis from the per-second screen diff, with deliberately conservative rules: a line counts as a tool only if it has both a status symbol and a known tool name, for example Gemini's "✓ ReadFile package.json" and "x Shell npm test" (⊷ / o / ? mean running, and the result is filled in when it later becomes ✓ or x), while the generic rule only recognizes "✓ / ✗ + Read / Write / Edit / Bash / Shell / Grep…". Ordinary "- list items" and "x = 1" are not treated as tools. Thinking snippets are taken from "⠏ topic (esc to cancel…)" and "Thinking: …". Lines recognized this way no longer appear in the reply body. You can add your own rules in the agent's `options`: `toolPattern` (a regular expression with named groups `status`, `name`, and `args`; for status, ✓ / ok / done count as success, ✗ / x / fail / error count as failure, and anything else counts as running) and `thinkingPattern` (group `text`, or the first group).

## Agent options

`options` for TUI agents: `model` (the model flag passed to the CLI), `args` (an array of extra arguments; the global `extraArgs` applies only to Claude), `readyPattern` (overrides the screen rule for "input box ready"). cursor's `force`, kimi's `auto`, copilot's `allowAllTools`, and gemini's `yolo` turn on their respective "no approval" flags, and are off by default. Codex's `requestUserInput: true` lets the app-server ask the user questions even in normal mode (`--enable default_mode_request_user_input`).

## Question forwarding (Ask)

When an agent asks a question, the chat shows a question message, one question at a time:

- Single choice: click an option to submit; multiple choice: click options to toggle ✅, then press "Submit"
- "✏️ Other" or a plain-text question: send a text message as the answer (that text is not passed to the agent as a new message)
- "Skip", or no answer within 30 minutes: the agent receives "the user did not answer"

Protocol agents (Claude stream-json, Codex, ACP) forward questions the same way in both reply modes. For tmux agents, the default `send` mode installs no hooks: permission prompts and menus are read from the screen and shown with number buttons ([Reply modes](reply-modes.md#how-a-turn-ends)). The hook and plugin rows below apply to `observe` mode.

| CLI | How it is wired |
|---|---|
| Claude (tmux) | tgmux adds a `PreToolUse` hook via `--settings` (intercepting only `AskUserQuestion`); the hook waits for the Telegram answer and returns it via `updatedInput.answers`; the TUI no longer draws the menu |
| Claude (stream-json) | `can_use_tool` control request, answered with `allow` + `updatedInput.answers` |
| Codex | The app-server's `item/tool/requestUserInput` request, answered by question id |
| Claude permission prompts (tmux) | The same `--settings` adds a `PermissionRequest` hook: when Claude is about to show a permission dialog, Telegram shows "✅ Allow / ✅ Always allow (this session) / ❌ Deny", and the result is returned via the hook's `decision` (verified on 2.1.346). "Always allow" applies the `permission_suggestions` that Claude itself provides, but always restricted to this session only (`destination: "session"`), without writing to user or project settings files; note that Claude's suggestion is sometimes "switch this session to acceptEdits mode". If nobody presses a button within 15 minutes, it is denied. If the daemon is unreachable or the turn has ended, the hook outputs nothing and Claude shows the terminal dialog as usual; the original Notification + on-screen option buttons remain as a fallback. To opt out, set `"options": {"permissionHook": false}` on the agent |
| OpenCode (tmux) | tgmux generates a plugin `~/.tgmux/run/opencode/tgmux-ask.js`, loaded only through `OPENCODE_CONFIG_CONTENT` of this CLI process (OpenCode merges it with your config and the plugin lists are added together, without touching `~/.config/opencode`). When the plugin receives `question.asked` it calls `tgmux hook ask-opencode`, the answer is returned via `/question/{id}/reply`, and "Skip" uses `/reject`. Plugin loading was verified with `opencode debug config` (1.19.4); **the actual question flow has not yet been run end to end with a real model** (the model API failed at the time of testing). `"options": {"askPlugin": false}` turns it off |
| Cursor, Kimi | Not supported. Cursor Agent has a `preToolUse` hook and an AskQuestion tool, but the local `cursor-agent` cannot start (it requires installing the Cursor IDE), so this could not be verified; there is no Kimi CLI locally |
| Antigravity | agy only reads the global `~/.gemini/config/hooks.json` (`--settings` does not accept hooks), so you have to run `tgmux agy-hook install` manually once; it only adds one entry named `"tgmux"` and leaves other entries untouched; `tgmux agy-hook uninstall` removes only that entry. The hook does nothing outside tgmux sessions |

When the daemon is unreachable, the hook outputs nothing and the CLI asks in the terminal as usual.

## File sandbox (optional)

Add `"sandbox": true` to the agent config (or `{"rw": ["~/data"], "ro": ["~/refs"]}` to add paths), and the CLI is launched with bubblewrap:

- An empty tmpfs root; system directories such as `/usr` and `/etc` are read-only; `/tmp` is shared (so `tgmux send --file /tmp/...` works)
- The home directory is replaced by `~/.tgmux/sandbox/home` (a persistent private directory); only these are mounted from the real home: the working directory (writable), this CLI's own state directory (writable, for example `~/.claude`, `~/.codex`, `~/.gemini`), and the tools on PATH plus node (read-only)
- `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.tgmux`, and the like are never mounted; the working directory cannot be the home directory itself
- Claude's `~/.claude.json` is copied once into the private home the first time, and the two are independent afterwards
- Linux only; requires `bwrap` and unprivileged user namespaces; if these are missing, opening a session reports an error directly, and `tgmux doctor` checks for them too
- The network is unrestricted by default. `"sandbox": {"net": false}` adds `--unshare-net` (only loopback remains, and even DNS can't be resolved); tgmux's IPC is a unix socket and is unaffected. **Most agents need network access to call model APIs and won't run without it**, so this only suits local models or tools that need no network; that is why it is left on by default, and a warning is logged at startup
- Codex inside bwrap: Codex's own sandbox (`workspace-write`) can nest, verified on Linux 5.4 with `codex sandbox` (0.163.0): the working directory is writable, the private home is made read-only by Codex, and seccomp is enabled. Nesting requires the host to allow unprivileged user namespaces one level deeper; if your host doesn't, Codex's commands will fail, in which case set that agent's `"options": {"sandbox": "danger-full-access"}` and let bwrap enforce the filesystem restrictions instead
- macOS: uses `sandbox-exec` with a generated profile (in the home directory only the working directory, the CLI state directory, and PATH tools are readable; writes are limited to the working directory, the state directory, the temp directory, and tgmux's run directory; `~/.ssh` and the like, as well as other sessions' credentials, are always blocked; `net: false` blocks outbound IP). **Only the profile text has unit tests; it has not been run on a real Mac**, and `sandbox-exec` has also been marked deprecated by Apple

```json
{ "agents": { "claude-box": { "driver": "claude-tmux", "command": ["claude"], "sandbox": true } } }
```
