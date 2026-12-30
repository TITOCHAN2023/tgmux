# Dashboard and web terminal

[← README](../../README.md)

When the daemon starts, it opens a web dashboard on `127.0.0.1:7895` where you can see the session list (name, agent, chat / topic, directory, status, attach command), interrupt turns, close sessions, view token usage by date / agent / chat / session / model, and also view the config (sensitive fields masked), whether each agent's executable can be found, and the daemon's recent logs.

The "Closed" tab lists recently closed sessions (name or last message, agent, chat / topic, close time); pressing "Resume" returns to its original chat or topic and continues the same CLI session (same as the ▶ button of `/sessions` in the chat; if there is a session in progress there, it is closed first and the chat is notified).

```bash
tgmux dashboard          # prints http://127.0.0.1:7895/?token=…, open it in a browser
```

- After you open the token link for the first time, the browser remembers the login (an HttpOnly, SameSite=Strict cookie, 30 days), and the token is stripped from the address bar.
- It only listens locally. To open it from another computer, use SSH forwarding: `ssh -L 7895:127.0.0.1:7895 <host>`; or put it behind a TLS reverse proxy and set `dashboard.publicUrl`.
- The link is equivalent to the admin password, so don't paste it into a group. If it leaks, run `tgmux dashboard rotate`.

## Listening mode and address

| Mode | Listens on | For |
|---|---|---|
| Local (default) | `127.0.0.1:<port>` | You forward it yourself (Cloudflare Tunnel, reverse proxy, SSH). tgmux does not manage the tunnel |
| Public | `0.0.0.0:<port>` | A machine that is reached directly |

```
/dash local [port]
/dash public [port]
/dash url dash.example.com      # optional: what links are built from (domain: https; ip:port: http)
/dash url off
/dash url                       # show mode and address, test again
```

On the host: `tgmux dashboard local|public|url …`. Changes apply at once, without restarting the daemon.

Links (`/term`, `/dash`) use the custom address if there is one. Otherwise local mode gives `127.0.0.1`, and public mode gives the public IP if the host can reach the dashboard through it, else the LAN IP. When the network interface only has a private address, the public IP is looked up at `https://1.1.1.1/cdn-cgi/trace`.

After each change tgmux opens the address itself and says whether it reached this dashboard, a login page in front of it, some other server, or nothing. The test runs on the host, so a cloud firewall may still block others. For a proxy, enable WebSocket. Public mode without TLS is plain http: the token and the terminal can be read on the way.

## Mini App and roles

With an https `dashboard.publicUrl`, Telegram users can log in through a Mini App: `/dash` in a private chat answers with a button that opens the dashboard.

