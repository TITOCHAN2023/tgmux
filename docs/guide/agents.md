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

Rows with a profile name (`grok`, `pi`, ...) are listed once installed; `qwen` you add yourself (see below).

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
| `adapter` | A botmux CLI adapter in tmux (`cli`: the adapter id, e.g. `claude-code`). See [botmux CLI adapters](#botmux-cli-adapters-driver-adapter) |

Other per-agent fields: `description`, `models` and `efforts` (lists for the `/model` and `/effort` pickers), `sandbox` (below). Options such as `env` and `wrapper` are described in [docs/integrations-api.md](../integrations-api.md#recovery-resources-agents).

## botmux CLI adapters (driver `adapter`)

`"driver": "adapter"` runs the CLI with code ported from [botmux](https://github.com/deepcoldy/botmux) (MIT, see `THIRD_PARTY_NOTICES.md`): launch flags, startup handling (folder-trust auto-accept; Claude Code 2.1.347 pre-selects "No, exit", so tgmux moves to "Yes" first, and leaves the repository-wide variant that trusts a whole repository such as a home folder to you, with a notice; the SessionStart ready signal, startup-blocker notices for sign-in / update / terms / API key / default permission mode, and first-run setup such as the Antigravity CLI onboarding, whose notice quotes the screen and asks you to run the CLI once in a terminal; none of these are answered for you), how prompts are pasted and confirmed in the CLI's transcript, turn-end detection (botmux's idle detector, OSC 7501 program status, busy-footer hold) and the interrupt key. Replies still come from `tgmux send`; observe mode keeps the older runner.

```json
{ "agents": { "claude": { "driver": "adapter", "cli": "claude-code", "command": ["claude"], "env": { "ANTHROPIC_BASE_URL": "https://example.invalid" } } } }
```

**Default.** The built-in agents `claude`, `codex`, `agy`, `opencode`, `cursor`, `kimi` and `copilot` use `"driver": "adapter"`. An agent in your config that names a tmux driver keeps it: in observe mode that driver runs as before, and in send mode `claude-tmux`, `codex-tmux` and the `tui` profiles `agy`, `opencode`, `cursor`, `kimi`, `copilot`, `grok`, `pi`, `codebuddy` and `kiro` run through the matching adapter (the older send-mode runners for them are gone). Add `"options": { "adapter": false }` to keep the plain TUI runner, e.g. for a wrapper script that only imitates a CLI's screen. An agent entry without a `driver` is migrated on load: under a built-in name it is layered on the built-in agent (so `{ "claude": { "command": ["/opt/claude"] } }` keeps the adapter), and with a `cli` it becomes an adapter agent.

Ported terminal CLIs: `claude-code`, `codex`, `antigravity`, `opencode`, `opencode2`, `cursor`, `kimi`, `copilot`, `grok`, `kiro-cli`, `reasonix`, `pi`, `oh-my-pi`, `codebuddy`, `hermes`, `mimocode`, `seed`, `relay`, `genius`, `aiden`, `coco`, `traex`, `mtr`, `codem`, `ebsd`, `nca`, `zcode`, `doubao`, `dsh-tui`. CLIs botmux runs over ACP or an app-server use tgmux's own drivers: `codex-headless`, `agy-acp`, `qoder-acp`, `atomcode`, `minimax`, `onlyloops`, `doubao-acp`. Not ported yet: `linbo`, `mir`, `mira`, `dsh`, `dsh-web` (each needs a bridge program of its own) and `riff`, `mojo`, `remote-runner` (they run on another service or host).

**Installed CLIs show up by themselves.** A CLI that is not in the built-in table above is listed by `/agent` as soon as its program is on the daemon's PATH, with no config change (restart tgmux after installing one). An entry of the same name in `agents` wins. `seed` through `dsh-tui` have only been run against the ported tests, not the real CLIs. `aiden` and `dsh-tui` do not report a session id, so restarting one of them starts a new conversation.

Readers that need `node:sqlite` (Hermes, Cursor usage) degrade on Node 20. `env` is botmux's per-bot `env`: tgmux/botmux variables, Claude session markers, `CLAUDE_CONFIG_DIR`, `CODEX_HOME` and similar are dropped.

**What it writes** (the same as botmux):

| Where | What |
|---|---|
| `~/.claude/settings.json` (`hooks`) | `PreToolUse` (matcher `AskUserQuestion`) and `PermissionRequest` → `<tgmux>/bin/tgmux hook claude-code`; `SessionStart` → `tgmux session-ready`; `UserPromptSubmit` → `tgmux user-prompt-hook`; `PreCompact` → `tgmux __claude-compaction-v1`; `StopFailure` → `tgmux __claude-stop-failure-v1`. Written when a session starts, idempotent. Entries are recognized by the `tgmux` launcher name, so botmux's own entries (`cli.js` / `botmux`) on the same machine are left alone, and every hook does nothing outside a tgmux session. |
| Claude's process `--settings` (not on disk) | `statusLine` → `tgmux statusline` (refresh 60 s); with `permissionMode: "bypassPermissions"` also `skipDangerousModePermissionPrompt` and `permissions.defaultMode`. A statusline of your own (project or user settings) still runs: `tgmux statusline` forwards to it. |
| `$TGMUX_HOME/run/<session>.claude-settings.json` (0600) | The same `--settings` as a file when `env` is set, so the values never show up in `ps`. |
| `$TGMUX_HOME/statusline/<session>/latest.json` | The last statusline frame (context window, 5 h / 7 d quota), read for the usage footer. |
| Codex's process flags (not on disk) | `--no-alt-screen`; with `bypassPermissions` `--dangerously-bypass-approvals-and-sandbox` and `--dangerously-bypass-hook-trust`; `-c shell_environment_policy.set.TGMUX_SESSION/TGMUX_SOCK/TGMUX_HOME` (Codex does not pass its environment to shell commands, and `tgmux send` needs them); `-c check_for_update_on_startup=false`; `-c notice.hide_rate_limit_model_nudge=true`. Nothing is written under `~/.codex`: tgmux only reads `history.jsonl` (was the prompt submitted) and the session's rollout (thinking, tool steps, usage, the `task_complete` turn end). |
| `~/.gemini/config/hooks.json` (entry `tgmux`) | Antigravity `PreToolUse` (matcher `ask_question`) → `tgmux hook antigravity` (questions go to the chat). The same entry `tgmux agy-hook install` writes; botmux's own `botmux` entry is left alone. Antigravity also gets `AGY_CLI_OSC7501=on` (program status) on versions that support it, and `--log-file` under `~/.gemini/antigravity-cli/tgmux/` for turn and fork tracking. Unlike botmux, tgmux does not give each session an isolated Antigravity data dir: sessions share `~/.gemini/antigravity-cli`. |
| `~/.config/opencode/plugin/tgmux-ask.js`, `~/.config/opencode/plugins/tgmux-ask.js`, `~/.config/mimocode/plugin/tgmux-ask.js` | The OpenCode (1.x), OpenCode 2 and MiMo Code (an OpenCode fork) plugins that forward the native `question` tool to `tgmux hook opencode` / `opencode2` (botmux's `botmux-ask.js` next to them is left alone). Outside a tgmux session the hook prints nothing and OpenCode shows its own picker. OpenCode's own database is read only (Node 22+ `node:sqlite`; on older Node submit confirmation falls back to the screen). |
| `$GROK_HOME/hooks/tgmux-session-ready.json` (default `~/.grok`) | Grok `SessionStart` → `tgmux session-ready` (fail-open outside tgmux). botmux's `botmux-session-ready.json` next to it is left alone. |
| `~/.zcode/cli/config.json` (`hooks.events`) | ZCode `SessionStart` / `UserPromptSubmit` / `Stop` → `tgmux zcode-lifecycle-hook`: records the session id and submit receipts (digests, never the text) under `$TGMUX_HOME/zcode-runtime/`. Does nothing outside a tgmux session; botmux's entries are left alone. |
| `$TGMUX_HOME/pi-skills/extensions/`, `$TGMUX_HOME/omp-plugin/`, `$TGMUX_HOME/cursor-plugin/` | Pi's turn-boundary extension (passed with `--extension`) and the per-CLI plugin dirs; botmux keeps these under `~/.botmux`. |

Without `bypassPermissions`, tgmux passes `--permission-mode <permissionMode>` and lets its own commands (`tgmux send`, `history`, `skill`, `bots`) run without a prompt.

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

- An empty tmpfs root; system directories such as `/usr` and `/etc` are read-only
- Every session has a home directory and a `/tmp` of its own (in `~/.tgmux/sandbox/s`, deleted when the session is closed)
- From the real home only these are mounted: the working directory (writable), the tools on PATH plus node (read-only), and from the state directory of this CLI (`~/.claude`, `~/.codex`, `~/.gemini`, …) its settings, skills, plugins, commands and `CLAUDE.md` / `AGENTS.md` (read-only) and its transcripts (writable, because tgmux reads them; for Claude only those of the working directory)
- Whatever else the CLI writes stays in the private home, so nothing done inside changes what a CLI outside the sandbox runs
- The login is copied in, and renewals are carried over in both directions. So an agent that wants to can put another login of the same kind on the host; do not sandbox what you do not trust at all, run it under its own system account. MCP logins of Claude are not copied. A login made inside where the host has none stays inside. OpenCode gets a server of its own, and its conversations stay in the private home, so they cannot be resumed after the session is closed
- `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.config/gh`, `~/.tgmux`, and the like are never mounted, even when they or a directory above them are listed in `rw` / `ro`; the working directory cannot be the home directory or hold `~/.tgmux`
- Environment variables of the daemon whose names look like secrets (`*_TOKEN`, `*_SECRET`, `*_API_KEY`, …) are dropped, except the logins of the CLIs. Pass more with `"sandbox": {"env": ["OPENROUTER_API_KEY"]}`
- Only the attachments of the session's own chat are visible
- Work does not leave the sandbox: the session cannot hand it to an agent without one (`handoff`, `dispatch`, `workflow`, `schedule --agent`, `assign`), and only an admin of the bot can switch to such an agent with `/agent`
- The working directory is shared with the host. What the agent leaves there (git hooks, scripts, project settings of a CLI) runs when you use the directory outside the sandbox, so look first. tgmux itself makes no git worktree for such a chat (`/tw`, `/g --branch`, `/repo`)
- Claude's `~/.claude.json` is copied once into the private home the first time, and the two are independent afterwards
- Linux only; requires `bwrap` and unprivileged user namespaces; if these are missing, opening a session reports an error directly, and `tgmux doctor` checks for them too
- The network is unrestricted by default. `"sandbox": {"net": false}` adds `--unshare-net` (only loopback remains, and even DNS can't be resolved); tgmux's IPC is a unix socket and is unaffected. **Most agents need network access to call model APIs and won't run without it**, so this only suits local models or tools that need no network; that is why it is left on by default, and a warning is logged at startup
- Codex inside bwrap: Codex's own sandbox (`workspace-write`) can nest, verified on Linux 5.4 with `codex sandbox` (0.163.0): the working directory is writable, the private home is made read-only by Codex, and seccomp is enabled. Nesting requires the host to allow unprivileged user namespaces one level deeper; if your host doesn't, Codex's commands will fail, in which case set that agent's `"options": {"sandbox": "danger-full-access"}` and let bwrap enforce the filesystem restrictions instead
- macOS: uses `sandbox-exec` with a generated profile (in the home directory only the working directory, the CLI state directory, and PATH tools are readable; writes are limited to the working directory, the state directory, the temp directory, and tgmux's run directory; `~/.ssh` and the like, as well as other sessions' credentials, are always blocked; `net: false` blocks outbound IP). **Only the profile text has unit tests; it has not been run on a real Mac**, and `sandbox-exec` has also been marked deprecated by Apple

```json
{ "agents": { "claude-box": { "driver": "claude-tmux", "command": ["claude"], "sandbox": true } } }
```
