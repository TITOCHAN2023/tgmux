# Security

tgmux lets the Telegram users in `allowedUsers` run an AI coding CLI on your machine. Treat the bot like a remote shell: whoever controls an allowed Telegram account, the bot token, or your OS account controls the machine.

## Reporting a vulnerability

Please open a private security advisory on the repository (GitHub "Report a vulnerability"), or contact the maintainers privately. Do not file public issues for undisclosed vulnerabilities. We aim to acknowledge reports within 7 days.

## Threat model

What tgmux defends against:

| Threat | Defense |
|---|---|
| Strangers messaging the bot | `allowedUsers` allow-list; refusals are written to the audit log |
| A leaked copy of `~/.tgmux` (backup, rsync, support bundle) without the key | Secrets (bot token, hub token) are encrypted at rest with AES-256-GCM; see the limits below |
| Other local users | All state, secrets, history, audit logs and the IPC socket are created `0600`/`0700`; credential files that are group/world-accessible, owned by someone else, or symlinks are refused |
| Symlink / partial-write tricks on credential files | Atomic writes via a unique `O_EXCL|O_NOFOLLOW` temp file + `rename`; reads use `O_NOFOLLOW` |
| The AI CLI reading the bot token | Child processes get a scrubbed environment (`TGMUX_*`, `BOTMUX_*`, `CLAUDECODE*` removed); only the session id and short-lived tokens are passed back in (the long-lived session secret no longer, unless `ipc.secretInEnv: true`) |
| tgmux tampering with the AI CLI (hooks, user/global config, transcripts) | Default `replyMode: "send"`: tgmux writes no hooks, passes no `--settings`, installs no agy/OpenCode hook or plugin and never reads transcripts or CLI databases as the reply. It only uses per-process flags/env the CLI documents (`--append-system-prompt`, `--plugin-dir` pointing into `$TGMUX_HOME/plugins/claude`, `--session-id`, `--allowedTools 'Bash(tgmux send:*)'`…, `CLAUDE_ENV_FILE` = `$TGMUX_HOME/run/claude-env.sh`, which only prepends tgmux's bin dir to PATH). Replies arrive through the authenticated `tgmux send` IPC call. Turn ends and permission prompts are read from the tmux pane (`capture-pane`), which the user can see too. `replyMode: "observe"` keeps the older, intrusive behaviour below |
| A hook approving tool calls on the user's behalf (`observe` mode only) | The Claude `PermissionRequest` hook is a chat-acting op (turn window only); it shows the tool and its input in the session's own chat and returns the user's button choice. "Allow always" applies Claude's own `permission_suggestions` with `destination` forced to `session`, so tgmux never writes permission rules into user or project settings files. No answer in 15 minutes = deny |
| A hook posting fake questions | `ask` IPC calls need the per-session secret; questions are size-bounded and only shown in that session's chat |
| One session reading another chat's history or posting into another chat | Every `tgmux send` / `tgmux history` / hook call carries a per-session secret; the daemon derives the chat/topic from the session record, never from the caller |
| A session managing another chat's schedules, or handing off outside its chat | `tgmux schedule` / `tgmux bots` / `tgmux handoff` are authenticated like `tgmux send`; a session only sees and changes schedules of its own bot + chat, and hand-offs always stay in the session's own chat/topic (rate-limited). Host-side `tgmux schedule` without a session (over the `0600` socket) can manage all schedules — the socket, not the session secret, is the boundary against your own OS user |
| A leaked or stale session credential posting into the chat later (env dumps in logs or transcripts, a background job left running by the agent, a `ps e` / `/proc/<pid>/environ` copy) | Per-turn rotating IPC credentials, see below: chat-acting ops (`send`, `schedule`, `handoff`, `ask`) only work during a turn plus a short grace period, tokens rotate every turn (tmux) or every process (headless), and `/close` / `/restart` revoke them at once |
| An agent DMing arbitrary users | `tgmux send --dm` only reaches the session's caller (the user who started the latest turn) or a configured admin; other ids are refused and audited |
| Chat users changing who may use the bot | `/admin` is limited to `admins`; refusals are audited; the last admin cannot be removed or demoted, nobody can revoke themselves; pairing codes are only ever sent by DM |
| Scheduled preconditions (`--if`) running arbitrary host commands | Only allowed users, the host user and the dashboard admin can set them; sessions and chats whose agent runs sandboxed are refused (the command would bypass the sandbox). They run as the daemon's own uid (never another user, no sudo), in the session cwd, with `TGMUX_*` stripped from the environment, in their own process group, killed on timeout |
| Message triggers being abused to run prompts | A trigger only runs the task's own prompt; the triggering messages are attached as JSON marked untrusted data. Only allowed users, this daemon's bots and `allowedBots` can trigger; a bot never triggers its own tasks; tasks need a creator who is still in `allowedUsers`; debounce plus per-task (default 6/h) and per-chat (20/h) limits stop trigger loops between bots |
| `/g` touching the host (directories, git) | Only allowed users reach `/g`; `--dir` must be an existing directory; `--branch` needs a git repo, a branch name valid for git plus a conservative charset (no leading `-`), refuses a branch already checked out in another worktree and never overwrites an existing path. Git runs via `execFile` (no shell) with `--` separators. `/workspace` is limited to `admins` and checks that the bot really manages topics there |
| The auto-title call leaking credentials or escaping a sandbox | One-shot CLI call (`claude -p --model haiku` with no tools / MCP / session file, `codex exec`, …) with `TGMUX_*`, `BOTMUX_*`, `CLAUDECODE`, `CLAUDE_CODE_*` stripped, closed stdin, `os.tmpdir()` cwd and a timeout; skipped for sandboxed agents |
| Untrusted hub clients | Bearer tokens (stored as SHA-256 hashes) with per-token bot/chat scope and read/write flags; revocation takes effect immediately. Per-token rate limit (token bucket, default 600 requests/min, search costs 5) and a per-IP limit on failed logins (30/min), both answered with `429` + `Retry-After` and audited as `hub.rate_limited` |
| A hub client faking or reading other machines' bot roster | `POST /v1/bots` needs a write token and may only list bot ids inside the token's `bots` scope; each token replaces only its own entries; `GET /v1/bots` only returns bots inside the reader's scope and never the token id |
| Chat users or agents defining what a workflow does | Workflow definitions are host files (`workflows/*.json`, symlinks refused, max 256 KiB); chat and sessions can only run, inspect and cancel them. A session can only start or see runs in its own chat/topic; the steps run with the starter as the turn caller, under the normal per-bot `allowedUsers` |
| Anyone hijacking a schedule's identity (DMs, usage, `--dm caller`) | The run identity is claimer → `--run-as` → creator and must still be in the bot's `allowedUsers`; `--run-as` and `--chats` are host/dashboard-only; claiming needs the `claim` tier, and claiming a task whose identity is still valid needs the `manage` tier; edits need the `manage` tier (creator/claimer/admins by default). A session without a known caller may only pause/remove/done its own task (`self`). Claims are audited (`schedule.claim`) |
| One schedule fanning out to arbitrary chats | `--chats` is limited to 4 extra targets, set only from the host or dashboard, and private-chat targets must be allowed users; delivery uses the task's own bot |

What it does **not** defend against (be honest about these):

- **Anyone running as your OS user.** The encryption key lives in `~/.tgmux/secrets.key` next to the data, so the same user (or root, or malware running as you) can decrypt everything. Encryption at rest only protects copies of the data that do not include the key. For stronger separation set `TGMUX_MASTER_KEY` from an external secret manager instead of using the key file. The keychain backend (`tgmux secret backend keychain`) keeps the key off the disk, but a process running as you in your unlocked desktop session can still ask the keychain for it (libsecret has no per-application ACL); it helps against copied home directories and backups, not against local malware.
- **The AI CLI itself.** It runs as your user with whatever permissions its own permission mode grants. A prompt-injected agent can read files, including `~/.tgmux`. Use `permissionMode` conservatively and run tgmux in a dedicated account or container for untrusted workloads. The optional per-agent `"sandbox": true` (bubblewrap, Linux) narrows this to the working directory, the CLI's own state dirs and read-only tools; it hides `~/.tgmux`, `~/.ssh` and the rest of the home, but `/tmp` is shared, the network is open unless `"sandbox": {"net": false}` (which breaks agents that call a remote model API), and the CLI's own credentials stay readable to it. Codex's own sandbox was verified to work nested inside bwrap on one Linux host only. The macOS `sandbox-exec` profile is generated and unit-tested as text but has **not** been run on a real Mac; treat it as unverified.
- **Budgets are advisory accounting, not billing.** They count what the CLI reports, plus estimates from a price table you supply (tgmux ships no prices). An agent that reports no usage is not counted, a running turn is never cut off, and `/budget override` is held in memory only.
- **Telegram.** Messages pass through Telegram's servers (bot chats are not end-to-end encrypted).
- **Message history is stored in plain text** (local JSONL files, `0600`) so it can be searched. Set `history.enabled: false` or shorten `history.retentionDays` if that is not acceptable.
- **Group context is untrusted input.** With group context sharing on (default), messages from anyone in a group the bot can see (including people not in `allowedUsers`, when privacy mode is off) are prefixed to the prompt of an allowed user, as a marked "background, not instructions" digest. A group member can still attempt prompt injection that way. Turn it off with `groupContext.enabled: false` for groups with untrusted members.
- **Preconditions are shell commands.** `--if` is as powerful as a shell on the host (outside any agent sandbox). Its first 300 output characters are kept in the run history.
- **The `/g` real-group backend acts as your Telegram account.** `tgmux group login` stores a gramjs session string (encrypted, secret `tg-user-session`). That session has the full power of the account: read every chat, send as you, join and leave groups. tgmux only uses it to create a megagroup, invite this daemon's bots, promote them (change info, delete/pin messages, invite users, manage topics; never add admins) and export an invite link, but anything running as your OS user can decrypt it like any other secret (see above). It is opt-in (`group.backend: "mtproto"`/`"auto"` or `/g --real` after login), never logged or shown, and `tgmux group logout` revokes it at Telegram. Automating a user account is subject to Telegram's terms and flood limits: creating many groups quickly can get the account rate-limited or restricted, and an account can only be in a limited number of groups. tgmux reports flood waits instead of retrying. Do not log in on shared or untrusted hosts, and prefer a dedicated account if you can.
- **Hub transport.** `tgmux hub serve` binds to `127.0.0.1` by default and speaks plain HTTP unless started with `--tls-cert`/`--tls-key` (HTTPS with your PEM files; no client certificates, no automatic renewal: restart after replacing the files). For remote daemons use TLS (direct or a reverse proxy such as Caddy/nginx) or an SSH tunnel / WireGuard. Never expose the plain port to a network. Rate limiting is in memory per hub process and keyed by token id / client IP; behind a reverse proxy all failed logins share the proxy's IP.
- **The hub bot roster is self-reported.** Names, capabilities and descriptions come from the registering daemon. It is a directory for humans and agents, not an authorization source: cross-daemon messages are still governed by `allowedBots`.
- **Precondition FD 3 output goes to the model.** Whatever a `--if` command writes to file descriptor 3 (up to 8000 characters) is appended to the prompt. Do not print secrets there.
- **Quoted messages and their attachments.** When a user replies to (quotes) a message while addressing the bot, the quoted text is prefixed to the prompt and the quoted message's files are downloaded like the user's own attachments. Message triggers attach the quoted message (and download its files when the task fires) inside the untrusted data block. A user can therefore bring another person's group message into a turn, which they could already do by copy-paste.
- **Deleted messages stay.** The Telegram Bot API does not tell bots about deleted messages, so deleted messages remain in the history files and can reappear in group context digests. Edited messages are replaced by their newest version.
- **The history search index** (`history/<bot>/<chat>.fts`) contains the same text as the history file, split into character bigrams. It is a disposable cache with the same `0600` mode; deleting it is safe.

## Per-turn IPC credentials

Every `tgmux send|history|schedule|bots|handoff|hook` call and the ask hook reach the daemon over the `0600` unix socket and must name their session. On top of the long-lived per-session secret (`TGMUX_SECRET`, stored in `state.json`) the daemon mints short-lived credentials, aligned with botmux's per-turn rotating credentials:

| Agent kind | Delivery | Lifetime |
|---|---|---|
| tmux (`claude-tmux`, `codex-tmux`, `tui`) | `$TGMUX_HOME/run/turn/<session>/token`, `0600` in a `0700` dir, replaced atomically when a turn starts; the pane gets its path in `TGMUX_TURN_FILE` (sessions started before this feature find the same default path) | from turn start until turn end + grace (`ipc.turnGraceSeconds`, default 120 s); a new turn starts a new token and caps the previous one at the grace period |
| headless (`claude-stream`, `codex-app`, `acp`) | `TGMUX_TURN_TOKEN` in the process env, new for every process | while that process lives, and only while a turn is open or in grace |

Rules:

- **Chat-acting ops** (`send` incl. `--dm`, `schedule`, `handoff`, `ask`) accept a valid turn/process token, or the session secret while a turn is open or in grace (`ipc.sessionSecret: "grace"`, the default, which keeps running sessions working after an upgrade). `"never"` accepts only the per-turn credentials; `"always"` restores the old behaviour.
- **Read ops** (`hook`, `history`, `bots`) accept the session secret or the session's process token at any time: hooks such as SessionStart fire before any turn exists.
- **Process token instead of the env secret.** New launches no longer get `TGMUX_SECRET`. tmux sessions get a process token in `run/turn/<session>/session` (`0600`, rotated on every launch or re-attach, read by the client on every call); headless processes get `TGMUX_TURN_TOKEN`. A process token authorizes read ops any time and chat ops only inside the turn window. `ipc.secretInEnv: true` puts the secret back into the env for custom scripts.
- `/close` and `/restart` revoke every token of the session and delete its token dir; a process exit revokes its process token.
- **Restarts.** The daemon persists only SHA-256 hashes, expiry and turn state to `run/turn/state.json` (`0600`, inside the tmpfs-masked dir, so sandboxes cannot see it). After a restart, a turn that was in flight keeps its token and its window for at most `ipc.restartWindowMinutes` (default 30; `0` disables persistence) or until the turn ends; plain tokens never touch the disk except the session's own token files.
- **Migration / compatibility.** Sessions started before this change still have `TGMUX_SECRET` in their tmux pane env and keep working under `ipc.sessionSecret` (`grace` by default). On the next re-attach they also get the session file; after `/restart` the pane no longer has the secret. The secret itself stays in `state.json` (it identifies the session; rotating it is not needed once no process holds it).
- Every refusal is written to the audit log as `ipc.auth_failed` with a reason: `unknown_session`, `bad_secret`, `outside_turn`, `expired_token`, `turn_token_required`.
- Sandboxed agents (`"sandbox": true`) see only their own token dir: `run/turn` is masked with an empty tmpfs and the session's dir is bound read-only on top.

What this buys: a credential copied out of a turn (a transcript, a log line, a pasted `env`, a forgotten `sleep 600 && tgmux send` job) stops working shortly after the turn ends, and tokens of one turn do not survive `/restart` or `/close`. What it does not: a process running as your OS user during a turn can read the token file (or the session secret from `state.json`) and use it inside that window; the IPC socket, not the token, is the boundary against your own user. The turn window is also only as precise as turn detection: a turn starts when tgmux delivers a message (input typed directly into an attached terminal starts one when its first output is seen) and ends at the CLI's turn-end signal, which for generic TUIs is an idle period.

## Where things are stored

| Path (under `TGMUX_HOME`, default `~/.tgmux`) | Content | Protection |
|---|---|---|
| `secrets.json` | Encrypted secrets (`bot-token`, `hub-token`, …) | AES-256-GCM, random 96-bit nonce per record, record name bound as AAD; `0600` |
| `secrets.key` | 32-byte master key (not created when `TGMUX_MASTER_KEY` is set; absent with the keychain backend) | `0600`, refused if readable by others or a symlink |
| `secrets.json.rekey-backup`, `secrets.key.rekey-backup` | Only while `tgmux secret rekey` runs (or after it was cut short): old data and old key | `0600`; removed once the new key is verified |
| OS keychain item `tgmux-master-key` / `home-<hash>` | Master key with `tgmux secret backend keychain` (libsecret `secret-tool`; macOS `security`, untested) | the keychain's own protection |
| `run/turn/<session>/token` | Current per-turn IPC token of a tmux session | `0600`, dir `0700` |
| `run/turn/<session>/session` | Process token of a tmux session (hooks, read ops) | `0600`, rotated per launch |
| `run/turn/state.json` | SHA-256 hashes + expiry of turn/process tokens, for in-flight turns across daemon restarts | `0600`, hidden from sandboxes |
| `run/opencode/tgmux-ask.js` | Generated OpenCode ask plugin, loaded only via the session's `OPENCODE_CONFIG_CONTENT` (`observe` mode) | `0600` |
| `plugins/claude/` | tgmux's Claude plugin (`.claude-plugin/plugin.json`, `skills/tgmux-*/SKILL.md`), passed per process with `--plugin-dir` (`send` mode); rewritten on start | default umask; no secrets |
| `run/claude-env.sh` | `CLAUDE_ENV_FILE` for Claude's Bash tool: prepends tgmux's bin dir to PATH | `0600`; no secrets |
| `env` | `KEY=VALUE` environment for the boot service (PATH, proxy); `tgmux service install` adds missing keys | `0600`; may hold a proxy URL with credentials |
| `app/` | The code, when installed with `install.sh` | default umask; no secrets |
| `token` | Legacy plain-text bot token | Migrated into `secrets.json` and deleted on first start |
| `state.json` | Sessions incl. per-session IPC secrets; in-flight turn state (message ids, and in `send` mode which sends happened, final/reminder flags) | `0600` |
| `schedules.json` | Scheduled prompts, next/last run, ledger, preconditions, triggers | `0600`, atomic writes |
| `schedule-runs.json` | Last 50 runs per task (status, duration, message link, precondition output) | `0600`, atomic writes |
| `work-calendar.json` | Your holiday list for `--workdays` (user-maintained) | read only; max 1 MiB |
| `history/<bot>/<chat>.jsonl` | Message history (incl. `replyTo` of quoted messages; edits are newer revisions of the same key) | `0600`, plain text |
| `history/<bot>/<chat>.fts` | Full-text index of that history (bigram postings, offsets) | `0600`, rebuilt automatically when missing or stale |
| `workflows/*.json` | Workflow definitions (host-maintained) | read only by the daemon; symlinks refused; max 256 KiB |
| `workflow-runs/<runId>.json` | Workflow runs incl. node prompts and outputs (trimmed); the last 200 are kept. A legacy `workflow-runs.json` is imported once | `0600`, atomic writes |
| `history/.spool/hub.jsonl` | Events not yet accepted by the hub | `0600` |
| `audit/YYYY-MM.jsonl` | Audit log | `0600`, append-only, credential-like fields redacted |
| `groups.json` | Topics / groups created by `/g`, `/t`, `/tw` and private reply modes (chat, topic, title, creator, bound dir / worktree), private `/reply-mode` per chat | `0600`, atomic writes |
| secret `tg-user-session` (in `secrets.json`) | `/g` real-group backend: api_id, api_hash and the gramjs session of your Telegram account | encrypted like every secret |
| `hub/tokens.json` | Hub tokens (only SHA-256 hashes) | `0600` |
| `hub/bots.json` | Cross-machine bot roster (machine label, bot id/name/username/agent/capabilities, registering token id) | `0600`, atomic writes; entries dropped after 7 days without a refresh |

## Audit events

`user.refused`, `ipc.auth_failed` (with `reason`), `send.dm`, `send.dm_denied`, `send.dm_refused`, `admin.denied|users|pair|revoke|promote|demote|sessions|kill`, `secret.rekey`, `secret.backend`, `session.fork_queued`, `session.create`, `session.close`, `secret.write`, `secret.delete`, `secret.migrate`, `history.read`, `hub.auth_failed`, `hub.forbidden`, `hub.token_create`, `hub.token_revoke`, `hub.rate_limited`, `schedule.add|update|remove|pause|resume|done|claim`, `workflow.start|cancel|finish`, `chat.context_sharing`, `group.create`, `group.topic`, `group.workspace`, `group.login`, `group.logout`, `dashboard.schedule` (`action`: pause/resume/remove/run/create/update), `bot.handoff`, plus hook points for onboarding and the dashboard (`pairing.attempt|success|failed`, `dashboard.login|login_failed|logout|rotate|device_login|device_enroll`) via `audit()` in `src/audit.ts`.

## Rotating credentials

- Bot token: revoke it in @BotFather, then `tgmux secret set bot-token` (reads stdin) and restart. Additional bots (`bots` in config) use `bot-token-<name>`.
- Master key: `tgmux secret rekey` re-encrypts every secret under a new random key (stored where the old one was: key file or keychain). With `TGMUX_MASTER_KEY`, put the new value in `TGMUX_NEW_MASTER_KEY` first, run `rekey`, then switch `TGMUX_MASTER_KEY` to the new value. Backups of the old data and key are kept until the new key has been verified; if the process dies in between, the next read falls back to the backed-up key and a second `rekey` finishes. Restart the daemon afterwards (it caches the old key).
- Key location: `tgmux secret backend keychain|file` moves the master key between the `0600` key file and the OS keychain.
- Session IPC credentials: `/restart` (new process, new tokens) or `/close`. The long-lived session secret itself is not rotated; set `ipc.sessionSecret: "never"` so it no longer acts on the chat.
- Users: `/admin revoke <userId>` in Telegram (or edit `allowedUsers` and restart).
- Hub tokens: `tgmux hub token revoke <id>` then `tgmux hub token create`.
- `/g` user-account session: `tgmux group logout` (revokes it at Telegram and deletes it), or end the "tgmux" session under Telegram → Settings → Devices; then `tgmux group login` again if needed.
