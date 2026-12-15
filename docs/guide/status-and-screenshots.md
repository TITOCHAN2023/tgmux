# Status card, streaming and screenshots

[← README](../../README.md)

## Status card

Each turn's reply is split into a status bar and content:

```
🔵 Replying · claude · 1m05s · 🧩 1 subtask running
┃ …12 more tools
┃ ✓ Read: src/reply.ts
┃ ✗ Bash: npm test
┃ ▸ Edit: src/status.ts          ← expandable quote block
┃ 💭 Let me see why the test fails first…          ← thinking snippet (when the CLI provides it)

(reply content)

Input 12k · Output 1.2k · Context 45k/200k (23%)
```

- Statuses (colors follow botmux card header colors): 🔵 thinking / running a tool / replying, 🟡 waiting for your response (permission or question), 🟢 done, 🔴 error, 🟠 interrupted. Elapsed time updates automatically (every 5 seconds in private chats, every 10 seconds in groups).
- **No progress for a long time**: if a running turn produces no output, tool, or thinking events for more than 2 minutes (time spent waiting for your response doesn't count), the status changes to "⚠️ No progress for a long time · last action 3m ago", and below it are listed buttons you can try (📸 check whether the screen is stuck on a confirmation prompt, 🖥 open the terminal, 🔄 restart the CLI, ⏹ stop and then 🔁 retry), including an extra 🔄 Restart CLI (equivalent to `/restart`, keeps context).
- **Subtask count**: while Claude's Task / Agent tools (sub-agents) are still running, the status bar shows "🧩 N subtasks running". Codex collab agents are only counted once the runner reports collab tool events (currently the Codex runner does not forward such events).
- Tool results (✓ / ✗) come from Claude (stream-json and the tmux transcript), Codex, ACP, and best-effort parsing of screen-scraped TUIs (see [Agents → Screen-scraped TUIs](agents.md#screen-scraped-tuis)). Thinking snippets come from Claude's thinking, Codex's reasoning summary, ACP's thought, and Gemini's on-screen "⠏ topic (esc to cancel…)". `/cot off` hides the tool timeline and thinking snippets.
- Long replies are split into multiple messages, with the status bar at the start of the last one; content is never truncated because of the status bar.
- Buttons while running: ⏹ Stop, 📸 Screenshot, 🖥 Terminal (tmux-type agents; 🖥 follows the `/term` flow, and links are always sent privately). After finishing: 🔁 Retry, 📸 Screenshot.

## Terminal screenshots

**Terminal screenshots** (tmux-type agents): the screen is captured with `tmux capture-pane -e` and drawn into a PNG with `@napi-rs/canvas` (dark theme, 16 / 256 / true color, bold, CJK characters take two cells).

- `/screenshot` sends one screenshot; pressing 📸 after the turn ends does the same.
- The cursor position is drawn as a block (`#{cursor_x},#{cursor_y}`; not drawn when the cursor is hidden); OSC 8 hyperlinks are drawn as blue underlined text (the URL itself does not appear in the image).
- When the pane is scrolled up in copy mode, the screenshot shows the scrolled-to portion (`#{scroll_position}`), and the caption says "Scrollback view (N lines up)".
- Symbols that no font on the host has (for example Claude Code's ⏵⏵, or ⏺ which only color emoji fonts have) are replaced with similar legacy characters (⏵→▶, ⏴→◀, ⏺→●, ⎿→└, ✻/✶→*…) so no tofu boxes appear; when a font has them, they are kept as-is (determined with `fc-list`; without fontconfig, always replaced).
- Terminal-less (remote protocol) agents (`claude-headless`, `codex-headless`, the various ACP agents) have no screen: `/screenshot`, 📸, and `/display` simply explain this instead of pretending a screenshot failed.
- Live screenshots (on by default for tmux-type sessions, turned off with `/display hidden`, stored per session; change the default with `screenshot.defaultMode`): while a turn runs, every 10 seconds a fresh screenshot is posted first and then the previous one is deleted (`screenshot.update: "resend"`, the default), so the latest screen is always at the bottom of the chat; if deletion fails (older than 48 hours, or the group has no permission) it falls back to editing in place, and `screenshot.update: "edit"` always edits in place. It updates once more 1 second after you send a message or press a button; if the screen hasn't changed, no update is made. In groups, at most one per 10 seconds, sharing the 20-messages-per-minute quota with the status bar's per-second updates. When the turn ends, the last screenshot is left in place (without buttons) and then the final reply is sent, so the reply is the last message. Pressing 📸 while running toggles this switch.
- Screenshot uploads to the same chat are at least 3 seconds apart.
- `@napi-rs/canvas` is an optional dependency with prebuilt binaries. `install.sh` and `tgmux update` keep it (opt out with `--no-screenshots`). Without it, or if it fails to load, the screenshot is a `<pre>` text screen; `tgmux doctor` warns and prints the one-line fix, and lists the mono / CJK / emoji fonts it found (warning when there is no CJK font). Set `TGMUX_NO_CANVAS=1` to force text.
- Fonts are not bundled with the project. They are searched for in this order: `screenshot.fonts` in `config.json`, the environment variables `TGMUX_FONT_MONO` / `TGMUX_FONT_CJK` / `TGMUX_FONT_EMOJI`, `~/.tgmux/fonts/`, common system paths (DejaVu Sans Mono, Noto Sans CJK, Noto Color Emoji, macOS's Menlo / PingFang), and finally `fc-match`. On Debian / Ubuntu you can install `fonts-dejavu-core fonts-noto-cjk fonts-noto-color-emoji`.

## Streaming (`streamMode`)

| Value | Private chats | Groups |
|---|---|---|
| `auto` (default) | Telegram's native streaming (`sendRichMessageDraft`): status line with live seconds, tool steps, a `<tg-thinking>` block and the reply text, with a native stop button. `sendRichMessage` leaves the full reply when the turn ends | Edit an HTML message |
| `edit` | Edit an HTML message | Edit an HTML message |
| `draft` | Stream with `sendMessageDraft` (HTML), finish with an HTML message | Edit an HTML message |
| `rich` | Same as `auto` | Edit a Rich Message |

When a chat rejects a draft method (400 / 404), tgmux falls back for that chat (rich draft → HTML draft → edit) and logs it once.

### Rich Messages

Bot API 10.1 added `sendRichMessage` / `sendRichMessageDraft` (grammY 1.48 already has the types), and `editMessageText` can also carry `rich_message`. With Rich Messages (`auto` in private chats, `rich` everywhere):

- Replies are sent as Rich Markdown: the agent's original Markdown (headings, tables, lists, task lists) is rendered natively by Telegram, a single message holds up to about 30,000 characters, and long replies rarely need splitting. The status bar stays at the top.
- To keep ordinary text as written, `$` (formulas), `||` (spoilers), and `==` (highlights) outside code are escaped, and unrecognized `<tags>` are converted to text.
- In private chats the body is streamed with `sendRichMessageDraft` and the full message is sent at the end; in groups the same rich message is edited directly.
- When the server doesn't recognize these methods (for example an older self-hosted Bot API server), that message is resent as regular HTML and all later replies use HTML directly; when the content is rejected, only that message falls back to HTML.