| Role | How | Can |
|---|---|---|
| owner | Token link from `tgmux dashboard`, or [code and device key](#log-in-with-code-and-device-key) | Everything, including the [host terminal](#host-terminal), adding bots, and [what only the host decides](security.md) |
| admin | Mini App login by a user in `admins`, global or of the bot it was opened from | Management. An admin of single bots only changes those bots |
| viewer | Mini App login by an allowed user, only with `dashboard.miniApp.viewers: true` | Read-only pages |

```json
"dashboard": {
  "publicUrl": "https://dash.example.com",
  "miniApp": { "enabled": true, "viewers": false, "maxAgeSeconds": 3600, "menuButton": true }
}
```

Removing someone from `admins` or `allowedUsers` takes effect on their next request. "Log out" ends the session for good, copies of the cookie and terminal links made in it included. `tgmux dashboard rotate` logs everyone out. API and security details: [docs/dashboard-api.md](../dashboard-api.md).

## Log in with code and device key

For when no terminal is at hand to run `tgmux dashboard`: the login page takes a 6-digit code from an authenticator app **and** a device key (passkey) of an enrolled phone or computer. Both are needed every time. The login gives the same rights as the token link.

It is off until you set it up in a terminal of the host (SSH or local). The bot, the dashboard and commands run inside a bot session cannot.

1. The dashboard needs an https domain: `tgmux dashboard url dash.example.com`. Device keys do not work with an IP address or plain http; `http://localhost:<port>` works on the host itself or through an SSH tunnel to the same port.
2. `tgmux dashboard otp setup` shows a secret, once. Add it to the authenticator app and type the code it shows.
3. The command then prints a link that is valid for 10 minutes and works once. Check that it starts with your own address, open it on the device and create the key.
4. The device and the terminal show the same number. Type `y`.

| Command (on the host) | Effect |
|---|---|
| `tgmux dashboard otp` | Is it on, for which address, is it locked |
| `tgmux dashboard otp add [name]` | Enrol another device |
| `tgmux dashboard otp devices` | List the devices |
| `tgmux dashboard otp remove <id>` | Remove one; browsers logged in with it are logged out |
| `tgmux dashboard otp off` | Delete the secret and all devices; browsers logged in this way are logged out |

- Every login, every lockout and every device added or removed is reported to the global admins in Telegram and written to the audit log.
- 5 failures block an address for 10 minutes. 20 failures from anywhere lock this login for everybody, for 5 minutes at first and up to an hour if it goes on. The token link keeps working.
- The keys belong to the address they were made for. After changing `dashboard.publicUrl`, run `off` and `setup` again.
- The form is not shown in the Telegram Mini App.

Lost phone, threat model: [Security](security.md#login-with-code-and-device-key).

## Pages

Overview, workbench, sessions, closed sessions, terminal, monitor room, history, usage and insights, schedules, workflows, groups and group creation, roles, agents, bot settings, connectors (webhooks / trigger API), hooks, skills and customization (prompt and skill overrides), plugins, model proxy, decisions, whiteboards, task assignment, message listeners, people, hub, feedback, monitoring and logs, settings, system. Each feature page explains itself; the topic pages of this guide cover what they do.

- **System**: the version, checking for updates, updating when idle, the daily automatic update, restarting tgmux, and the switches of the decision board, whiteboards and feedback buttons. The same switches are on each feature's own page.
- **Sessions**: rename a session, or start one in a chat that has none open.
- Chats are chosen by name. Only chats tgmux has seen are listed; the last choice takes an ID.
- **Assign tasks**: write a task and get a suggested bot, by `description` and `capabilities` (Bot settings) and by who is free. It is a fixed rule, no model call.
- **Message listeners**: start a bot when a message with certain words appears in a chat (the same tasks as `tgmux schedule add --on-message`).
- **People**: users, admins, guests, access requests and blocks in one place.
- **Agents**: edit an agent's command, models, environment, sandbox and model proxy, or copy it under a new name. Only the owner (signed in with the link from `tgmux dashboard`) can, because the command runs on the host.
- **Monitoring** and **usage** have trend charts; host load is sampled once a minute and kept for 24 hours.
- The hub appears in the menu once it is set up in `config.json`.

## Host terminal

A shell on the host with the permissions of the daemon's user, for troubleshooting and repairs. It runs any command, so it is locked three times:

1. **Owner login only.** Only an owner (the link from `tgmux dashboard`, or code and device key) has the Terminal page. The dashboard opened in Telegram does not.
2. **Off by default, turned on at the host.** `tgmux dashboard shell on <Telegram id>`, typed in a terminal of the host (SSH or local), registers a global admin (`admins` in `config.json`) who can confirm it. The bot, the dashboard and commands run inside a bot session cannot.
3. **Confirmed each time.** "Ask to unlock" shows a number and sends a card with the asking address and browser to every registered admin. One of them presses the same number within 3 minutes. A wrong number refuses the request.

An unlock counts for that browser session only. It ends after 15 minutes without input, after 2 hours, on logout, with "Lock", and when the daemon restarts. Locking keeps the shells and what runs in them; unlock again to get back.

| Command | Effect |
|---|---|
| `/dash shell` | Are you registered? |
| `/dash shell lock` | Lock every browser now (also a button on the card) |
| `/dash shell off` | Turn it off for everyone and end all shells |
| `tgmux dashboard shell` | On the host: show, `on <id>`, `lock`, `off` |

Requests, confirmations, refusals, locks and opened or ended shells are in the [audit log](security.md). What is typed is not recorded, because it may contain passwords. If a card arrives that nobody asked for, somebody has the token link: refuse it and run `tgmux dashboard rotate`.

Somebody who stops being a global admin loses the registration. If Telegram is unreachable the terminal cannot be unlocked; use SSH.

The lock protects this page only. Whoever has the token link can still change agent commands and type into the writable terminals of sessions, so treat the link like an SSH key.

## Web terminal

Tmux agents (`claude`, `codex`, `agy`, `opencode`, etc., whose driver is `claude-tmux`, `codex-tmux`, or `tui`) all have a web terminal.

| | Read-only | Writable |
|---|---|---|
| How to open | "Read-only terminal" in the dashboard's session list | "Writable terminal" in the dashboard, or send `/term` in the chat |
| Credential | Dashboard login cookie | A per-session link credential, expiring after 60 minutes by default |
| What you can do | View the live screen | Type, press keys (Esc, Tab, arrow keys, Ctrl+C…), paste multi-line text |

The terminal is dark by default. The button in its top right corner switches to light; the choice is kept in the browser.

The writable link's credential sits after the `#` in the URL, so the browser doesn't send it to the server, and it is also removed from the address bar after the page loads. Anyone who gets a writable link can operate that session, so don't forward it. The screen is captured with `tmux capture-pane` and sent over WebSocket; the front end is plain HTML and loads nothing from an external CDN. Opening several terminal windows for the same session shares a single capture loop (every 400 ms, stopped when nobody is watching); the first send is the full screen, after that only changed rows are sent (when scrolling, "shift up N rows + new rows"), a full screen is resent every 15 seconds, and the front end automatically requests a full screen when it gets out of sync.
