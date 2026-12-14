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
- 提問轉發：agent 問使用者問題（Claude AskUserQuestion、Codex request_user_input、Antigravity ask_question）時，Telegram 會出現選項按鈕，答案再交回 agent
- 用量：各 runner 每回合回報 token 用量（有的 CLI 也回報花費與 context 視窗）
- 選用的檔案沙箱：單一 agent 設 `"sandbox": true` 就用 bubblewrap 隔離檔案系統（Linux）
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
```

需要 Node.js 20 以上、tmux（tmux 類 agent 需要），以及至少一個已安裝並登入的 AI CLI（`claude`、`codex`、`agy`…）。

## 快速上手

```bash
tgmux setup      # 互動式設定，跟著提示走
tgmux doctor     # 檢查環境
```

`tgmux setup` 會依序：

1. **建立 bot**：說明怎麼在 @BotFather 用 `/newbot` 建 bot，請你貼上 token（輸入時不顯示），再用 `getMe` 驗證（會走 `HTTPS_PROXY` / `TGMUX_PROXY`）。token 存在 `~/.tgmux`，權限 600，不要放進 repo。
2. **選預設 agent**：列出 `config.agents`，標出 PATH 上找得到哪些 CLI。
3. **選預設工作目錄**和**權限模式**（`default`、`acceptEdits`、`plan`、`bypassPermissions`）。
4. **配對**：白名單還是空的時候，印出一組一次性配對碼（10 分鐘內有效）。
5. 問你要不要馬上在背景啟動。

daemon 起來之後，用自己的 Telegram 帳號私訊 bot：

```
/pair ABCD-EFGH
```

配對成功就會把你的 user id 加進 `allowedUsers`，第一位配對的人同時成為管理者（`admins`）。要加其他人就在主機上執行 `tgmux pair` 產生新的配對碼。配對碼只存雜湊值，用過或過期就失效；同一個人短時間內猜錯 5 次會被暫時擋下，一組碼總共錯 10 次就作廢。

群組用法：在 BotFather 用 `/setprivacy` 關閉 privacy mode（bot 才看得到沒有 @ 它的訊息），建立超級群並開啟 Topics，把 bot 加進去；每個話題是一個獨立會話。

### 腳本化設定

```bash
echo "$BOT_TOKEN" | tgmux setup --non-interactive --token-stdin \
  --agent claude --cwd ~/projects/app --permission-mode acceptEdits \
  --allowed-users 123456789 --start
