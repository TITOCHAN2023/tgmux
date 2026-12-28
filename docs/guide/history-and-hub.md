# Message history and the central hub

[← README](../../README.md)

## Message history

The Telegram Bot API cannot read chat history, so tgmux stores its own: incoming user messages, messages the bot sends (for streamed replies the final text is recorded once finalized), and file paths, stored per chat and topic in `~/.tgmux/history/` (JSONL, permissions 600). Messages in a group that do not @ the bot are also saved as context (privacy mode must be turned off to receive them); private messages from unauthorized users are not stored.

Inside a session, the CLI can query like this:

```bash
tgmux history                          # The most recent 50 messages in the current topic
tgmux history --scope session          # Only messages during this session
tgmux history --scope chat --since 2h  # The whole chat, last two hours
tgmux history --query deploy --limit 20 --json
tgmux history --scope chat --query '"build failed" prod'   # All terms must appear; quoted text is a whole phrase
tgmux history --scope chat --reply-to 1234                  # Messages that replied to (quoted) message 1234
```

- **Full-text search**: `--query` is split on whitespace into several terms, all of which must appear (case-insensitive, in any order), and `"…"` is a whole phrase; it matches text, sender, attachment names, and the content of quoted messages. Next to each chat there is an index file `<chat>.fts` (a character-bigram inverted index, so two-character Chinese words can be found), updated incrementally and rebuilt automatically if broken or deleted; it is only a cache, and candidate results are finally checked once more against the original records.
- **Quotes**: each record notes which message it replied to (quoted) (number, author, content snippet, attachments), and `tgmux history` shows it as "↪ reply to msg N". The bot's own replies also record which message they replied to.
- **Edits**: when a user edits a message, the record is changed to the edited content (same key, newer version). Telegram does not notify about message deletion, so deleted messages remain in the records.
- **Why not SQLite**: Node 20 has no built-in SQLite, so using it would mean spawning an external `sqlite3` / `python3` process on every write, while records are written on the synchronous path of receiving messages; whether FTS5 is compiled in also varies by system, and the trigram tokenizer cannot find two-character Chinese words. So JSONL is kept (directly `grep`-able, one bad line does not affect the others), plus a disposable index file. The storage interface `HistoryBackend` is still abstract, so a SQLite backend can be added once Node 22's `node:sqlite` is widespread.

`--since` / `--until` accept ISO times or relative times such as `30m`, `2h`, `7d`. Retention can be set in config.json:

```json
"history": { "enabled": true, "retentionDays": 180, "maxPerChat": 50000 }
```

## Central hub

One machine runs the hub, and the tgmux daemons on other machines push messages to it and also read from it:

```bash
# hub machine
tgmux hub serve --port 8787                       # Binds only to 127.0.0.1 by default
tgmux hub serve --host 0.0.0.0 --tls-cert cert.pem --tls-key key.pem --rate 300
tgmux hub token create --name laptop              # The token is shown only once
tgmux hub token create --name ci --bot 123456 --chat -100123 --read-only
tgmux hub token list
tgmux hub token revoke <id>
```

```jsonc
// config.json on the daemon machine
"hub": { "url": "https://hub.example.com", "tokenFile": "~/.tgmux/hub.token" }
// Instead of tokenFile you can also use: tgmux secret set hub-token, or the environment variable TGMUX_HUB_TOKEN
```

