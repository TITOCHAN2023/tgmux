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

要走 proxy 的話，設定 `HTTPS_PROXY`（或 `TGMUX_PROXY`）。

## 執行

```bash
tgmux start              # 前景執行
scripts/run.sh           # 背景執行；已在跑就略過，適合放進 cron
tgmux start --console    # 不連 Telegram，用終端模擬聊天，方便測試
tgmux list               # 列出會話
tgmux attach <id 前綴>    # 進入 tmux 模式的會話（離開時按 Ctrl-b d）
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
| `/close` | 關閉會話 |

其他以 `/` 開頭的訊息會原樣交給 Claude。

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

bot 能在你的機器上執行指令，等於一個遠端 shell。`allowedUsers` 一定要設定。`permissionMode: bypassPermissions` 只建議在隔離環境使用。完整的威脅模型見 [SECURITY.md](SECURITY.md)。

- **機敏資料加密存放**：bot token、hub token 存在 `~/.tgmux/secrets.json`，用 AES-256-GCM 加密（每筆隨機 nonce）。金鑰在 `~/.tgmux/secrets.key`（第一次使用時產生，權限 600），也可以改用環境變數 `TGMUX_MASTER_KEY`。舊版的明文 `~/.tgmux/token` 會在啟動時自動搬進加密檔並刪除。
  - 金鑰檔和資料放在同一台機器上：這能防止備份或複製出去的資料外洩，**擋不住**用同一個系統帳號執行的程式（包括 AI CLI 本身）。需要更強的隔離時，把 `TGMUX_MASTER_KEY` 放在獨立的密鑰管理工具裡。
  - 權限不是 600、擁有者不是自己、或是 symlink 的憑證檔一律拒絕使用。
- **管理機敏資料**：`tgmux secret list`、`tgmux secret set bot-token`（從 stdin 讀取）、`tgmux secret rm <name>`。不提供印出明文的指令。
- **稽核日誌**：`~/.tgmux/audit/YYYY-MM.jsonl`，記錄被拒絕的使用者、IPC 驗證失敗、會話建立／關閉、機敏資料寫入、歷史讀取、hub 驗證失敗等事件，token 類欄位會自動遮蔽。
- 子行程拿不到 bot token；`tgmux send`、`tgmux history` 都要帶會話自己的 secret，只能存取自己的聊天室。

## 訊息紀錄與 `tgmux history`

Telegram Bot API 讀不到聊天歷史，所以 tgmux 自己存：收到的使用者訊息、bot 送出的訊息（串流回覆在定稿後記錄最終文字）、檔案路徑，按聊天室和話題存在 `~/.tgmux/history/`（JSONL，權限 600）。群組裡沒有 @ bot 的訊息也會存成上下文（需要關閉 privacy mode 才收得到）；未授權使用者的私訊不存。

在會話裡，CLI 可以這樣查：

```bash
tgmux history                          # 目前話題最近 50 則
tgmux history --scope session          # 只看這個會話期間的訊息
tgmux history --scope chat --since 2h  # 整個聊天室最近兩小時
tgmux history --query 部署 --limit 20 --json
```

`--since`／`--until` 接 ISO 時間或 `30m`、`2h`、`7d` 這種相對時間。config.json 可以設定保存期限：

```json
"history": { "enabled": true, "retentionDays": 180, "maxPerChat": 50000 }
```

## 中心化 hub（多台機器共用上下文）

一台機器跑 hub，其他機器上的 tgmux daemon 把訊息推上去，也從 hub 讀：

```bash
# hub 機器
tgmux hub serve --port 8787                       # 預設只綁 127.0.0.1
tgmux hub token create --name laptop              # token 只顯示一次
tgmux hub token create --name ci --bot 123456 --chat -100123 --read-only
tgmux hub token list
tgmux hub token revoke <id>
```

```jsonc
// daemon 機器的 config.json
"hub": { "url": "https://hub.example.com", "tokenFile": "~/.tgmux/hub.token" }
// 也可以不用 tokenFile：tgmux secret set hub-token，或環境變數 TGMUX_HUB_TOKEN
```

- daemon 一定會留一份本機紀錄；推送前先寫進本機 spool，hub 連不上時會退避重試，重啟後繼續推，不會掉資料。hub 讀不到時改讀本機。
- API：`POST /v1/events`（批次、依訊息 key 冪等）、`GET /v1/history`、`GET /v1/search`、`GET /healthz`。認證用 `Authorization: Bearer <token>`，hub 只存 token 的 SHA-256。每個 token 可以限制 bot、聊天室和讀寫權限。
- hub 本身是純 HTTP。跨機器使用時請在前面加 TLS 反向代理（Caddy、nginx），或走 SSH tunnel／WireGuard，不要把明文埠直接開到網路上。

## 開發

```bash
npm run build && npm test
```
