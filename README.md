# tgmux

Bridge Telegram chats to [Claude Code](https://docs.anthropic.com/en/docs/claude-code): one chat (or forum topic) = one Claude session, with live-streamed replies.

在 Telegram 裡用 Claude Code。一個私聊或一個 Forum 話題對應一個 Claude 會話，回覆即時串流。設計參考了 [botmux](https://github.com/deepcoldy/botmux)（飛書版），程式碼是重新寫的精簡版。

## 功能

- **兩種執行模式**
  - `stream`（預設）：`claude -p` 搭配 stream-json 常駐行程。結構化事件，不需要讀終端畫面。
  - `tmux`：互動式 Claude 跑在 tmux 裡，可以 `tmux attach` 進去看真正的 TUI。輸出來自 Claude 的 transcript，回合邊界由 Claude 的 `SessionStart`、`Stop`、`Notification` hook 回報。
- 私聊和 Forum 超級群的話題都支援，每個話題各自是獨立的會話
- 串流回覆：文字即時更新，工具呼叫顯示成一行摘要，超過 4096 字自動分段
- 權限審批：Claude 要執行工具時，Telegram 會出現「允許／拒絕」按鈕（tmux 模式會轉發 TUI 上的選項）
- 「⏹ 停止」按鈕和 `/stop` 可以中斷目前回合，會話會保留
- 圖片、檔案、語音：下載到本機後，把路徑交給 Claude
- `tgmux send`：Claude 可以主動傳訊息或檔案回聊天室
- 會話持久化：daemon 重啟後，stream 模式用 `--resume` 接續，tmux 模式直接接回還在跑的 tmux
- 使用者白名單（`allowedUsers`）

## 安裝

```bash
git clone <this repo> tgmux && cd tgmux
npm install && npm run build
npm link            # 選用：把 `tgmux` 指令放進 PATH
tgmux init          # 建立 ~/.tgmux/config.json
```

需要 Node.js 20 以上、已登入的 `claude` CLI，以及 tmux（只有 tmux 模式需要）。

### 設定 bot

1. 在 Telegram 找 @BotFather 建立 bot，把 token 存到 `~/.tgmux/token`，權限設成 600：
   ```bash
   install -m 600 /dev/stdin ~/.tgmux/token   # 貼上 token 後按 Ctrl-D
   ```
   也可以改用環境變數 `TGMUX_BOT_TOKEN`。token 不要放進 repo。
2. 啟動後私訊 bot，它會回覆你的 Telegram user id。把這個 id 填進 `~/.tgmux/config.json` 的 `allowedUsers`，然後重啟。
3. 群組用法：建立超級群並開啟 Topics，把 bot 加進去。在 BotFather 用 `/setprivacy` 關閉 privacy mode，bot 才看得到話題裡沒有 @ 它的訊息。

### config.json

| 欄位 | 預設 | 說明 |
|---|---|---|
| `allowedUsers` | `[]` | 允許使用的 Telegram user id；空陣列代表拒絕所有人 |
| `defaultCwd` | `~` | 新會話的工作目錄 |
| `defaultMode` | `stream` | `stream` 或 `tmux` |
| `permissionMode` | `acceptEdits` | 傳給 `claude --permission-mode` |
| `claudeBin` | `claude` | Claude Code 執行檔 |
| `extraArgs` | `[]` | 每次啟動 claude 時額外加上的參數 |
| `idleMinutes` | `30` | stream 模式閒置多久就停掉行程（會話保留，下次會接續） |
| `editIntervalMs` | `1500` | 串流訊息兩次編輯之間的最短間隔 |
| `dashboard` | `{"enabled": true, "host": "127.0.0.1", "port": 7895}` | 管理後台；另可設 `publicUrl`（反向代理後的網址）、`termLinkMinutes`（可寫終端連結有效分鐘數，預設 60） |

要走 proxy 的話，設定 `HTTPS_PROXY`（或 `TGMUX_PROXY`）。

## 執行

```bash
tgmux start              # 前景執行
scripts/run.sh           # 背景執行；已在跑就略過，適合放進 cron
tgmux start --console    # 不連 Telegram，用終端模擬聊天，方便測試
tgmux list               # 列出會話
tgmux attach <id 前綴>    # 進入 tmux 模式的會話（離開時按 Ctrl-b d）
tgmux dashboard          # 印出管理後台登入連結（第一行只有連結）
tgmux dashboard rotate   # 換 token，舊連結、已登入的瀏覽器和終端連結全部失效
```

cron 環境的 PATH 和 proxy 可以寫在 `~/.tgmux/env`，`run.sh` 啟動時會讀取。

## 聊天指令

| 指令 | 作用 |
|---|---|
| `/new [路徑]` | 開新會話 |
| `/stop` | 中斷目前回合 |
| `/status` | 查看會話狀態 |
| `/cd <路徑>` | 切換工作目錄（會開新會話，因為 Claude 的歷史依目錄保存） |
| `/mode stream\|tmux` | 切換執行模式 |
| `/attach` | 顯示 tmux attach 指令 |
| `/term` | 取得可寫網頁終端連結（一律私訊給你，不會發在群組） |
| `/close` | 關閉會話 |

其他以 `/` 開頭的訊息會原樣交給 Claude。

## 管理後台與網頁終端

daemon 啟動時會在 `127.0.0.1:7895` 開一個管理後台，可以看會話列表（agent、聊天／話題、目錄、狀態、attach 指令）、中斷回合、關閉會話，也能看設定（機敏欄位已遮蔽）、各 agent 的執行檔找不找得到，以及 daemon 最近的日誌。

```bash
tgmux dashboard          # 印出 http://127.0.0.1:7895/?token=…，用瀏覽器開
```

- 第一次用帶 token 的連結開啟後，瀏覽器會記住登入（HttpOnly、SameSite=Strict 的 cookie，30 天），網址列的 token 會被去掉。
- 只監聽本機。要從別台電腦開，用 SSH 轉發：`ssh -L 7895:127.0.0.1:7895 <主機>`；或放在有 TLS 的反向代理後面，並設定 `dashboard.publicUrl`。
- 連結等於管理員密碼，不要貼到群組。外流時執行 `tgmux dashboard rotate`。

**網頁終端**：tmux 型的 agent（`claude`、`codex`、`agy`、`opencode` 等 driver 為 `claude-tmux`、`codex-tmux`、`tui` 的）都有網頁終端。

| | 唯讀 | 可寫 |
|---|---|---|
| 怎麼開 | 後台會話列表的「唯讀終端」 | 後台的「可寫終端」，或在聊天室傳 `/term` |
| 憑證 | 後台登入 cookie | 每個會話各自的連結憑證，預設 60 分鐘過期 |
| 能做什麼 | 看即時畫面 | 打字、按鍵（Esc、Tab、方向鍵、Ctrl+C…）、貼上多行文字 |

可寫連結的憑證放在網址的 `#` 後面，瀏覽器不會把它送到伺服器，頁面載入後也會從網址列移除。拿到可寫連結的人都能操作那個會話，請勿轉傳。畫面用 `tmux capture-pane` 擷取後經 WebSocket 傳送，前端是純 HTML，不從外部 CDN 載入任何東西。

## 架構

```
Telegram ──long polling──▶ tg.ts ──▶ manager.ts ──▶ runners/stream.ts  (claude -p, stream-json)
   ▲                                   │   ▲        runners/tmux.ts    (tmux + transcript + hooks)
   └──── reply.ts (throttled edits) ◀──┘   │
                                  ipc.ts ◀─┴── `tgmux send` / `tgmux hook`  (unix socket + per-session secret)
```

- 會話鍵是 `chatId:threadId`。狀態存在 `~/.tgmux/state.json`（權限 600）。
- 子行程拿不到 bot token：`TGMUX_*`、`BOTMUX_*`、`CLAUDECODE*` 這些環境變數會先清掉。tmux 模式使用獨立的 socket（`tmux -L tgmux`）。
- `tgmux send` 和 hook 呼叫都要帶每個會話各自的 secret，只能操作自己的會話。

## 安全

bot 能在你的機器上執行指令，等於一個遠端 shell。管理後台的 token（`~/.tgmux/dashboard-token`，權限 600）和可寫終端連結也一樣，只給自己用。`allowedUsers` 一定要設定，token 檔案要維持 600 權限。`permissionMode: bypassPermissions` 只建議在隔離環境使用。

## 開發

```bash
npm run build && npm test
```
