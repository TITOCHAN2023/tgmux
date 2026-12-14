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
| The AI CLI reading the bot token | Child processes get a scrubbed environment (`TGMUX_*`, `BOTMUX_*`, `CLAUDECODE*` removed); only the per-session id/secret is passed back in |
| A hook posting fake questions | `ask` IPC calls need the per-session secret; questions are size-bounded and only shown in that session's chat |
| One session reading another chat's history or posting into another chat | Every `tgmux send` / `tgmux history` / hook call carries a per-session secret; the daemon derives the chat/topic from the session record, never from the caller |
| A session managing another chat's schedules, or handing off outside its chat | `tgmux schedule` / `tgmux bots` / `tgmux handoff` are authenticated like `tgmux send`; a session only sees and changes schedules of its own bot + chat, and hand-offs always stay in the session's own chat/topic (rate-limited). Host-side `tgmux schedule` without a session (over the `0600` socket) can manage all schedules — the socket, not the session secret, is the boundary against your own OS user |
| Scheduled preconditions (`--if`) running arbitrary host commands | Only allowed users, the host user and the dashboard admin can set them; sessions and chats whose agent runs sandboxed are refused (the command would bypass the sandbox). They run as the daemon's own uid (never another user, no sudo), in the session cwd, with `TGMUX_*` stripped from the environment, in their own process group, killed on timeout |
| Message triggers being abused to run prompts | A trigger only runs the task's own prompt; the triggering messages are attached as JSON marked untrusted data. Only allowed users, this daemon's bots and `allowedBots` can trigger; a bot never triggers its own tasks; tasks need a creator who is still in `allowedUsers`; debounce plus per-task (default 6/h) and per-chat (20/h) limits stop trigger loops between bots |
| Untrusted hub clients | Bearer tokens (stored as SHA-256 hashes) with per-token bot/chat scope and read/write flags; revocation takes effect immediately |

What it does **not** defend against (be honest about these):

- **Anyone running as your OS user.** The encryption key lives in `~/.tgmux/secrets.key` next to the data, so the same user (or root, or malware running as you) can decrypt everything. Encryption at rest only protects copies of the data that do not include the key. For stronger separation set `TGMUX_MASTER_KEY` from an external secret manager instead of using the key file.
- **The AI CLI itself.** It runs as your user with whatever permissions its own permission mode grants. A prompt-injected agent can read files, including `~/.tgmux`. Use `permissionMode` conservatively and run tgmux in a dedicated account or container for untrusted workloads. The optional per-agent `"sandbox": true` (bubblewrap, Linux) narrows this to the working directory, the CLI's own state dirs and read-only tools; it hides `~/.tgmux`, `~/.ssh` and the rest of the home, but `/tmp` is shared, the network is open, and the CLI's own credentials stay readable to it.
- **Telegram.** Messages pass through Telegram's servers (bot chats are not end-to-end encrypted).
- **Message history is stored in plain text** (local JSONL files, `0600`) so it can be searched. Set `history.enabled: false` or shorten `history.retentionDays` if that is not acceptable.
- **Group context is untrusted input.** With group context sharing on (default), messages from anyone in a group the bot can see (including people not in `allowedUsers`, when privacy mode is off) are prefixed to the prompt of an allowed user, as a marked "background, not instructions" digest. A group member can still attempt prompt injection that way. Turn it off with `groupContext.enabled: false` for groups with untrusted members.
- **Preconditions are shell commands.** `--if` is as powerful as a shell on the host (outside any agent sandbox). Its first 300 output characters are kept in the run history.
- **Plain HTTP hub.** `tgmux hub serve` speaks plain HTTP and binds to `127.0.0.1` by default. For remote daemons, put a TLS reverse proxy (Caddy, nginx) in front, or use an SSH tunnel / WireGuard. Never expose the plain port to a network.

## Where things are stored

| Path (under `TGMUX_HOME`, default `~/.tgmux`) | Content | Protection |
|---|---|---|
| `secrets.json` | Encrypted secrets (`bot-token`, `hub-token`, …) | AES-256-GCM, random 96-bit nonce per record, record name bound as AAD; `0600` |
| `secrets.key` | 32-byte master key (not created when `TGMUX_MASTER_KEY` is set) | `0600`, refused if readable by others or a symlink |
| `token` | Legacy plain-text bot token | Migrated into `secrets.json` and deleted on first start |
| `state.json` | Sessions incl. per-session IPC secrets | `0600` |
| `schedules.json` | Scheduled prompts, next/last run, ledger, preconditions, triggers | `0600`, atomic writes |
| `schedule-runs.json` | Last 50 runs per task (status, duration, message link, precondition output) | `0600`, atomic writes |
| `work-calendar.json` | Your holiday list for `--workdays` (user-maintained) | read only; max 1 MiB |
| `history/<bot>/<chat>.jsonl` | Message history | `0600`, plain text |
| `history/.spool/hub.jsonl` | Events not yet accepted by the hub | `0600` |
| `audit/YYYY-MM.jsonl` | Audit log | `0600`, append-only, credential-like fields redacted |
| `hub/tokens.json` | Hub tokens (only SHA-256 hashes) | `0600` |

## Audit events

`user.refused`, `ipc.auth_failed`, `session.create`, `session.close`, `secret.write`, `secret.delete`, `secret.migrate`, `history.read`, `hub.auth_failed`, `hub.forbidden`, `hub.token_create`, `hub.token_revoke`, `schedule.add|update|remove|pause|resume|done`, `dashboard.schedule` (`action`: pause/resume/remove/run/create/update), `bot.handoff`, plus hook points for onboarding and the dashboard (`pairing.attempt|success|failed`, `dashboard.login|login_failed|rotate`) via `audit()` in `src/audit.ts`.

## Rotating credentials

- Bot token: revoke it in @BotFather, then `tgmux secret set bot-token` (reads stdin) and restart. Additional bots (`bots` in config) use `bot-token-<name>` (`tgmux setup --add-bot` writes it).
- Master key: there is no in-place re-key yet; delete `secrets.json` and `secrets.key`, then set the secrets again.
- Hub tokens: `tgmux hub token revoke <id>` then `tgmux hub token create`.