```

也可以用環境變數 `TGMUX_BOT_TOKEN` 提供 token。完整參數見 `tgmux setup --help`。

### config.json

| 欄位 | 預設 | 說明 |
|---|---|---|
| `allowedUsers` | `[]` | 允許使用的 Telegram user id；空陣列代表拒絕所有人。通常由 `/pair` 自動加入 |
| `admins` | `[]` | 管理者（`allowedUsers` 的子集），第一位配對的人自動加入 |
| `defaultCwd` | `~` | 新會話的工作目錄 |
| `defaultMode` | `stream` | `stream` 或 `tmux` |
| `permissionMode` | `acceptEdits` | 傳給 `claude --permission-mode` |
| `claudeBin` | `claude` | Claude Code 執行檔 |
| `extraArgs` | `[]` | 每次啟動 claude 時額外加上的參數 |
| `idleMinutes` | `30` | stream 模式閒置多久就停掉行程（會話保留，下次會接續） |
| `editIntervalMs` | `1500` | 串流訊息兩次編輯之間的最短間隔 |
| `agents` | 內建清單 | 自訂或覆寫 agent：`{"id": {"driver": "tui", "command": ["opencode"], "options": {...}, "sandbox": false}}`，見下方「支援的 CLI」 |
| `dashboard` | `{"enabled": true, "host": "127.0.0.1", "port": 7895}` | 管理後台；另可設 `publicUrl`（反向代理後的網址）、`termLinkMinutes`（可寫終端連結有效分鐘數，預設 60） |

要走 proxy 的話，設定 `HTTPS_PROXY`（或 `TGMUX_PROXY`）。

## 執行與維運

```bash
tgmux start -d           # 背景執行，日誌寫到 ~/.tgmux/logs/tgmux.log
tgmux status             # daemon 狀態、保活方式、目前的會話
tgmux logs [-f] [-n 50]  # 看日誌（-f 持續跟隨）
tgmux stop | restart
tgmux start              # 前景執行
tgmux start --console    # 不連 Telegram，用終端模擬聊天，方便測試
tgmux list               # 列出會話
tgmux attach <id 前綴>    # 進入 tmux 模式的會話（離開時按 Ctrl-b d）
tgmux dashboard          # 印出管理後台登入連結（第一行只有連結）
tgmux dashboard rotate   # 換 token，舊連結、已登入的瀏覽器和終端連結全部失效
```

### 開機自動啟動、當掉自動重啟

```bash
tgmux service install            # 有 systemd --user 就裝 user unit，否則加一行 crontab
tgmux service install --dry-run  # 只印出會寫入的內容
tgmux service uninstall
```

- **systemd**：寫入 `~/.config/systemd/user/tgmux.service`（`Restart=on-failure`），啟用後 `tgmux start/stop/restart` 會改用 `systemctl --user`。伺服器登出後也要繼續跑，執行一次 `sudo loginctl enable-linger $USER`。
- **cron**：每 5 分鐘呼叫 `scripts/run.sh`，沒在跑就拉起來。`tgmux stop` 之後不會被 cron 拉回來，直到你再執行 `tgmux start`。
- 兩種方式都會讀 `~/.tgmux/env`（`KEY=VALUE`，每行一個），把 `PATH`（node、claude 等所在目錄）和 `HTTPS_PROXY` 寫在這裡。這個檔案權限設成 600。
- 用非預設的 `TGMUX_HOME` 時，unit 名稱會帶上一段雜湊，多個實例可以並存。

`tgmux doctor` 會檢查 Node 版本、tmux、各 agent 的執行檔與 `--version`、token 是否存在（不會印出來）、能否透過 proxy 連到 Telegram、socket 路徑長度、`~/.tgmux` 裡的檔案權限，以及 systemd/cron 狀態，每一項失敗都附上修正方式。不想連網可以加 `--offline`。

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

## 支援的 CLI

`/agent <id>` 切換。tmux 類可以 `/attach` 或 `/term` 進去看真正的 TUI；無終端類走結構化協定。

| id | 方式 | 輸出來源 | 狀態 |
|---|---|---|---|
| `claude` | tmux TUI | transcript + hooks | 已實測 |
| `codex` | app-server + tmux TUI | JSON-RPC | 已實測 |
| `agy` | tmux TUI | transcript + OSC 7501 | 已實測 |
| `opencode` | tmux TUI | OpenCode 的 SQLite（`opencode.db`）；沒有 `sqlite3` 或 `python3` 時改用畫面差異 | 已實測（SQLite 路徑，經 python3） |
| `cursor` | tmux TUI（`cursor-agent --trust`） | 畫面差異 | 未實測 |
| `kimi` | tmux TUI（`PI_PROGRAM_STATUS=1`，OSC 7501） | 畫面差異 | 未實測 |
| `copilot` | tmux TUI | 畫面差異 | 未實測 |
| `gemini` | tmux TUI | 畫面差異 | 未實測 |
| `claude-headless` / `codex-headless` | stream-json / app-server stdio | 結構化事件 | 已實測 |
| `agy-acp` / `opencode-acp` / `gemini-acp` / `qoder-acp` | ACP | 結構化事件 | agy 已實測 |

TUI 類 agent 的 `options`：`model`（傳給 CLI 的模型參數）、`args`（額外參數陣列；全域 `extraArgs` 只給 Claude）、`readyPattern`（覆寫「輸入框就緒」的畫面規則）。cursor 的 `force`、kimi 的 `auto`、copilot 的 `allowAllTools`、gemini 的 `yolo` 會打開各自的「免審批」旗標，預設關閉。Codex 的 `requestUserInput: true` 會讓 app-server 在一般模式也能向使用者提問（`--enable default_mode_request_user_input`）。

### 提問轉發（Ask）

agent 提問時，聊天室會出現一則問題訊息，一次一題：

- 單選：點選項就送出；多選：點選項切換 ✅，再按「送出」
- 「✏️ 其他」或純文字題：直接傳一則文字當答案（這時這則文字不會交給 agent 當新訊息）
- 「略過」或 30 分鐘沒人回答：agent 會收到「使用者沒有回答」

| CLI | 接法 |
|---|---|
| Claude（tmux） | tgmux 透過 `--settings` 加上 `PreToolUse` hook（只攔 `AskUserQuestion`），hook 等 Telegram 的答案，用 `updatedInput.answers` 交回；TUI 不會再畫選單 |
| Claude（stream-json） | `can_use_tool` 控制請求，回 `allow` + `updatedInput.answers` |
| Codex | app-server 的 `item/tool/requestUserInput` 請求，依題目 id 回答 |
| Antigravity | agy 只讀全域的 `~/.gemini/config/hooks.json`（`--settings` 不接受 hooks），所以要手動執行一次 `tgmux agy-hook install`，它只新增一個名為 `"tgmux"` 的項目，其他項目不動；`tgmux agy-hook uninstall` 只移除這一項。hook 在 tgmux 會話以外不做任何事 |

daemon 連不上時，hook 不輸出任何東西，CLI 會照常在終端自己問。

### 用量

每個 runner 在回合結束時發出一次 `usage` 事件（只含這一回合的增量）：Claude 讀 stream 的 `result`（花費由累計值換算）或 transcript 的 `message.usage`；Codex 讀 `thread/tokenUsage/updated`；ACP 讀 `usage_update` 和 `session/prompt` 回傳的 `usage`；agy 讀 transcript 每一步的 token 欄位；OpenCode 讀資料庫裡的 `tokens` 和 `cost`。context 視窗大小只在 CLI 有回報時才填。

### 檔案沙箱（選用）

在 agent 設定加上 `"sandbox": true`（或 `{"rw": ["~/data"], "ro": ["~/refs"]}` 追加路徑），CLI 會用 bubblewrap 啟動：

- 空的 tmpfs 根目錄；`/usr`、`/etc` 等系統目錄唯讀；`/tmp` 共用（`tgmux send --file /tmp/...` 才能用）
- 家目錄換成 `~/.tgmux/sandbox/home`（持久化的私有目錄），真正的家目錄裡只掛進：工作目錄（可寫）、這個 CLI 自己的狀態目錄（可寫，例如 `~/.claude`、`~/.codex`、`~/.gemini`）、PATH 上的工具與 node（唯讀）
- `~/.ssh`、`~/.aws`、`~/.gnupg`、`~/.tgmux` 等一律不掛進去；工作目錄不能是家目錄本身
- Claude 的 `~/.claude.json` 第一次會複製一份到私有家目錄，之後各自獨立
- 只支援 Linux，需要 `bwrap` 和非特權 user namespace；不符合時開會話會直接報錯，`tgmux doctor` 也會檢查。網路不限制

```json
{ "agents": { "claude-box": { "driver": "claude-tmux", "command": ["claude"], "sandbox": true } } }
```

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

bot 能在你的機器上執行指令，等於一個遠端 shell。`allowedUsers` 一定要設定。`permissionMode: bypassPermissions` 只建議在隔離環境使用。完整的威脅模型見 [SECURITY.md](SECURITY.md)。

- **管理後台**：管理後台的 token（`~/.tgmux/dashboard-token`，權限 600）和可寫終端連結也一樣，只給自己用。`allowedUsers` 一定要設定，token 檔案要維持 600 權限。`permissionMode: bypassPermissions` 只建議在隔離環境使用。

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
