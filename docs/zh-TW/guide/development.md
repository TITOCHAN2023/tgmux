# 開發

[← README](../../../README.zh-TW.md)

```bash
git clone https://github.com/TITOCHAN2023/tgmux && cd tgmux
npm install          # 也會建置 dist/（prepare 腳本）
npm run build && npm test
npx tsc -p . --noEmit   # 只做型別檢查
```

用獨立的資料目錄執行你的 checkout，才不會動到真正的 daemon：`TGMUX_HOME=/tmp/tgmux-dev TGMUX_TMUX_SOCKET=tgmux-dev node dist/cli.js start --console`（不連 Telegram；在終端機裡模擬聊天室）。

使用者看得到的字串放在 `src/i18n/catalog/*.ts`，每個鍵都有英文和繁體中文兩份；`test/i18n.test.ts` 會檢查兩邊。

## 測試

QA 端對端測試（`test/e2e-*.test.ts`、`test/ext-e2e.test.ts`）會在子行程裡啟動真正的 daemon，對接假的 Telegram Bot API、假的 Claude TUI 和獨立的 tmux 伺服器，並檢查使用者在聊天室會看到的內容（訊息、編輯、按鈕）。測試框架是 `test/fixtures/e2e.ts`，包含在 `npm test` 裡。

`node --test` 會平行執行測試檔，同一台機器上的其他 checkout 也可能同時跑測試，所以測試絕不共用固定資源：每個檔案都有自己的 tmux 伺服器（`npm test` 預載的 `test/fixtures/isolate.ts` 會給每個行程 `tgmux-test-<pid>`，除非檔案自己指定名稱；e2e 框架用 `tgmux-qa-<name>-<pid>`），連接埠由核心分配（`listen(0)`；daemon 的管理後台埠會挑空的，若期間被占用，框架會把 daemon 重啟到另一個埠），等待用有寬鬆上限的條件，而不是固定的 sleep。不要新增固定的 socket 名稱、固定的連接埠，或對共用名稱執行 `tmux kill-server`。

## 架構

```
Telegram ──long polling──▶ tg.ts ──▶ manager.ts ──▶ runners/  tmux.ts (Claude TUI), tui.ts (other TUIs), codex.ts,
   ▲                                   │   ▲                  stream.ts (claude -p), acp.ts (ACP)
   └──── reply.ts (throttled edits) ◀──┘   │
                                  ipc.ts ◀─┴── `tgmux send` / `tgmux hook`  (unix socket + per-session secret + per-turn token)
```

原始碼配置：`src/cli.ts`（指令）、`src/manager.ts`（會話）、`src/tg.ts`（Telegram）、`src/runners/`（每個 driver 一個檔案）、`src/sendmode/`（`tgmux send`）、`src/dashboard/` 和 `web/dashboard/`（網頁 UI）、`src/schedule/`、`src/workflow/`、`src/group/`、`src/history/` 和 `src/hub/`、`src/plugins/`、`src/proxy/`、`src/decide/`、`src/api/`（整合）。

- `reply.ts` 加 `status.ts`：回覆的狀態列、工具時間軸、思考片段、長時間沒有進展的提示，以及子任務數；`rich.ts`：Rich Messages；`display.ts` 加 `screenshot.ts`：tmux 畫面截圖（PNG 或文字，包含游標、連結、複製模式和缺字替代）；`tui-scrape.ts`：從畫面解析的 TUI 的工具與思考偵測。
- `dashboard/termhub.ts`：網頁終端共用的擷取迴圈，以逐列差異更新。

- 會話鍵是 `<bot>/chatId:threadId`。狀態存在 `~/.tgmux/state.json`（權限 600）。
- 子行程拿不到 bot token：`TGMUX_*`、`BOTMUX_*`、`CLAUDECODE*` 等環境變數會先被清掉。tmux 模式使用獨立的 socket（`tmux -L tgmux`）。
- `tgmux send` 和 hook 呼叫必須帶上各自會話的 secret（對聊天室動作的指令還需要每回合憑證），而且只能操作自己的會話。
