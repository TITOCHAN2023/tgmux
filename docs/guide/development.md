# Development

[← README](../../README.md)

```bash
git clone https://github.com/TITOCHAN2023/tgmux && cd tgmux
npm install          # also builds dist/ (prepare script)
npm run build && npm test
npx tsc -p . --noEmit   # type check only
```

Run your checkout against a separate data directory so it does not touch your real daemon: `TGMUX_HOME=/tmp/tgmux-dev TGMUX_TMUX_SOCKET=tgmux-dev node dist/cli.js start --console` (no Telegram; simulate a chat in the terminal).

User-facing strings live in `src/i18n/catalog/*.ts` with an English and a Traditional Chinese entry for every key; `test/i18n.test.ts` checks both.

## Tests

The QA end-to-end suite (`test/e2e-*.test.ts`, `test/ext-e2e.test.ts`) starts the real daemon in a child process against a fake Telegram Bot API, a fake Claude TUI and an isolated tmux server, and checks what a user would see in the chat (messages, edits, buttons). The harness is `test/fixtures/e2e.ts`. It runs as part of `npm test`.

`node --test` runs test files in parallel, and other checkouts on the same machine may run the suite at the same time, so tests never share fixed resources: every file gets its own tmux server (`test/fixtures/isolate.ts`, preloaded by `npm test`, gives each process `tgmux-test-<pid>` unless the file picks its own name; the e2e harness uses `tgmux-qa-<name>-<pid>`), ports come from the kernel (`listen(0)`; the daemon's dashboard port is picked free and the harness restarts the daemon on another one if it was taken meanwhile), and waits are conditions with generous upper bounds instead of fixed sleeps. Do not add fixed socket names, fixed ports or `tmux kill-server` on a shared name.

## Architecture

```
Telegram ──long polling──▶ tg.ts ──▶ manager.ts ──▶ runners/  tmux.ts (Claude TUI), tui.ts (other TUIs), codex.ts,
   ▲                                   │   ▲                  stream.ts (claude -p), acp.ts (ACP)
   └──── reply.ts (throttled edits) ◀──┘   │
                                  ipc.ts ◀─┴── `tgmux send` / `tgmux hook`  (unix socket + per-session secret + per-turn token)
```

Source layout: `src/cli.ts` (commands), `src/manager.ts` (sessions), `src/tg.ts` (Telegram), `src/runners/` (one file per driver), `src/sendmode/` (`tgmux send`), `src/dashboard/` and `web/dashboard/` (web UI), `src/schedule/`, `src/workflow/`, `src/group/`, `src/history/` and `src/hub/`, `src/plugins/`, `src/proxy/`, `src/decide/`, `src/api/` (integrations).

- `reply.ts` plus `status.ts`: the reply's status line, tool timeline, thinking snippets, long periods without progress, and subtask counts; `rich.ts`: Rich Messages; `display.ts` plus `screenshot.ts`: tmux screen screenshots (PNG or text, including cursor, links, copy mode, and missing-glyph substitution); `tui-scrape.ts`: tool and thinking detection for screen-scraping TUIs.
- `dashboard/termhub.ts`: the shared capture loop for the web terminal, with row-by-row diff updates.

- The session key is `<bot>/chatId:threadId`. State is stored in `~/.tgmux/state.json` (permissions 600).
- Child processes cannot get the bot token: environment variables such as `TGMUX_*`, `BOTMUX_*`, and `CLAUDECODE*` are cleared first. tmux mode uses a separate socket (`tmux -L tgmux`).
- `tgmux send` and hook calls must carry each session's own secret (commands that act on the chat additionally need the per-turn credential), and can only operate on their own session.
