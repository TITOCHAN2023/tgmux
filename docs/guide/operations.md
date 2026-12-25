# Operations

[← README](../../README.md)

Installing, setting up, running, updating and removing tgmux.

## Install

### Installer (recommended)

```bash
curl -fsSL https://raw.githubusercontent.com/TITOCHAN2023/tgmux/main/install.sh | bash
```

What it does, step by step:

1. Checks Node.js 20+, npm and git (prints how to get Node with nvm or your package manager if it is missing; it never installs system packages itself) and warns when tmux is missing.
2. Clones the repository into `~/.tgmux/app`, or updates it with `git pull` when it is already there.
3. Runs `npm ci` and builds `dist/`, then drops the optional MTProto package `telegram` unless asked for (see below). `@napi-rs/canvas` (PNG screenshots) stays.
4. Links `~/.local/bin/tgmux` and tells you if `~/.local/bin` is not on your `PATH`.
5. Runs `tgmux setup` when there is a terminal to ask questions on (this also works when piped from curl), otherwise prints the next command. If tgmux was already set up, it keeps your settings and restarts a running daemon instead.

Running it again is safe: it updates the code and keeps everything in `~/.tgmux`.

Options and variables (pass options after `bash -s --`, e.g. `curl … | bash -s -- --no-setup`):