- The daemon always keeps a local record; before pushing it writes to a local spool, retries with backoff when the hub is unreachable, and resumes pushing after a restart, so no data is lost. An event the hub refuses for good (outside the token's scope, malformed) is moved to `<spool>.rejected` with a warning, so it does not hold up the others. When the hub cannot be read, it reads locally instead; while events are still waiting to be pushed, reads add them from the local record.
- When Telegram reports that another process polls the same bot (409), the daemon logs it and tries again (after 3 s, then up to every 30 s) instead of going silent. A refused bot token (401) is not retried.
- API: `POST /v1/events` (batched, idempotent by message key), `GET /v1/history`, `GET /v1/search`, `GET /healthz`. Authentication uses `Authorization: Bearer <token>`, and the hub stores only the SHA-256 of the token. Each token can be restricted by bot, chat, and read/write permission.
- The API also has `GET /v1/search?q=…` (full-text search, same rules as above) or `?reply_to=<message number>`, and `GET /v1/history` also accepts `reply_to`; the `replyTo` field in records is stored as is. `GET|POST /v1/bots` is the cross-machine bot roster (see [Multi-bot](multi-bot.md#bots-on-other-machines-hub-roster)).
- **TLS**: `tgmux hub serve --tls-cert cert.pem --tls-key key.pem` serves HTTPS directly (the PEM files are re-read when they change, so renewing a certificate needs no restart). You can also still put a TLS reverse proxy (Caddy, nginx) in front, or go through an SSH tunnel / WireGuard; do not expose the plaintext port directly to the network.
- **Rate limiting**: each token may make at most `--rate` requests per minute (default 600, `0` turns it off; `--rate-burst` is how many can be made back to back), with a search counting as 5; a source IP with failed authentication gets at most 30 attempts per minute. When exceeded, it returns `429` with a `Retry-After` header, the daemon waits accordingly when pushing, and the event is recorded in the hub's audit log (`hub.rate_limited`).
- **Several hub processes**: by default the rate-limit buckets, node last-seen, primary/standby leases and the bot roster live in small locked files under the data directory (`state/`, `bots.json`), so several `tgmux hub serve` processes on the same `--data` (for example behind one load balancer) share one per-token budget. Across machines this needs a shared file system with atomic `O_EXCL` create and rename (NFSv3+); otherwise run one hub. `--memory-state` keeps that state per process.

### Credential hot reload

A running hub re-reads `tokens.json`, the certificate files and the revocation list within 2 seconds of a change, and `kill -HUP <hub pid>` forces it. `tgmux hub token revoke` and `tgmux hub cert revoke` therefore take effect at once. On the daemon side the token in `hub.tokenFile` and the client certificate in `hub.tls` are read again when they change, so rotating a node credential is: create the new one, replace the file on the node, revoke the old one. No restarts.

### Mutual TLS (optional)

```bash
# hub machine (needs openssl)
tgmux hub cert init --san hub.example.com --san 10.0.0.5   # private CA + hub server certificate in <data>/pki
tgmux hub serve --mtls --host 0.0.0.0                      # HTTPS; clients must present a certificate from that CA
tgmux hub cert issue laptop --out ./laptop-cert            # laptop.key, laptop.crt, ca.crt for that node
tgmux hub cert list
tgmux hub cert revoke laptop                               # or a serial number
tgmux hub cert renew-server --san hub.example.com          # new server certificate, picked up live
```

```jsonc
// config.json on the node
"hub": { "url": "https://hub.example.com:8787", "tokenFile": "~/.tgmux/hub.token",
         "tls": { "ca": "~/.tgmux/hub/ca.crt", "cert": "~/.tgmux/hub/laptop.crt", "key": "~/.tgmux/hub/laptop.key" } }
```

The bearer token is still required: the certificate proves the machine, the token decides what it may read and write. The CA key stays in `<data>/pki` (mode 600); client keys are written only to `--out`. Revocation is a serial list in `<data>/pki/index.json` that the hub checks on every request (no CRL to distribute: the hub is the only party that checks these certificates). `hub.tls.ca` alone (no `cert`/`key`) is also useful: plain TLS with a private CA.

Without openssl, make the files by hand and start with `--tls-cert server.crt --tls-key server.key --tls-ca ca.crt`:

```bash
openssl req -x509 -new -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -keyout ca.key -out ca.crt -days 3650 -subj "/CN=tgmux hub CA"
openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -keyout server.key -out server.csr -subj "/CN=hub"
printf "subjectAltName=DNS:hub.example.com\nextendedKeyUsage=serverAuth\n" > server.ext
openssl x509 -req -in server.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 825 -extfile server.ext -out server.crt
openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -keyout laptop.key -out laptop.csr -subj "/CN=laptop"
printf "extendedKeyUsage=clientAuth\n" > client.ext
openssl x509 -req -in laptop.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 365 -extfile client.ext -out laptop.crt
```

Any other tool that makes a CA and certificates with those key usages works too (for example step-ca or cfssl). To revoke a hand-made certificate, add `{ "serial": "<hex>", "name": "laptop", "kind": "client", "notAfter": "…", "issuedAt": "…", "revokedAt": "<now>" }` to `certs` in `<data>/pki/index.json` (or pass `--tls-ca` and keep your own list there).

### Primary / standby daemons

Run the same bots on two machines; only the one that holds the hub lease polls Telegram:

```jsonc
"hub": { "url": "…", "primary": { "enabled": true, "ttlSeconds": 30 } }
```

- At start the daemon asks the hub for a lease for each of its bots (`POST /v1/lease`). Held: it starts normally and renews every `ttlSeconds / 3`. Taken: it logs `telegram: standby` and checks again on the same interval, taking over once the lease expires. Primary and standby should run the same bots.
- When someone else holds the lease at renewal, the primary stops and exits with code 75; the service manager restarts it and it comes back as a standby. A clean stop releases the lease, so the standby takes over at once.
- When the hub cannot be reached, the primary goes on: a standby needs the hub to take over. If one did (only the primary lost its connection), Telegram reports the second poller and the primary gives way. Set `"stopWithoutHub": true` to stop after most of a lease instead.
- The lease holder is `hub.primary.holder`, else `hub.machineName` or the host name plus an id kept in `$TGMUX_HOME/hub-holder`, so a quick restart keeps the lease and two machines with the same name stay apart.
- The hub token needs write scope for that bot.
- What does not move: sessions, tmux panes and `state.json` stay on each machine, so a standby that takes over starts with no running sessions (history is on the hub). This is the part of botmux's `BOTMUX_COORDINATION_MODE=primary` that fits Telegram: botmux also moves sessions, schedules and dashboard logins between replicas through an external coordination store, which tgmux does not have.

### Hub status

`GET /v1/status` lists nodes (one per token), last seen, rate-limit use, client certificates, certificate expiry and leases; tokens made with `tgmux hub token create --admin` see every node, other tokens only their own. `tgmux hub status` prints the same from the data directory, and the daemon dashboard has a "Hub" page (`/api/hub`).

### Bots on several machines in one group

With a hub, bots that run on different machines can work together in a group:

- `tgmux history` (topic and chat scope) and the group digest include what the other bots in the group recorded, each message once. This covers the bots of this daemon and, through the hub, those of other machines the hub token may read. Private chats always stay with their own bot. `/context-sharing off` turns it off for a chat.
- `tgmux handoff @other_bot 'message'` also reaches a bot of another machine. Telegram does not deliver one bot's messages to another, so the text travels through the hub. The receiving machine has to allow it:

```jsonc
"hub": { "url": "…", "acceptHandoffs": true }
```

  It is off by default because everyone with write access to the hub can then give that machine's agents work. Only groups the receiving bot is a member of are accepted, at most 12 hand-offs per chat in 10 minutes.
- When a group becomes a supergroup, its history from before stays readable.
