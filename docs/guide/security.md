# Security

[← README](../../README.md)

The bot runs commands on your machine, so it is equivalent to a remote shell. Full threat model, storage locations and how to report a vulnerability: [SECURITY.md](../../SECURITY.md).

## Basics

Who may do what, on one page: [Permissions](permissions.md).

- Set `allowedUsers` (pairing does it for you) and keep it short. An empty list denies everyone.
- Use `permissionMode: bypassPermissions` only in isolated environments.
- The dashboard token (`~/.tgmux/dashboard-token`, mode 600) and writable terminal links are admin credentials. Do not paste them into groups; rotate with `tgmux dashboard rotate`.
- The dashboard's [host terminal](dashboard.md#host-terminal) is off by default, for the owner login only, and every use is confirmed in Telegram.
- **What only the host decides.** Settings that give somebody power (`allowedUsers`, `admins`, `permissionMode`, `extraArgs`, `schedule.permissions`, the dashboard's address and logins, open private chats, default on-call groups, assistant mode, the decision board, command hooks, schedule preconditions, API tokens and webhooks, skills and plugins to install) can be changed with the owner login (token link, or code and device key) or in `config.json`, not from the dashboard opened in Telegram. Global admins can still add people with `/admin`; the admins of a single bot only change that bot's lists, and in the dashboard only that bot's sessions, chats, schedules and settings. The token link, `tgmux dashboard shell on`, `tgmux dashboard otp`, `tgmux pair`, `tgmux api token add`, `tgmux webhook add` and [other host commands](permissions.md#commands-on-the-host) are refused inside bot sessions. In a chat whose agent has no sandbox, `/schedule` can still set a precondition: that person can already have the agent run commands.
- That refusal stops an agent from doing it on request. An agent without a sandbox runs as the same system account and can read the files anyway: if others administer a bot, run it under its own system account. A sandboxed default agent is not enough, because an admin of the bot can switch to another one with `/agent`; `assistantMode` sandboxes them all.
- For an extra filesystem boundary, run agents in the [file sandbox](agents.md#file-sandbox-optional).

## Secrets

- **Encrypted storage of sensitive data**: the bot token and hub token are stored in `~/.tgmux/secrets.json`, encrypted with AES-256-GCM (a random nonce per entry). The key is in `~/.tgmux/secrets.key` (generated on first use, permissions 600); you can instead use the environment variable `TGMUX_MASTER_KEY`, or put it in the system keychain (see below). A legacy plaintext `~/.tgmux/token` is moved into the encrypted file and deleted automatically at startup.
  - The key file and the data live on the same machine: this prevents leaks of backed-up or copied-out data, but it **cannot stop** programs running under the same system account (including the AI CLI itself). When stronger isolation is needed, keep `TGMUX_MASTER_KEY` in a separate secret-management tool.
  - Credential files whose permissions are not 600, whose owner is not you, or that are symlinks are always refused.
- **Managing sensitive data**: `tgmux secret list`, `tgmux secret set bot-token` (reads from stdin), `tgmux secret rm <name>`. No command is provided to print plaintext.
- **Master key rotation**: `tgmux secret rekey` re-encrypts all sensitive data with a new key. It first makes backups (`secrets.json.rekey-backup`, `secrets.key.rekey-backup`, permissions 600), and deletes them only after the write is verified; on failure midway it restores them, and on a power loss midway the next read automatically uses the old key from the backup, after which running `rekey` once more completes the job. If you use `TGMUX_MASTER_KEY`, put the new value in `TGMUX_NEW_MASTER_KEY` before running it, and after success replace `TGMUX_MASTER_KEY` with the new value. Run `tgmux restart` when done.
- **System keychain**: `tgmux secret backend keychain` moves the master key into the system keychain (on Linux via libsecret's `secret-tool`, on macOS via `security`) and deletes `secrets.key`; `tgmux secret backend file` moves it back to a file; `tgmux secret backend` shows the current location. The keychain usually needs an unlocked desktop session (D-Bus), so headless hosts or systemd services may not be able to read it. The macOS part has not been tested on real hardware yet.

## Per-turn IPC credentials

- **Per-turn IPC credential**: at the start of each turn the daemon generates a new short-lived credential. tmux-based agents read it from `~/.tgmux/run/turn/<session>/token` (permissions 600, inside the sandbox you can see only your own), and headless agents get it from the environment variable `TGMUX_TURN_TOKEN` (one per process). `tgmux send`, `schedule`, `handoff`, `peers` / `ask` / `assign`, and question forwarding are valid only while a turn is in progress and during the grace period after it ends (default 120 seconds); `/close` and `/restart` revoke it immediately. The secret of an old session still works during a turn (`ipc.sessionSecret`); set it to `never` to accept only per-turn credentials. A background program that tries to send a message after the turn ends is rejected and recorded in the audit log.
- **No long-lived secret in the CLI environment anymore**: newly started CLIs have no `TGMUX_SECRET` in their environment variables. Hooks of tmux-based agents and read-only commands outside a turn (`tgmux history`, `bots`) use the process credential in `~/.tgmux/run/turn/<session>/session` instead (a new one on every start / reattach, revoked by `/close` and `/restart`); headless uses `TGMUX_TURN_TOKEN`. The process credential can be read at any time, but actions on the chat are still valid only during a turn and the grace period. The daemon stores only the SHA-256 hashes and expiry times of these credentials (`~/.tgmux/run/turn/state.json`, permissions 600, invisible inside the sandbox), so a turn in progress can still `tgmux send` when the daemon restarts (up to `ipc.restartWindowMinutes`). **Compatibility**: tmux sessions that were already running before the upgrade still have the old secret in their environment and keep working as before (per `ipc.sessionSecret`); after `/restart` they switch to the new approach. If you need the old behavior (for example your own script reads `TGMUX_SECRET`), set `ipc.secretInEnv: true`.
- Child processes cannot get the bot token; `tgmux send` and `tgmux history` must carry the session's own credential and can only access their own chat.

## Login with code and device key

Optional, off by default ([setup](dashboard.md#log-in-with-code-and-device-key)). It gives the rights of the token link, so it is as strong as its weakest part:

| Somebody has | Gets in? |
|---|---|
| the public address | No. Failures are limited per address and over all addresses. They can keep this login locked, though; the token link still works |
| the code, or its secret | No, the device key is missing |
| the unlocked device, without the authenticator app | No. If the app is on the same phone, that phone and its screen lock are both factors |
| a fake login page | No. The browser only signs for the real address, and a code works once |
| a bot admin's account, or an agent asked to do it | No. Setup and new devices need a terminal of the host. A global admin can change the public address, which turns this login off |
| a program running as the same system account | Yes. It can read and change the files of tgmux, like everything else there |
| the cookie of a logged-in browser | Yes, until that browser logs out, the device is removed, or `rotate`. Adding a device is not possible with it, but an owner can create other access, such as API tokens |

- Many phones and password managers sync passkeys through an account (iCloud Keychain, Google Password Manager). Whoever gets into that account may get the key. The terminal says so when a new key is of this kind; a security key or a computer's own key is not synced.
- The secret of the codes is in the encrypted store (`dashboard-otp`), public keys and counters in `~/.tgmux/dashboard-login/` (mode 600, invisible inside the sandbox).

**Phone lost or stolen:** on the host, run `tgmux dashboard otp off`, then `setup` with the new phone. That deletes the old secret and keys and ends the sessions made with them. If the phone may have been unlocked, also run `tgmux dashboard rotate` and look through API tokens, webhooks and agents. Without access to the host nobody can turn it off or add a device; there are no recovery codes. The token link and SSH stay the way in.

## Audit log

- **Audit log**: `~/.tgmux/audit/YYYY-MM.jsonl` records events such as rejected users, IPC authentication failures, session creation / closing, sensitive-data writes, history reads, and hub authentication failures, with token-type fields masked automatically.

## Other

- **Proactive DMs**: `tgmux send --dm caller 'content'` (or `--dm <userId>`) can DM only the initiator of this turn or an admin. If the recipient has never messaged the bot privately, Telegram refuses (403), and the command reports "ask them to send /start to the bot first" rather than falling back to posting in the group.
- **`/g` real-group mode**: optional; it creates groups using your own Telegram account, the session has the account's full permissions and is stored only encrypted on the local machine; there are Telegram rate limits and account risks, see [Groups → Real group mode](groups.md#real-group-mode-optional-uses-your-own-account).