| Option / variable | Effect |
|---|---|
| `--no-setup` | Install only; run `tgmux setup` yourself later |
| `--with-mtproto` (alias `--with-optional`) | Also keep `telegram` (gramjs, for `/g` real groups). Kept anyway when it is already installed |
| `--no-screenshots` | Drop `@napi-rs/canvas`: terminal screenshots are sent as text. By default it is kept and screenshots are PNG; `tgmux doctor` warns when it is missing and prints the one-line fix |
| `--uninstall` | Remove tgmux (see [Uninstall](#uninstall)) |
| `TGMUX_HOME` | Data directory (default `~/.tgmux`) |
| `TGMUX_DIR` | Code directory (default `$TGMUX_HOME/app`) |
| `TGMUX_REF` | Branch, tag or commit (default `main`) |
| `TGMUX_REPO` | Git URL to clone (default `https://github.com/TITOCHAN2023/tgmux.git`; a local path or `file://` URL works for testing) |
| `TGMUX_BIN_DIR` | Where to link the command (default `~/.local/bin`) |
| `HTTPS_PROXY` | Used by git, npm and, through `~/.tgmux/env`, by the daemon |

### Manual install

```bash
git clone https://github.com/TITOCHAN2023/tgmux ~/.tgmux/app && cd ~/.tgmux/app
npm ci && npm run build
ln -s ~/.tgmux/app/bin/tgmux ~/.local/bin/tgmux
tgmux setup
```

`npm install -g github:TITOCHAN2023/tgmux` is wired up (`prepare` builds `dist/`, `files` lists what ships), but global git installs are unreliable with npm 10 and 11, which can leave a link to a deleted temp directory. Prefer the installer or the manual steps.

## Setup

`tgmux setup` walks through:

1. **Language** (English, Traditional Chinese, or auto per Telegram user).
2. **Bot token**: how to create a bot with `/newbot` in @BotFather; paste the token (hidden as you type). It is checked with `getMe` (through `HTTPS_PROXY` / `TGMUX_PROXY`) and stored encrypted in `~/.tgmux` with mode 600. Never put it in a repository.
3. **Default agent**: lists the agents and marks which CLIs are on your `PATH`.
4. **Default working directory** and **permission mode** (`default`, `acceptEdits`, `plan`, `bypassPermissions`).
5. **Pairing**: a one-time code when the allow-list is empty (valid for 10 minutes).
6. Optional: a `/g --topic` workspace group, more bots.
7. **Boot service**: installs `tgmux service install` (default yes) and writes `~/.tgmux/env`.
8. **Start**: starts the daemon, then prints the pairing line: `👉 … send this to @your_bot: /pair ABCD-EFGH`.

Send the `/pair` message to your bot from your own account. You join `allowedUsers` and, as the first person, `admins`. To add someone later, run `tgmux pair` (or `/admin pair` in chat) and have them send the new code. More on pairing: [Commands → Pairing](commands.md#pairing).

Running `tgmux setup` again asks first whether to keep the bot, add another one, or change its token. Pasting the token of a different bot does not replace the current one: setup says how many groups would go silent and offers to add it as another bot. A new token of the same bot is simply stored.

For groups, turn privacy mode off with `/setprivacy` in @BotFather so the bot sees messages that do not @ it. See [Groups](groups.md).

### Scripted setup

```bash
echo "$BOT_TOKEN" | tgmux setup --non-interactive --token-stdin \
  --agent claude --cwd ~/projects/app --permission-mode acceptEdits \
  --allowed-users 123456789 --service --start
```

The token can also come from `TGMUX_BOT_TOKEN`. `--service` installs the boot service, `--start` starts the daemon, `--no-pair` skips the pairing code. `tgmux setup --help` lists every flag, including `--add-bot` and `--workspace-chat`. A token of a different bot than the current one is refused unless you add `--replace-bot`; `tgmux secret set bot-token` does the same with `--replace`.

## Run

```bash
tgmux start -d           # run in the background; log: ~/.tgmux/logs/tgmux.log
tgmux status             # daemon state, keep-alive method, sessions (--json: machine-readable, includes busy)
tgmux logs [-f] [-n 50]  # show the log (-f follows)
tgmux stop | restart     # wait up to 60 s for running turns; --force does not wait
tgmux start              # run in the foreground
tgmux start --console    # no Telegram; simulate a chat in the terminal
tgmux list               # list sessions
tgmux attach <id prefix> # enter a tmux session (Ctrl-b d to leave)
tgmux dashboard          # print the dashboard login link (the first line is just the link)
tgmux dashboard rotate   # new token; old links, logged-in browsers and terminal links stop working
```

## Boot service

```bash
tgmux service install            # systemd user unit if available, else one crontab line
tgmux service install --dry-run  # print what would be written
tgmux service uninstall
```

- **systemd**: writes `~/.config/systemd/user/tgmux.service` (`Restart=on-failure`). Once enabled, `tgmux start/stop/restart` go through `systemctl --user`. To keep it running after you log out of a server, run `sudo loginctl enable-linger $USER` once.
- **cron**: runs `scripts/run.sh` every 5 minutes and starts the daemon if it is not running. After `tgmux stop`, cron leaves it stopped until you run `tgmux start`.
- **`~/.tgmux/env`**: both read this file (`KEY=VALUE`, one per line, mode 600). `tgmux service install` adds the current `PATH` (so the service finds node, claude and other CLIs) and proxy variables (`TGMUX_PROXY`, `HTTPS_PROXY`, `https_proxy`, `ALL_PROXY`, `NO_PROXY`) when they are set and not already in the file. Existing lines are never changed; edit the file when your `PATH` or proxy changes, then `tgmux restart`.
- With a non-default `TGMUX_HOME`, the unit name carries a hash, so several instances can run side by side.

## Doctor

`tgmux doctor` checks the Node version, tmux, each agent's executable and `--version`, whether a token exists (it is not printed), whether Telegram is reachable through the proxy, the socket path length, file permissions in `~/.tgmux`, the systemd / cron state, privacy mode of each bot, the `/g` workspace, and the sandbox tools. Each failure comes with a fix. `--offline` skips network checks.

## Update

```bash
tgmux update            # alias: tgmux upgrade
tgmux update --check    # only check whether the checkout is behind
tgmux update --dry-run  # print the steps
```

For a git checkout (the installer's `~/.tgmux/app`), `tgmux update`:

1. waits for running turns to finish (up to 60 s, like `tgmux restart`; `--force` skips this),
2. runs `git pull --ff-only`, `npm ci` and `npm run build`, then removes `telegram` unless it was installed or `--with-mtproto` is given (`--no-screenshots` also removes `@napi-rs/canvas`),
3. restarts the daemon if it was running (waiting again for turns that started during the build).

If a step fails, the daemon keeps running the old version. Running the installer again does the same (without the initial wait).

### Silent update

```bash
tgmux update --when-idle             # build now, swap in once nobody is using tgmux
tgmux update --when-idle --idle 30m  # how long everything has to be quiet (default 10m)
tgmux update --when-idle --ref main  # a local commit or branch instead of the upstream one
tgmux update --status                # waiting / updated / rolled back
tgmux update --cancel
tgmux update --auto on               # check once a day (off by default)
```

With `--auto on` (`update.auto` in `config.json`) the daemon fetches the upstream branch once a day and, if there is something new, does the same as `--when-idle`. It runs whatever that branch contains, so use it only for a repository you trust. A version that was rolled back is not tried again. Local commits that are not pushed yet count as up to date; if the branches have diverged, the log says so and nothing is installed.

The new version is built in `~/.tgmux/update/stage`; the running copy is not touched. A background worker then waits until no session has a turn or a background task running and none was active for `--idle`, swaps the version in and restarts the daemon. A daemon that is only gone for a moment (a restart or a crash) is waited for; one stopped with `tgmux stop` is updated after 2 minutes and stays stopped. If the daemon does not come back, the previous version is restored (`dist.prev`). No chat message is sent; the log is `~/.tgmux/logs/update.log`. The worker gives up after 7 days and does not survive a reboot: run the command again. Git checkouts only.

## Restarts do not interrupt turns

- Sessions survive a daemon restart: headless (stream-json) sessions continue with `--resume`, tmux sessions re-attach to the tmux session that is still running. A systemd unit written by an older version kills the tmux sessions with the daemon; `tgmux doctor` tells you, and `tgmux service install` rewrites it.
- In the default `send` reply mode nothing depends on transcripts; see [Reply modes → Restarts](reply-modes.md#restarts). The points below describe `observe` mode.
- On SIGTERM the daemon flushes pending edits and stores the turn in progress (reply message or draft id, start time, position in Claude's transcript) in `state.json`.
- After a restart, Claude tmux sessions reattach to the same reply message (or draft) and re-read the transcript from the start of the turn (nothing missed, nothing duplicated); elapsed time counts from the original start. If Claude finished while the daemon was down and the Stop hook could not be delivered, the turn is closed from the transcript's end-of-turn records (`stop_hook_summary` / `turn_duration`) or from screen idleness.
- Codex (tmux) and the other tmux TUIs keep the open turn too, bound to the same reply: Codex replays the turn's items from `thread/resume` (and keeps following it if it still runs, or ends it as recorded); agy / OpenCode re-read their transcript / database from the turn's start; screen-scraped TUIs only pick up lines that appear after the reattach. A turn whose pane is gone is marked "interrupted". Terminal-less agents exit with the daemon, so their reply is marked interrupted on shutdown.
- Codex, first turn of a new conversation: Codex saves nothing resumable until that turn completes, so `thread/resume` fails after a restart. If the app-server in tmux still has the thread loaded, tgmux rejoins it (a metadata-only resume, or it polls `thread/read` until the turn ends and then subscribes); if the app-server is gone too, a new conversation starts and the open reply ends with an error that says so; use `/retry`. This applies in both reply modes.
- `tgmux stop` / `tgmux restart` / `tgmux update` warn and wait (up to 60 seconds) while a turn runs; `--force` does not wait. Check `busy` first with `tgmux status --json`.

## Files

| Path | Content |
|---|---|
| `~/.tgmux/config.json` | Settings ([Configuration](configuration.md)) |
| `~/.tgmux/secrets.json`, `secrets.key` | Encrypted secrets and their key ([Security](security.md)) |
| `~/.tgmux/env` | Environment for the boot service |
| `~/.tgmux/state.json` | Sessions and per-chat settings |
| `~/.tgmux/logs/tgmux.log` | Daemon log (rotated at 10 MB) |
| `~/.tgmux/history/`, `usage/`, `audit/` | Message history, usage ledger, audit log |
| `~/.tgmux/app` | Code installed by `install.sh` |

All files are mode 600 and directories 700. Full list: [SECURITY.md](../../SECURITY.md).

## Uninstall

```bash
curl -fsSL https://raw.githubusercontent.com/TITOCHAN2023/tgmux/main/install.sh | bash -s -- --uninstall
```

This stops the daemon, removes the boot service, the `~/.local/bin/tgmux` link and `~/.tgmux/app`. Settings, secrets and history stay in `~/.tgmux`; delete that directory too to remove everything. For a manual install: `tgmux stop && tgmux service uninstall`, then delete the checkout and the link.
