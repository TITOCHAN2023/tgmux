[English](README.md) | 繁體中文

# tgmux

Bridge Telegram chats to [Claude Code](https://docs.anthropic.com/en/docs/claude-code): one chat (or forum topic) = one Claude session, with live-streamed replies.

在 Telegram 裡用 Claude Code。一個私聊或一個 Forum 話題對應一個 Claude 會話，回覆即時串流。設計參考了 [botmux](https://github.com/deepcoldy/botmux)（飛書版），程式碼是重新寫的精簡版。

## 功能

- **回覆由 agent 自己送出（預設 `replyMode: "send"`）**：和 botmux 一樣，agent 用 `tgmux send --response-kind final` 交付答覆；tgmux 不寫 hook、不讀 transcript、不改 CLI 的設定檔。見下方「回覆方式」
- **兩種執行模式**
  - `tmux`（預設，agent `claude`）：互動式 Claude 跑在 tmux 裡，可以 `tmux attach` 進去看真正的 TUI。預設的 `send` 模式從畫面判斷回合結束；`observe` 模式才讀 Claude 的 transcript，回合邊界由 `SessionStart`、`Stop`、`Notification` hook 回報。
  - `stream`（agent `claude-headless`）：`claude -p` 搭配 stream-json 常駐行程。結構化事件，不需要讀終端畫面。
- 私聊和 Forum 超級群的話題都支援，每個話題各自是獨立的會話
- 串流回覆：文字即時更新，超過 4096 字自動分段；回覆上方有狀態列（狀態、agent、經過時間、目前的工具），下面是可展開的工具時間軸（✓／✗）和思考片段，結尾顯示用量
- 終端截圖：tmux 型 agent 可以 `/screenshot` 拿一張彩色終端截圖，回合執行中預設每 10 秒貼一張新截圖、刪掉舊的，最新畫面永遠在最下面（對齊 botmux；`/display hidden` 關閉）
- 權限審批：Claude 要執行工具時，Telegram 會出現「允許／拒絕」按鈕（tmux 模式會轉發 TUI 上的選項）
- 提問轉發：agent 問使用者問題（Claude AskUserQuestion、Codex request_user_input、Antigravity ask_question、OpenCode question）時，Telegram 會出現選項按鈕，答案再交回 agent；Claude 的權限確認變成「允許／一律允許／拒絕」按鈕
- 用量：各 runner 每回合回報 token 用量（有的 CLI 也回報花費與 context 視窗）
- 選用的檔案沙箱：單一 agent 設 `"sandbox": true` 就用 bubblewrap 隔離檔案系統（Linux），可選擇斷網；macOS 的 `sandbox-exec` 已實作但未實測
- 定價與預算：自備價目表估算 CLI 沒回報的費用；每個聊天／bot 每日預算，80% 提醒、100% 暫停新回合（管理者 `/budget override`）
- 「⏹ 停止」按鈕和 `/stop` 可以中斷目前回合，會話會保留
- 圖片、檔案、語音：下載到本機後，把路徑交給 Claude
- `tgmux send`：agent 的回覆工具（progress／final／auxiliary、@提及、附件、可點選項、`--dm caller` 私訊）
- 會話持久化：daemon 重啟後，stream 模式用 `--resume` 接續，tmux 模式直接接回還在跑的 tmux
- 使用者白名單（`allowedUsers`）
- 會話管理：`/sessions` 列出並恢復關閉的會話、`/resume`、`/retry`、`/rename`（同步 Claude／Codex 的會話名稱；不帶名稱時讓 Claude 自己取名）、`/restart`、`/fork`（分叉到新話題，繼承上下文；來源忙碌時排隊）、`/forklist`
- 管理者指令：`/admin users|pair|revoke|promote|demote|sessions|kill`，直接在 Telegram 管使用者和所有會話
- 每回合輪換的 IPC 憑證：`tgmux send` 等指令只在回合進行中（和結束後的寬限期）能對聊天室動作
- 用量帳本：每回合的 token 用量寫進 `~/.tgmux/usage/`，回覆結尾顯示輸入／輸出 token 與上下文用量，`/usage`、`tgmux usage`、後台「用量」頁可查
- 定時任務：`/schedule` 和 `tgmux schedule`（cron、`every 2h`、`30m`、`每天9:00`、`--until-done` 跟進）；工作日曆、Bash 前置條件、每次開新話題、按任務指定 agent／模型、連續失敗通知、執行紀錄；訊息觸發（群裡的訊息或其他 bot 的訊息觸發任務）；後台可新增、編輯、預覽
- `/g`：一個需求一個專屬空間（新話題，或選用用你自己的帳號建真群組），整個空間是一個會話；`--start` 直接開工、`--agents` 帶上其他 bot、`--dir`／`--branch` 綁目錄和 git worktree、自動起標題；`/t`、`/tw`、私聊 `/reply-mode`
- 一個 daemon 跑多個 bot，同一個群裡分工；`tgmux bots`、`tgmux handoff` 讓 bot 互相交接；群上下文共享（被叫到的 bot 先補看錯過的群組訊息，每個群可用 `/context-sharing` 開關）、`/introduce` 自我介紹；接了 hub 時 `tgmux bots` 也列出其他機器上的 bot
- Workflows v2：多步驟流程圖（並行、條件分支、迴圈、人工核准按鈕、節點各自的 bot／agent／模型／目錄、每個節點可開新話題、輸出往下傳、進度板、重啟後接續），`/workflow run <名稱>`、`/workflow new <目標>`（agent 起草、按鈕確認）、流程庫與後台流程圖
- 插件：可安裝的套件（`tgmux plugin install`），加上斜線指令、技能、MCP server 和受監管的常駐服務，依 bot 啟用；見 [docs/plugins-api.md](docs/plugins-api.md)
- 模型代理：選用的本機代理擋在模型 API（Anthropic／OpenAI 協定）前面，每會話各自的 token、上游自動切換、金鑰存在加密的機敏資料庫，後台有專頁；agent 用 `agents.<id>.options.modelProxy` 選擇加入
- 決策看板：agent 用 `tgmux decide ask` 請人做決定，附選項按鈕的卡片送到 steward 聊天室，答案回到原會話，後台「決策看板」頁列出全部
- 語言：聊天回覆、選單、CLI、後台都有英文和繁體中文；每個聊天室可用 `/lang` 切換（見「語言」）
- 多台機器：中心化 hub 共用訊息紀錄和 bot 名冊；token 和用戶端憑證輪換不用重啟、選用雙向 TLS、多個 hub 行程共用速率限制、daemon 主備切換（見「中心化 hub」）
- 訊息紀錄全文搜尋（`tgmux history --query`、hub `/v1/search`，中文兩個字也找得到）；回覆（引用）一則訊息再叫 bot，bot 會看到被引用的內容和附件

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
| `replyMode` | `send` | 答覆怎麼回到 Telegram。`send`：agent 用 `tgmux send` 自己回覆，tgmux 不介入 CLI（無 hook、不讀 transcript）；`observe`：舊行為，tgmux 讀 CLI 的輸出轉發（會介入，見「回覆方式」） |
| `showUsageInFooter` | `true` | CLI 有回報用量時，在回覆結尾顯示輸入／輸出 token 和上下文用量 |
| `streamMode` | `auto` | 串流方式。`auto`：私聊用 Telegram 原生串流（`sendRichMessageDraft`：狀態列含即時秒數、工具步驟、`<tg-thinking>` 思考區塊、回覆文字，附原生停止鍵），回合結束用 `sendRichMessage` 留下完整回覆；群組編輯 HTML 訊息。`edit`：一律編輯訊息。`draft`：私聊用 `sendMessageDraft`（HTML）串流、結束送 HTML 訊息。`rich`：Rich Messages 全面使用（私聊串流同 `auto`）。某個聊天拒絕草稿方法（400／404）時自動降級（rich 草稿 → HTML 草稿 → 編輯），每個聊天只記一次 log |
| `screenshot` | 自動偵測 | 終端截圖：`fonts`（`mono`、`cjk`、`emoji` 字型檔路徑）、`fontSize`（預設 14）、`scale`（預設 1.5）、`intervalMs`（即時截圖間隔，預設 10000），見下方「回覆狀態列與終端截圖」 |
| `timezone` | 主機時區 | 定時任務用的 IANA 時區（例如 `Asia/Taipei`）；環境變數 `TGMUX_TIMEZONE` 優先 |
| `locale` | `en`（見「語言」） | 介面語言：`en`、`zh-TW` 或 `auto`；也可用 `bots[].locale` 對單一 bot 設定 |
| `bots` | 無（單一 bot） | 多個 bot，見下方「多 bot 協作」；`tgmux setup --add-bot` 引導新增 |
| `groupContext` | `{"enabled": true, "maxMessages": 20, "maxChars": 4000}` | 群上下文共享：被叫到時，先補看上次發言後錯過的群組訊息（需要訊息紀錄開著） |
| `workCalendar` | `~/.tgmux/work-calendar.json` | `--workdays` 用的假日清單檔，格式見「定時任務 → 工作日曆」 |
| `dashboard` | `{"enabled": true, "host": "127.0.0.1", "port": 7895}` | 管理後台；另可設 `publicUrl`（反向代理後的網址）、`termLinkMinutes`（可寫終端連結有效分鐘數，預設 60） |
| `ipc` | `{"turnGraceSeconds": 120, "sessionSecret": "grace"}` | 每回合 IPC 憑證：回合結束後憑證再有效幾秒；會話 secret 何時能對聊天室動作（`grace`：回合中與寬限期內、`always`：舊行為、`never`：只認每回合憑證）；`secretInEnv: true` 讓 CLI 的環境變數裡繼續帶長期 secret（預設不帶）；`restartWindowMinutes`（預設 30）是 daemon 重啟後，重啟前進行中的回合憑證還能用多久，`0` 表示不保存。見下方「安全」 |
| `pricing` | 無 | 價目表（行內物件或 JSON 檔路徑），CLI 沒回報費用時用來估算，見下方「定價與預算」 |
| `budgets` | 無 | 每日預算：`{"chatDaily": {"usd": 5}, "botDaily": {"usd": 20, "tokens": 50000000}, "chats": {"<chatId>": {...}}, "bots": {"<bot 名稱>": {...}}, "warnAt": 0.8}` |

要走 proxy 的話，設定 `HTTPS_PROXY`（或 `TGMUX_PROXY`）。

## 語言

tgmux 支援英文與繁體中文（`en`、`zh-TW`）。

- **每個聊天**：`/lang en|zh-TW|auto|reset` 設定目前聊天的介面語言（`reset` 清除這個聊天的覆寫）。
- **設定檔**：`locale` 設定全域語言，`bots[].locale` 設定單一 bot。可用值：`en` | `zh-TW` | `auto`。`auto` 依發訊者的 Telegram App 語言決定：`zh*` 用 `zh-TW`，其他用 `en`。
- **優先順序**：聊天 > bot > 全域 > 預設值。
- **預設值**：全新安裝預設英文（若 `LANG` / `TGMUX_LOCALE` 以 `zh` 開頭則為繁體中文）；既有的設定檔沒有 `locale` 時維持繁體中文，升級不會改變你看到的介面。
- **CLI 輸出**跟隨設定檔的 `locale`，沒設定時看 `LANG`。
- **管理後台**：標題列有語言切換。
- **給 agent 的路由提示**跟隨聊天的語言。

## 執行與維運

```bash
tgmux start -d           # 背景執行，日誌寫到 ~/.tgmux/logs/tgmux.log
tgmux status             # daemon 狀態、保活方式、目前的會話（--json：機器可讀，含 busy）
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
| `/close` | 關閉會話（紀錄保留，之後可用 `/resume` 回來） |
| `/sessions` | 列出這個聊天（含所有話題）進行中和最近關閉的會話，已關閉的有「▶ 恢復」按鈕 |
| `/resume [id]` | 恢復已關閉的會話：同一個 agent、目錄和 CLI 會話（tmux 型的會接回或用 resume 重新啟動）。不帶 id 時恢復這裡最近關閉的那個；這裡已經有會話時，不帶 id 的 `/resume` 會原樣交給 CLI。帶別的聊天的完整會話 id 時，會像 `/fork` 一樣複製一份到這裡 |
| `/retry` | 重送這個會話的上一則訊息（10 秒冷卻；執行中要先 `/stop`） |
| `/rename <名稱>` | 幫會話取名，顯示在 `/status`、`/sessions`、管理後台和 `tgmux list`。CLI 在跑時也同步它自己的會話名稱：Claude（tmux）送出 `/rename <名稱>`（回合進行中就等回合結束再送）、Codex 用 app-server 的 `thread/name/set`；其他 CLI 只改 tgmux 的名稱。**不帶名稱**的 `/rename`（Claude tmux，閒置時）：把 `/rename` 原樣交給 Claude，Claude 依對話自己取名，tgmux 從 transcript 的 `custom-title` 讀回來存成會話名稱（對齊 botmux 的 bareRenamePassthrough）；其他 agent 只回用法 |
| `/restart` | 重新啟動 CLI 行程，用 resume 接續原本的上下文 |
| `/fork <任務>` | 分叉出新會話並把任務當第一則訊息。Claude 用 `--resume <id> --fork-session`、Codex 用 `thread/fork`，完整繼承上下文；其他 CLI 會附上原會話近期對話紀錄的摘要。Forum 超級群（bot 需有管理話題權限）和開了話題的私聊會建立新話題；其他聊天則由新會話取代目前會話（原會話可用 `/resume` 回去） |
| `/forklist` | 列出從目前會話分叉出去的會話：狀態、繼承方式、話題連結（超級群） |
| `/cot on\|off` | 顯示或隱藏回覆裡的工具時間軸和思考片段，整個聊天適用（狀態列仍會顯示） |
| `/screenshot`（`/shot`） | 傳一張目前的終端截圖（tmux 型 agent） |
| `/display screenshot\|hidden` | 這個會話的即時截圖開關（會保存，預設開啟）：回合執行中每 10 秒貼新截圖並刪掉上一張 |
| `/usage` | 目前會話、這個聊天今天和近 7 天的 token 用量 |
| `/budget` | 今日預算用了多少；管理者 `/budget override` 解除這個聊天今天的限制、`/budget clear` 恢復 |
| `/schedule …` | 定時任務：`/schedule 每天9:00 內容` 新增（可加 `新話題`、`靜默`、`--workdays`、`--if '…'` 等選項），`/schedule list`、`/schedule runs <id>`、`/schedule update <id> --…`、`/schedule remove\|pause\|resume\|run <id>` 管理 |
| `/bots` | 列出這個 daemon 的 bot 和它們在不在這個聊天室；接了 hub 時也列出其他機器的 bot |
| `/workflow …` | `/workflow list`、`/workflow run <名稱> [參數=值 …] [輸入文字]`、`/workflow new <目標>`、`/workflow status`、`/workflow runs`、`/workflow cancel <runId>`、`/workflow save …`，見下方「Workflow」 |
| `/context-sharing on\|off\|default` | 這個群組的群上下文共享開關（覆蓋全域設定）；不帶參數顯示目前狀態 |
| `/g [名稱] [選項]`（`/group`） | 一個需求一個專屬空間（新話題或真群組），見下方「一個需求一個空間」 |
| `/t [標題]`、`/tw [標題]` | 在這個 Forum 群組開新話題和新會話；`/tw` 先建 git worktree |
| `/reply-mode chat\|topic\|group` | 私聊裡每則新訊息怎麼開會話 |
| `/lang en\|zh-TW\|auto\|reset` | 這個聊天的介面語言，見「語言」 |
| `/workspace` | 管理者：把目前的 Forum 群組設為 `/g` 工作區 |
| `/admin …` | 管理者專用（`admins`），見下方 |
| `/introduce` | bot 自我介紹：用哪個 agent、能做什麼、怎麼叫它、同一個 daemon 的其他 bot；隱私模式開著時會提醒 |

其他以 `/` 開頭的訊息會原樣交給 Claude。

**引用訊息**：回覆（引用）一則訊息再叫 bot 時，prompt 前面會加上「使用者引用了訊息 #N（誰）：「內容」」；被引用的訊息有圖片或檔案時也會一起下載，路徑交給 agent（每則最多 20 MB，和一般附件相同）。Forum 話題裡自動帶的「話題開頭」不算引用。

### 管理者指令（`/admin`）

只有管理者能用，其他人會被拒絕並記進稽核日誌。修改會用跟配對相同的原子寫入存回 `config.json`（保留其他欄位），並且立即生效，不用重啟。

- **依 bot 分開的管理者**：`bots[].admins` 有寫的 bot 只認自己的名單（沒寫就用全域 `admins`）。在這種 bot 上 `/admin promote|demote` 改的是它自己的名單，`/admin sessions|kill` 也只看得到它自己的會話；`/admin revoke` 一律從所有名單移除。
- **指令選單依身分顯示**：所有人看到一般指令；管理者在和 bot 的私聊裡另外看到 `/admin`（Telegram 的 `BotCommandScope`，`scope: chat`）。promote／demote／revoke 和第一位配對後會立即更新。群組裡的選單不分身分（Telegram 只能依「群組管理員」分，和 tgmux 的管理者不同），在群組照樣可以直接打 `/admin`。

| 指令 | 作用 |
|---|---|
| `/admin users` | 列出 `allowedUsers`（★ 是管理者），以及各 bot 自己的名單 |
| `/admin pair` | 產生一次性配對碼，一律私訊給你（在群組裡用也不會把碼發在群組）；你還沒私訊過 bot 時會請你先傳 `/start` |
| `/admin revoke <userId>` | 從 `allowedUsers`、`admins` 和每個 bot 的名單移除；下一則訊息起就被拒絕。不能移除自己，也不能移除最後一位管理者 |
| `/admin promote <userId>` / `demote <userId>` | 設為／取消管理者（對方要先在 `allowedUsers`；最後一位管理者不能取消） |
| `/admin sessions` | 所有聊天、所有 bot 的進行中會話（有自己管理者名單的 bot 只列自己的） |
| `/admin kill <id>` | 關閉任一聊天的會話（id 前綴，要唯一） |

## 回覆方式（`replyMode`）

### `send`（預設）：agent 用 `tgmux send` 回覆

和 botmux 的預設模式相同：使用者在 Telegram 看不到終端，agent 必須自己執行 `tgmux send` 送出答覆。tgmux **不入侵 CLI**：

- 不寫任何 hook（不用 `--settings` 掛 hook、不裝 agy 的全域 hook、不載入 OpenCode 外掛），不讀 transcript 或 CLI 的資料庫當作回覆，不改使用者或全域設定。
- 只用 CLI 官方支援、只對這個行程有效的參數與環境變數：Claude 的 `--append-system-prompt`（路由規則）、`--plugin-dir`（tgmux 的技能，放在 `$TGMUX_HOME/plugins/claude`）、`--session-id`（tgmux 自己指定會話 id，重啟後用 `--resume` 接續，不需要 SessionStart hook）、`--allowedTools 'Bash(tgmux send:*)' …`、`CLAUDE_ENV_FILE`（指向 `$TGMUX_HOME/run/claude-env.sh`，讓 Claude 的 Bash 工具在登入 shell 重設 PATH 後仍找得到 `tgmux`）；agy 的 `AGY_CLI_OSC7501`（CLI 自己送出的狀態訊號）和 `--settings '{"permissions":{"allow":["command(tgmux send)", …]}}'`（agy 的 `--settings` 只對這次執行有效、不會存檔；沒有它的話 agy 每次跑 `tgmux send` 都會先問權限，`auto` 模式也一樣；允許清單是 `tgmux send|history|skill|bots`；agent 設 `"allowTgmux": false` 就不帶，或在 `args` 自己傳 `--settings`，tgmux 就改用你的）。

**`tgmux send`**（完整說明：`tgmux skill show tgmux-send`）

```bash
tgmux send '進度：測試跑到一半'                       # progress（預設）
tgmux send --response-kind final --mention-back <<'EOF'
## 結果
已修好，測試全過。
EOF
tgmux send --response-kind auxiliary --files /abs/report.pdf --no-mention '完整報告'
tgmux send --response-kind final --buttons '套用|先不要' --mention-back '要套用嗎？'
```

- `--response-kind progress|final|auxiliary`：每輪恰好一次 final；宣告 final 後再發 progress 會被拒絕，補充用 auxiliary。回合進行中有排隊的新訊息時，final 會自動切換到下一則（stderr 提示）。
- 狀態卡就是回覆：progress 寫進本輪的狀態卡（私聊是原生草稿，群組是編輯中的訊息）；final 取代卡片內容，成為留下來的那則訊息（rich 或 HTML），附用量頁尾和 🔁 重試／📸 截圖。auxiliary、私訊、附件、排隊訊息的 final 是獨立訊息。
- 群組裡每條 send 必須三選一：`--mention <user id|id:名字|@username>`／`--mention-back`（本輪發訊者）／`--no-mention`；私聊可省略。
- 附件 `--images`／`--files`／`--videos`；`--buttons 'A|B'` 的選項被點擊時，會作為新訊息回到同一個會話。
- 輸出 JSON：`{"success":true,"messageId":…,"messageIds":[…],"responseKind":"final"}`，stderr 是給 agent 的下一步提示；失敗時退出碼非 0。
- 正文來源：`--content-file` > 位置參數 > stdin（heredoc）。

**給 agent 的指示**：Claude 從系統提示拿到 `<tgmux_routing>`（怎麼回覆、回覆種類、靜默標記、@ 規則），從 `--plugin-dir` 拿到 `tgmux-send`、`tgmux-history`、`tgmux-schedule`、`tgmux-bots` 四個技能。Codex 從 thread 的 developer instructions 拿到同一份路由規則；其他 CLI 在會話的第一則訊息帶上路由規則，技能內容用 `tgmux skill show <名稱>` 讀。每則訊息都包一層簡短的信封：會話第一則有 `<session_id>`、`<chat>`、`<sender>`、`<attachments>`，之後只有一行 `<tgmux_reminder>` 和 `<sender>`。CLI 自己的斜線指令（例如 `/compact`）原樣送出，不包信封、也不期待回覆。

**回合怎麼結束**（tmux 型，不用 Stop hook）：送出訊息就是回合開始；結束靠畫面：畫面幾秒沒變、看得到 CLI 的輸入框、沒有「esc to interrupt」（Claude），或 CLI 自己的 OSC 7501 狀態（agy）。結束時：

1. 已送出 final → 回合完成。
2. 畫面上多了一行 `TGMUX_NOTHING_TO_SEND`（不是發給它的訊息，或已經用一般 send 完整答覆）→ 靜默結束，狀態卡移除。
3. 兩者都沒有 → 貼一次提醒進 CLI，要它用 `tgmux send --response-kind final` 交付或輸出靜默標記；還是沒有 → 聊天室收到一則說明和一張終端截圖，回合結束。

權限確認和選單（Claude 的「Do you want to proceed?」、AskUserQuestion 選單、agy 的核准對話框）從畫面偵測（agy 看它的 OSC 7501 `blocked` 狀態），Telegram 出現「🔐 <agent> 在等你確認：<要確認的內容>」、CLI 畫面和對應的數字按鈕，按下就送出按鍵。沒有編號的選單（agy）會在 Enter 按鈕上標出目前反白的選項。

**無終端（協定）型 agent**（`claude-headless`、`codex`、`codex-headless`、ACP）：它們本來就是協定用戶端，不算入侵，工具與思考照樣從協定事件顯示在狀態卡上。回覆仍以 `tgmux send` 的 final 為準；agent 沒送時，用協定本身的最終文字當後備（頁尾標「協定最終輸出」），只有協定也沒有文字時才走上面的提醒／說明。

**用量**：`send` 模式不讀 transcript，所以 Claude（tmux）和 agy 的 token 用量與上下文大小不會出現在頁尾和用量帳本；協定型 agent（stream-json、Codex app-server、ACP）照常回報。

**重啟**：進行中的回合把「這一輪送過哪些 send、有沒有 final、提醒過沒」存在 `state.json`，不依賴 transcript。重啟後 tmux 型會話接回同一張狀態卡，等畫面閒置照上面的規則收尾。

**測試隔離**：`TGMUX_TMUX_SOCKET` 可以讓測試用的 daemon 使用另一個 tmux server（預設 `tgmux`），不和正在跑的 daemon 共用 server 的全域環境。

### `observe`：tgmux 讀 CLI 的輸出（會介入）

舊行為：Claude（tmux）透過 `--settings` 加上 `SessionStart`／`Stop`／`Notification`／`PreToolUse`／`PermissionRequest` hook，tgmux 讀 Claude 的 transcript、agy 的 transcript、OpenCode 的 SQLite 或畫面文字，把輸出串流成回覆；權限與提問用 hook 轉成「允許／一律允許／拒絕」按鈕，OpenCode 用 `OPENCODE_CONFIG_CONTENT` 載入提問外掛，agy 的提問需要 `tgmux agy-hook install`（寫入全域 `~/.gemini/config/hooks.json`）。適合想看即時文字串流、不在意 tgmux 介入 CLI 的人。設定 `"replyMode": "observe"`。`tgmux send` 在這個模式也能用（主動發訊息、附件、@），但 final 不會取代串流的回覆。

### 與 botmux 的差異

- **@ 提及**：Telegram 用 user id（`tg://user?id=`）或 `@username`；私聊不強制三選一。
- **卡片**：Telegram 沒有互動卡片，`--card-json`、`card patch`、`--diff` 折疊面板、`--attention` 看板、`--urgent` 加急都沒有；最終答覆是一則 Markdown（rich 或 HTML）訊息，Telegram 不支援的格式會降級。
- **`--buttons`**：botmux 用 `botmux ask` 阻塞等答案；tgmux 的按鈕不阻塞，點擊會變成下一則訊息。
- **回合結束**：botmux 的 Claude 靠 Stop／UserPromptSubmit hook；tgmux 的 `send` 模式只看畫面與協定事件，所以每輪的提醒寫在信封裡（不是 hook 注入的 system-reminder）。
- **沒交付 final**：botmux 會用 transcript 的最終文字當後備；tgmux 在 tmux 型 agent 上不讀 transcript，所以改成「提醒一次 → 說明加截圖」。協定型 agent 才用協定文字當後備。
- **自動轉發最終回覆**：botmux 的 `replyDelivery: "transcript"` 對應 tgmux 的 `observe`，但 `observe` 串流全部輸出、不只最後一則，也還沒有靜默標記與「送過 final 就不再轉發」的處理。
- **進度**：botmux 的 progress 預設是獨立訊息（統一回覆卡時才更新卡片）；tgmux 一律寫進狀態卡（私聊原生草稿），帶 @、附件或按鈕的 progress 才是獨立訊息。

## 回覆狀態列與終端截圖

每個回合的回覆分成狀態列和內容：

```
🔵 回覆中 · claude · 1m05s · 🧩 子任務 1 個執行中
┃ …另外 12 個工具
┃ ✓ Read: src/reply.ts
┃ ✗ Bash: npm test
┃ ▸ Edit: src/status.ts          ← 可展開的引用區塊
┃ 💭 先看測試為什麼失敗…          ← 思考片段（CLI 有提供時）

（回覆內容）

輸入 12k · 輸出 1.2k · 上下文 45k/200k (23%)
```

- 狀態（顏色沿用 botmux 卡片標題的配色）：🔵 思考中／執行工具／回覆中、🟡 等待你的回應（權限或提問）、🟢 完成、🔴 出錯、🟠 已中斷。經過時間會自動更新（私聊每 5 秒、群組每 10 秒）。
- **長時間無進展**：執行中超過 2 分鐘沒有任何輸出、工具或思考事件（等你回應的時間不算），狀態改成「⚠️ 長時間無進展 · 最後動作 3m 前」，下面列出可以試的按鈕（📸 看畫面是否卡在確認提示、🖥 開終端、🔄 重啟 CLI、⏹ 停止後 🔁 重試），並多一顆 🔄 重啟 CLI（等同 `/restart`，保留上下文）。
- **子任務數**：Claude 的 Task／Agent 工具（子 agent）還在跑時，狀態列顯示「🧩 子任務 N 個執行中」。Codex 的 collab agent 要等 runner 回報 collab 工具事件才會計入（目前 Codex runner 沒有轉出這類事件）。
- 工具結果（✓／✗）來自 Claude（stream-json 與 tmux transcript）、Codex、ACP，以及畫面擷取型 TUI 的盡力判讀（見「支援的 CLI」）。思考片段來自 Claude 的 thinking、Codex 的 reasoning 摘要、ACP 的 thought、Gemini 畫面上的「⠏ 主題 (esc to cancel…)」。`/cot off` 會隱藏工具時間軸和思考片段。
- 回覆很長時分成多則訊息，狀態列在最後一則的開頭；內容不會因為狀態列被截掉。
- 執行中的按鈕：⏹ 停止、📸 截圖、🖥 終端（tmux 型 agent；🖥 走 `/term` 流程，連結一律私訊）。結束後：🔁 重試、📸 截圖。

**終端截圖**（tmux 型 agent）：用 `tmux capture-pane -e` 擷取畫面，再用 `@napi-rs/canvas` 畫成 PNG（深色主題、16／256／全彩、粗體、中日韓字元佔兩格）。

- `/screenshot` 傳一張截圖；結束後按 📸 也一樣。
- 游標位置畫成方塊（`#{cursor_x},#{cursor_y}`，游標隱藏時不畫）；OSC 8 超連結畫成藍色底線文字（網址本身不會出現在圖上）。
- 窗格在 copy mode 往上捲時，截的是捲動後看到的那一段（`#{scroll_position}`），說明文字會標「捲動檢視（往上 N 行）」。
- 主機上沒有任何字型有的符號（例如 Claude Code 的 ⏵⏵、只有彩色 emoji 字型才有的 ⏺）會換成相近的舊字元（⏵→▶、⏴→◀、⏺→●、⎿→└、✻／✶→*…），不會出現豆腐方塊；有字型時維持原樣（用 `fc-list` 判斷，沒有 fontconfig 時一律替換）。
- 無終端（遠端協定）型的 agent（`claude-headless`、`codex-headless`、各種 ACP）沒有畫面：`/screenshot`、📸、`/display` 會直接說明，不會假裝截圖失敗。
- 即時截圖（tmux 型會話預設開啟，`/display hidden` 關閉，每個會話各自保存；`screenshot.defaultMode` 改預設）：回合執行中每 10 秒先貼一張新截圖、再刪掉上一張（`screenshot.update: "resend"`，預設），最新畫面永遠在聊天最下面；刪除失敗（超過 48 小時、群組沒權限）時改成原地編輯，`screenshot.update: "edit"` 則一律原地編輯。你傳訊息或按按鈕後 1 秒再更新一次；畫面沒變就不更新。群組至少 10 秒一張，並和狀態列的秒數更新共用每分鐘 20 則的額度。回合結束時留下最後一張（無按鈕），再送出最終回覆，讓回覆是最後一則。執行中按 📸 會切換這個開關。
- 同一個聊天室的截圖上傳至少相隔 3 秒。
- `@napi-rs/canvas` 是選用相依套件（`npm install` 預設會裝，平台有預編譯檔）。沒裝或載入失敗時，截圖改成 `<pre>` 文字畫面。設 `TGMUX_NO_CANVAS=1` 可以強制用文字。
- 字型不隨專案附帶。依序找：`config.json` 的 `screenshot.fonts`、環境變數 `TGMUX_FONT_MONO`／`TGMUX_FONT_CJK`／`TGMUX_FONT_EMOJI`、`~/.tgmux/fonts/`、常見系統路徑（DejaVu Sans Mono、Noto Sans CJK、Noto Color Emoji、macOS 的 Menlo／PingFang），最後用 `fc-match`。Debian／Ubuntu 可以裝 `fonts-dejavu-core fonts-noto-cjk fonts-noto-color-emoji`。

## 重啟不中斷回合

- `replyMode: "send"`（預設）不依賴 transcript，見「回覆方式 → 重啟」；以下是 `observe` 模式的行為。
- daemon 收到 SIGTERM 時先把待送的編輯送出；進行中的回合（回覆訊息 id 或草稿 id、開始時間、Claude transcript 的位置）存在 `state.json`。
- 重啟後，Claude tmux 會話接回同一則回覆（或同一個草稿），從回合開始的位置重讀 transcript（不漏也不重複），秒數從原本的開始時間算。daemon 停機期間 Claude 已經答完、Stop hook 送不到時，靠 transcript 的回合結束紀錄（`stop_hook_summary`／`turn_duration`）或畫面閒置判斷收尾。
- codex（tmux）和其他 tmux TUI 也會接回進行中的回合、沿用同一則回覆：Codex 用 `thread/resume` 回傳的 turn items 重播（回合還在跑就繼續收、已結束就照紀錄收尾）；agy／OpenCode 從回合起點重讀 transcript／資料庫；畫面擷取型 TUI 只收重新接上之後出現的新行。pane 已不在的回合標成「已中斷」。無終端型 agent 的行程會隨 daemon 結束，關機時回覆直接標成已中斷。
- Codex 新對話的第一輪：這一輪完成前 Codex 沒有可接續的紀錄（rollout），重啟後 `thread/resume` 會失敗。如果 tmux 裡的 app-server 還在、而且還載著這個 thread，tgmux 會接回同一個 thread（只取中繼資料的 resume；不行就輪詢 `thread/read` 等回合結束再訂閱）；app-server 也不在時會開新對話，那則回覆以錯誤結束並說明原因，用 /retry 重送剛才的訊息。兩種回覆模式都適用。
- `tgmux stop`／`tgmux restart` 遇到執行中的回合會先提示並等待（最多 60 秒），`--force` 不等；`tgmux status --json` 可以先查 `busy`。

## Rich Messages（`"streamMode": "rich"`）

Bot API 10.1 新增 `sendRichMessage`／`sendRichMessageDraft`（grammY 1.48 已有型別），`editMessageText` 也能帶 `rich_message`。設定 `"streamMode": "rich"` 後：

- 回覆用 Rich Markdown 傳送：agent 原本的 Markdown（標題、表格、清單、待辦清單）由 Telegram 原生顯示，一則訊息最多約 3 萬字，長回覆很少需要分段。狀態列仍在最上面。
- 為了讓一般文字維持原樣，程式碼以外的 `$`（公式）、`||`（防雷）、`==`（標記）會被跳脫，不認得的 `<標籤>` 會轉成文字。
- 私聊時內文用 `sendRichMessageDraft` 串流，結束後送出完整訊息；群組直接編輯同一則 rich 訊息。
- 伺服器不認得這些方法（例如自架的舊版 Bot API server）時，那一則改用一般 HTML 重送，之後的回覆都直接用 HTML；內容被拒絕時只有那一則改回 HTML。

## 支援的 CLI

`/agent <id>` 切換。tmux 類可以 `/attach` 或 `/term` 進去看真正的 TUI；無終端類走結構化協定。

| id | 方式 | 輸出來源 | 狀態 |
|---|---|---|---|
| `claude` | tmux TUI | `send`：`tgmux send`＋畫面判斷回合；`observe`：transcript + hooks | 已實測 |
| `codex` | app-server + tmux TUI | JSON-RPC | 已實測 |
| `agy` | tmux TUI | `send`：`tgmux send`＋OSC 7501；`observe`：transcript + OSC 7501 | 已實測（observe） |
| `opencode` | tmux TUI | OpenCode 的 SQLite（`opencode.db`）；沒有 `sqlite3` 或 `python3` 時改用畫面差異 | 已實測（SQLite 路徑，經 python3） |
| `cursor` | tmux TUI（`cursor-agent --trust`） | 畫面差異（工具 ✓／✗、思考：通用規則） | 未實測 |
| `kimi` | tmux TUI（`PI_PROGRAM_STATUS=1`，OSC 7501） | 畫面差異 | 未實測 |
| `copilot` | tmux TUI | 畫面差異 | 未實測 |
| `gemini` | tmux TUI | 畫面差異（工具 ✓／✗、思考：Gemini 規則） | 未實測（以畫面樣本測試） |
| `grok`（profile `grok`） | tmux TUI | `send`：`tgmux send`；畫面差異 | 已實測（一輪短對話） |
| `pi` / `codebuddy` / `kiro` / `qwen`（同名 profile） | tmux TUI | 畫面差異 | 未實測（本機沒有安裝） |
| `claude-headless` / `codex-headless` | stream-json / app-server stdio | 結構化事件 | 已實測 |
| `agy-acp` / `opencode-acp` / `gemini-acp` / `qoder-acp` | ACP | 結構化事件 | agy 已實測 |

**畫面擷取型 TUI 的工具與思考**（`generic`、`cursor`、`gemini` profile）：沒有 transcript 可讀，所以從每秒的畫面差異盡力判讀，規則刻意保守——一行要同時有狀態符號和已知的工具名稱才算工具，例如 Gemini 的「✓ ReadFile package.json」「x Shell npm test」（⊷／o／? 是執行中，之後變成 ✓ 或 x 時補上結果），通用規則只認「✓／✗ + Read／Write／Edit／Bash／Shell／Grep…」。一般的「- 清單」「x = 1」不會被當成工具。思考片段取自「⠏ 主題 (esc to cancel…)」和「Thinking: …」。認出來的這些行不會再出現在回覆內文裡。可以在 agent 的 `options` 加自己的規則：`toolPattern`（正規表示式，具名群組 `status`、`name`、`args`；status 是 ✓／ok／done 算成功、✗／x／fail／error 算失敗，其他算執行中）和 `thinkingPattern`（群組 `text` 或第一個群組）。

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
| Claude 權限確認（tmux） | 同一份 `--settings` 加上 `PermissionRequest` hook：Claude 要跳權限對話框時，Telegram 出現「✅ 允許／✅ 一律允許（這個會話）／❌ 拒絕」，結果用 hook 的 `decision` 交回（2.1.346 實測）。「一律允許」套用 Claude 自己提供的 `permission_suggestions`，但一律改成只在這個會話有效（`destination: "session"`），不寫進使用者或專案的設定檔；注意 Claude 的建議有時是「這個會話改成 acceptEdits 模式」。15 分鐘沒人按就拒絕。daemon 連不上或回合已結束時 hook 不輸出，Claude 照常顯示終端對話框，原本的 Notification＋畫面選項按鈕仍是後備。不想要的話 agent 設 `"options": {"permissionHook": false}` |
| OpenCode（tmux） | tgmux 產生一個外掛 `~/.tgmux/run/opencode/tgmux-ask.js`，只透過這個 CLI 行程的 `OPENCODE_CONFIG_CONTENT` 載入（OpenCode 會和你的設定合併、外掛清單相加，不動 `~/.config/opencode`）。外掛收到 `question.asked` 就呼叫 `tgmux hook ask-opencode`，答案用 `/question/{id}/reply` 交回，「略過」用 `/reject`。外掛載入已用 `opencode debug config`（1.19.4）確認；**實際提問流程尚未用真模型跑通**（測試當下模型 API 失敗）。`"options": {"askPlugin": false}` 可關閉 |
| Cursor、Kimi | 未支援。Cursor Agent 有 `preToolUse` hook 和 AskQuestion 工具，但本機的 `cursor-agent` 無法啟動（要求安裝 Cursor IDE），無法驗證；本機沒有 Kimi CLI |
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
- 只支援 Linux，需要 `bwrap` 和非特權 user namespace；不符合時開會話會直接報錯，`tgmux doctor` 也會檢查
- 網路預設不限制。`"sandbox": {"net": false}` 會加上 `--unshare-net`（只剩 loopback，DNS 也查不到）；tgmux 的 IPC 是 unix socket，不受影響。**多數 agent 要連網路才能呼叫模型 API，斷網就跑不起來**，只適合本機模型或不需要網路的工具，所以預設開著；啟動時 log 會警告
- Codex 在 bwrap 裡：Codex 自己的沙箱（`workspace-write`）可以巢狀運作，已在 Linux 5.4 用 `codex sandbox`（0.163.0）實測：工作目錄可寫、私有家目錄被 Codex 擋成唯讀、seccomp 有啟用。巢狀需要主機允許非特權 user namespace 再巢狀一層；若你的主機不行，Codex 的指令會失敗，這時把該 agent 的 `"options": {"sandbox": "danger-full-access"}`，改由 bwrap 擋檔案系統
- macOS：改用 `sandbox-exec` 和產生出來的 profile（家目錄裡只讀得到工作目錄、CLI 狀態目錄、PATH 工具；寫入只限工作目錄、狀態目錄、暫存目錄和 tgmux 的 run 目錄；`~/.ssh` 等和其他會話的憑證一律擋；`net: false` 擋對外 IP）。**只有 profile 文字有單元測試，沒在真的 Mac 上跑過**，`sandbox-exec` 也已被 Apple 標為 deprecated

```json
{ "agents": { "claude-box": { "driver": "claude-tmux", "command": ["claude"], "sandbox": true } } }
```

## 用量帳本與 `tgmux usage`

CLI 每回合回報的 token 用量（輸入、輸出、快取讀、快取寫，有的話還有費用和上下文用量）會寫進 `~/.tgmux/usage/usage-YYYY-MM-DD.jsonl`（UTC 日期、只附加、權限 600），格式對齊 botmux 的 usage ledger：每行自帶 `recordId`、時間、會話／bot／聊天／話題、觸發的使用者 id、本回合增量和會話累計值；CLI 啟動時和第一次拿到 CLI 會話 id 時會寫一筆 `kind:"ownership"` 的零值標記。統計時依 `(bot, recordId)` 去重、排除標記，只加總增量欄位。

只記錄 CLI 自己回報的數字，不從文字估算；不回報用量的 CLI 就不會有紀錄，回覆結尾也不顯示。

### 定價與預算

tgmux **不內建任何價格**。要估算 CLI 沒回報的費用，在 config 加上 `"pricing"`（行內物件，或 `"~/.tgmux/pricing.json"` 這種檔案路徑），格式見 [`docs/pricing.example.json`](docs/pricing.example.json)：單位是每 100 萬 token 的美元，`models` 依模型 id 比對（先完全相同，再用 `*` 萬用字元，越具體越優先），對不到再看 `agents`。範例檔裡的數字只是格式示意，**請自己到供應商的價目頁核對**。估出來的金額寫在帳本的 `estCostUsd`（附上對到的 `priceKey`），和 CLI 回報的 `costUsd` 分開；`tgmux usage` 會多一欄「估算 USD」。

`"budgets"` 設每日上限（`usd` 和／或 `tokens`）：`chatDaily` 是每個聊天（含所有話題、各 bot 分開），`botDaily` 是整個 bot，`chats`／`bots` 可個別覆寫。花費＝CLI 回報的費用，沒有就用估算值；「今天」依 `timezone`。用到 `warnAt`（預設 80%）時聊天室收到一次提醒；到 100% 時目前回合會跑完，之後的新訊息（含定時任務）會被擋下並說明原因，隔天自動恢復，或由管理者在該聊天傳 `/budget override` 解除當天限制（記在記憶體，daemon 重啟就失效）。沒有回報用量也沒有價目表的 agent 不會被計入，預算擋不住它。

```bash
tgmux usage                       # 近 7 天，依日期
tgmux usage --since 30d --by agent
tgmux usage --by chat --json      # --by day|agent|chat|session|model
```

## 管理後台與網頁終端

daemon 啟動時會在 `127.0.0.1:7895` 開一個管理後台，可以看會話列表（名稱、agent、聊天／話題、目錄、狀態、attach 指令）、中斷回合、關閉會話、依日期／agent／聊天／會話／模型查看 token 用量，也能看設定（機敏欄位已遮蔽）、各 agent 的執行檔找不找得到，以及 daemon 最近的日誌。

「已關閉」分頁列出最近關閉的會話（名稱或最後一則訊息、agent、聊天／話題、關閉時間），按「恢復」就回到它原本的聊天或話題，接續同一個 CLI 會話（和聊天室 `/sessions` 的 ▶ 按鈕相同；那裡如果有進行中的會話會先被關閉，聊天室會收到通知）。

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

可寫連結的憑證放在網址的 `#` 後面，瀏覽器不會把它送到伺服器，頁面載入後也會從網址列移除。拿到可寫連結的人都能操作那個會話，請勿轉傳。畫面用 `tmux capture-pane` 擷取後經 WebSocket 傳送，前端是純 HTML，不從外部 CDN 載入任何東西。同一個會話開幾個終端視窗都只共用一個擷取迴圈（每 400ms，沒人看就停）；第一次送完整畫面，之後只送有變的列（捲動時送「上移 N 列 + 新的列」），每 15 秒補一次完整畫面，前端對不上時會自動要求完整畫面。

## 定時任務

到點時 daemon 把 prompt 送進目標聊天室（話題）的會話，沒有會話就開一個，回覆照常串流回聊天室。

```text
/schedule 每天9:00 整理昨天的 issue
/schedule 0 9 * * 1-5 檢查 CI，有紅燈才說
/schedule 每30分鐘 靜默 檢查服務，掛了才用 tgmux send 報警
/schedule list            /schedule remove <id>     /schedule pause|resume|run <id>
```

在會話裡，CLI 用 `tgmux schedule`（跟 `tgmux send` 一樣用會話自己的 secret 驗證，只看得到、改得到自己 bot 和聊天室的任務）：

```bash
tgmux schedule add "every 2h" "巡檢服務" [--name N] [--silent] [--top-level]
tgmux schedule add "2026-12-31T10:00" "發版提醒"
tgmux schedule add "7 10 * * *" "PR #123 合併後切回主幹" --until-done --deadline 2026-12-20 [--retry-every 6h]
tgmux schedule list [--all] [--json]
tgmux schedule update <id> --schedule "0 9 * * 1-5" --prompt "新內容"
tgmux schedule pause|resume|remove|run <id>
tgmux schedule done <id|self> --note "已切回主幹"
```

- **時間寫法**：5 欄 cron（`@daily` 等巨集也可以）、`every 30m`（能整除 60 分／24 時的間隔會對齊整點）、`30m`／`in 2h`（一次性）、ISO 時間、`每天9:00`、`工作日每天9:00`、`每週一10:00`、`每月1號9:00`、`每小時`、`30分鐘後`、`明天9:00`。cron 和中文寫法依 `timezone` 計算；ISO 時間沒帶時區時也用這個時區。
- **位置**：預設是建立任務的聊天室和話題；`--top-level` 改成聊天室主頁。在主機終端（會話外）要加 `--chat <id> [--thread <id>] [--bot <name>]`，可以看到、管理所有任務。
- **靜默**（`--silent`、`/schedule … 靜默 …`）：不發開始通知，串流回覆也不送出；agent 需要通知時自己 `tgmux send`。
- **直到完成**（`--until-done`）：每次執行時 prompt 末尾會附上第幾次、截止時間和標記方式；agent 確認做完後執行 `tgmux schedule done <id>`，任務才結束。一次性任務做完沒標記，就隔 `--retry-every`（預設 1 天）再跑；送出失敗 1 小時內重試。到了 `--deadline` 會做最後一次收尾執行，之後關閉為「已到期」。
- **存放**：`~/.tgmux/schedules.json`（權限 600，原子寫入），記錄下次執行時間、上次執行的時段和帳本（執行、失敗、錯過次數）。
- **重啟與補跑**：送出前就先把「下次執行時間」寫進檔案，所以 daemon 當掉或重啟都不會重複執行同一個時段（送出途中被中斷的那次記為失敗，不重送）。準點後 5 分鐘內都算準時。daemon 停機期間錯過的時段：循環任務直接跳到下一次（記為「錯過」）；一次性任務在 24 小時內會補跑一次，超過就關閉為「已錯過」；`--until-done` 任務立刻補跑一次，再接上原本的節奏。暫停期間的時段恢復後不補跑。
- 管理後台的「定時任務」分頁可以新增、編輯（表單會檢查欄位，並預覽接下來 5 次執行時間）、暫停、恢復、立即執行、刪除，每個任務有「紀錄」頁。
- 本機 socket 權限是 600，同一個系統帳號的程式（包括 agent 自己）都能連；會話範圍是為了避免誤操作，不是對抗同帳號程式的安全邊界。

### 進階選項

這些選項 `tgmux schedule add|update`、`/schedule`、管理後台都能設定，都會存進 `schedules.json`：

```bash
tgmux schedule add "0 9 * * *" "整理日報" --workdays             # 只在工作日（用假日清單檔）
tgmux schedule add "every 30m" "看部署結果" --if 'test -f deploy.done' --if-timeout 20s
tgmux schedule add "每天17:30" "產生今天的討論摘要" --new-topic    # 每次開一個新話題
tgmux schedule add "every 30m" "檢查服務，異常才報" --silent --agent codex --model gpt-5-mini
tgmux schedule add "every 1h" "巡檢" --notify-failures 3          # 連續失敗 3 次通知建立者（預設 3，0 = 不通知）
tgmux schedule add "每天9:00" "整理日報" --task-topic --reasoning-effort high   # 固定一個話題、思考強度 high
tgmux schedule add "0 18 * * 1-5" "今天的待辦" --dm --run-as 123456789          # 私訊給執行身分
tgmux schedule add "every 1h" "巡檢" --chats '-100123,-100456/7'                 # 同時送到其他聊天室
tgmux schedule add "every 30m" "看磁碟" --if 'df -h / >&3; test -f /srv/ready'   # FD 3 的輸出附在 prompt 後面
tgmux schedule claim <id>                                       # 認領任務，之後以你的身分執行
tgmux schedule update <id> --no-workdays --no-if --no-new-topic --no-agent --no-model --no-task-topic --no-dm --no-chats --no-run-as
tgmux schedule runs <id>                                         # 最近的執行紀錄
tgmux schedule preview "0 9 * * *" --workdays                    # 接下來 5 次
```

```text
/schedule 每天9:00 新話題 --workdays 整理昨天的 issue
/schedule update <id> --if 'test -f /srv/ready.flag'
/schedule runs <id>
```

- **工作日曆**（`--workdays`，或 `--calendar <名稱>` 指定日曆）：只有自動觸發的循環任務看日曆，非工作日跳過（記為「跳過」，不算失敗、不補跑）；手動執行、訊息觸發、`--until-done` 的截止收尾不看日曆；一次性任務不能用。想遇到週末補班也執行，時間要寫成每天（`0 9 * * *`），不要寫 `1-5`。tgmux 不內建任何國家的假日資料，請自己維護 `~/.tgmux/work-calendar.json`（路徑可用 config `workCalendar` 改），改了不用重啟。沒有這個檔時，`default` 日曆只按週一到週五判斷；檔案壞了、指定的日曆不存在、日期超出 `coverage` 時任務不執行並記為失敗。`tgmux schedule calendars` 會印出目前的日曆和格式：

  ```json
  {
    "version": 1,
    "calendars": {
      "default": {
        "timeZone": "Asia/Taipei",
        "workWeek": [1, 2, 3, 4, 5],
        "restDates": ["2027-01-01", "2027-02-05"],
        "workDates": ["2027-02-20"],
        "coverage": { "start": "2027-01-01", "end": "2027-12-31" }
      }
    }
  }
  ```

  | 欄位 | 說明 |
  |---|---|
  | `version` | 固定 `1` |
  | `calendars` | 日曆名稱 → 定義；名稱是 1–64 個英數、`_`、`-` |
  | `timeZone` | 選填，判斷「今天幾號」用的時區；預設用定時任務的時區 |
  | `workWeek` | 選填，平常的工作星期，`0` 是週日；預設 `[1,2,3,4,5]` |
  | `restDates` | 額外休息日（國定假日、公司假），`YYYY-MM-DD` |
  | `workDates` | 額外工作日（週末補班） |
  | `coverage` | 選填，資料確認過的日期範圍；超出範圍時不執行，提醒你補資料 |

  以上日期都是示範，不代表任何地區的實際假日。

- **Bash 前置條件**（`--if '<指令>'`）：每次執行前先在主機上用 `bash -c` 跑這個指令，exit 0 才把 prompt 送給 agent；其他 exit code 記為「跳過」。逾時（`--if-timeout`，預設 30 秒，最多 10 分鐘）或無法執行記為失敗。指令在目標會話的工作目錄、以 daemon 自己的系統帳號執行（不會切換成其他使用者，也不經過 sudo），環境變數會拿掉 `TGMUX_*`（bot token、會話 secret 都看不到），逾時整個 process group 一起砍掉。手動執行也會檢查前置條件。**風險**：這等於讓建立任務的人在主機上跑任意指令，而且不經過 agent 的沙箱；所以 agent 跑在沙箱（`"sandbox": true`）裡的會話和聊天室不能設定 `--if`，只能從主機終端或管理後台設。輸出的前 300 字會記在執行紀錄裡，不要印出機敏資料。
- **每次開新話題**（`--new-topic`，或 `/schedule … 新話題 …`）：每次執行都用 `createForumTopic` 開一個新話題（名稱是任務名稱或 prompt 開頭加日期時間），在新話題的新會話裡跑。聊天室不是 Forum 群組、或 bot 沒有「管理話題」權限時，退回任務原本的位置執行，執行紀錄會註明。
- **指定 agent／模型**（`--agent <id>`、`--model <名稱>`）：只影響這個任務自己開出來的新會話（`--new-topic` 每次都是新會話，所以每次都生效）；目標位置已經有會話時沿用它原本的 agent 和模型，執行紀錄會註明。Claude 系列用 `--model` 參數，其他 CLI 用 agent 的 `options.model`。
- **連續失敗通知**（`--notify-failures N`，預設 3）：連續失敗 N 次時通知建立者一次（私訊；對方沒私訊過 bot 時改在任務的聊天室 @ 他），成功一次後重新計算。失敗包括：送不出去、回合以錯誤結束、前置條件逾時、日曆檔壞掉。
- **執行身分**：任務以「認領者 → `--run-as <user id>` → 建立者」中第一個有效的人的身分執行：他就是這些回合的發起人（`tgmux send --dm caller` 私訊他、用量記在他名下）。這個人被移出 `allowedUsers` 後任務照樣執行但沒有身分，並且每天在任務的聊天室提示一次，附「🙋 認領」按鈕；別人按下（或 `/schedule claim <id>`、`tgmux schedule claim <id>`）就成為新的執行身分。`--run-as` 只能在主機終端或後台設定。
- **權限分級**（config `schedule.permissions`）：`create`（`allowed`｜`admins`，誰能建立）、`manage`（`allowed`｜`creator`｜`admins`，誰能修改、暫停、刪除；預設 `creator`：建立者、認領者和管理者）、`claim`（`allowed`｜`admins`，誰能認領失去身分的任務；身分還有效時要有 manage 權限才能認領）。`admins` 是空的時，所有 `allowedUsers` 都算管理者。會話裡的 `tgmux schedule` 用目前回合發起人的身分判斷；沒有發起人的回合（例如任務自己的回合）只能對 `self` 做 pause／remove／done。
  ```json
  "schedule": { "permissions": { "create": "allowed", "manage": "creator", "claim": "allowed" } }
  ```
- **任務專屬話題**（`--task-topic`，或 `/schedule … 專屬話題 …`）：第一次執行時開一個話題（名稱是任務名稱），之後每次都在同一個話題、同一個會話裡跑；話題被刪掉時自動重開，執行紀錄會註明。和 `--new-topic`（每次一個新話題）只能選一個。
- **私訊投遞**（`--dm`，或 `/schedule … 私訊 …`）：每次執行都送到執行身分的私聊（對方要先私訊過 bot）。沒有執行身分時不能設定。
- **綁定多個聊天室**（`--chats '-100123,-100456/7,42'`，主機終端或後台設定）：同一個任務每次執行時也送到這些聊天室（`chatId[/話題 id]`，最多再綁 4 個，私聊對象必須在 `allowedUsers`），每個位置各自的會話分別執行；部分失敗時執行紀錄寫明哪些失敗，全部失敗才算失敗。`--no-chats` 取消。不能和 `--dm`、`--task-topic` 並用。
- **前置條件附加資訊（FD 3）**：`--if` 的指令寫到 file descriptor 3 的內容（最多 8000 字）會附在 prompt 後面，標成「前置條件補充資訊（FD 3）」，例如 `--if 'df -h / >&3; test -f ready'`。stdout／stderr 仍然只進執行紀錄。**注意**：FD 3 的內容會直接送給模型，不要寫機敏資料。
- **思考強度**（`--reasoning-effort low|medium|high|xhigh|max|minimal`，`--no-reasoning-effort` 取消）：和 `--agent`／`--model` 一樣只影響任務新開的會話。Claude 用 `--effort`（不支援 `minimal`），Codex 用 app-server 的 `model_reasoning_effort` 設定（不支援 `xhigh`、`max`）；其他 CLI 不支援，指定了 agent 時會拒絕。
- **執行紀錄**：每個任務保留最近 50 次（`~/.tgmux/schedule-runs.json`，權限 600）：開始時間、觸發方式（排程、補跑、手動、訊息觸發）、狀態（完成、失敗、跳過、中斷）、耗時（等到 CLI 回合結束；30 分鐘內沒結束記為已送出）、執行位置、說明，以及開始通知訊息的連結（超級群才有 t.me 連結）。`tgmux schedule runs <id>`、`/schedule runs <id>`、後台「紀錄」頁都看得到。

### 訊息觸發

```bash
tgmux schedule add --on-message '部署失敗|deploy failed' "查一下失敗原因，整理給大家" [--from-bot ci] [--max-per-hour 6] [--debounce 30s]
tgmux schedule add "0 9 * * *" "每日巡檢" --on-message '巡檢一下'     # 定時和訊息觸發可以並用
tgmux schedule add --on-message '.' "照需求取數" --trigger-include '取數,撈資料' --trigger-exclude '測試' --max-per-day 20
tgmux schedule update <id> --no-on-message
```

```text
/schedule --on-message '部署失敗' 查一下失敗原因
```

- 任務所在的聊天室（任務綁了話題時只看那個話題）裡，有訊息符合正規表示式（不分大小寫）就執行一次任務的 prompt。觸發的訊息以 JSON 附在 prompt 後面，標明是「不可信的資料」，要做什麼以任務內容為準。
- 會被比對的訊息：`allowedUsers` 裡的人、同一個 daemon 的其他 bot 發的訊息（含它們的回覆，等串流結束後才比對），以及這個 bot 的 `allowedBots`。群裡其他陌生人的訊息不會觸發。`--from-bot <名稱|@username|id>` 只看某一個 bot。
- 不會自己觸發自己：任務所屬 bot 自己發的訊息一律不算。
- 要有建立者：在 Telegram 建立的任務記錄發訊息的人；在會話裡用 `tgmux schedule` 建立的記錄目前回合的發話人；在主機終端或後台建立時要加 `--creator <Telegram user id>`（必須在這個 bot 的 `allowedUsers` 裡）。建立者之後被移出 `allowedUsers`，觸發就停止。
- 防洪：`--debounce`（預設 30 秒）內符合的多則訊息合併成一次執行（最多附 5 則）；每個任務每小時最多 `--max-per-hour` 次（預設 6，最多 60），同一個聊天室／話題所有任務合計每小時最多 20 次，超過時在聊天室提示一次；任務還在執行時，新的觸發會等它結束再跑（最多等 10 分鐘）。這些限制也擋住兩個 bot 互相觸發的無限迴圈。
- **關鍵字過濾**：`--trigger-include '取數,報表'` 要再包含其中一個關鍵字、`--trigger-exclude '測試'` 包含任一個就不觸發（不分大小寫，逗號分隔，各最多 20 個），在正規表示式之後判斷。
- **每日上限**：`--max-per-day N`（最多 500）：任務 24 小時內最多觸發 N 次，計數存在任務裡，重啟不歸零。
- **引用的附件**：觸發的訊息是回覆（引用）別的訊息時，資料區會附上被引用訊息的編號、作者、內容；被引用的訊息有檔案時，執行時會下載，路徑一併附上（下載失敗時註明原因）。
- 不寫時間只寫 `--on-message`，就是只靠訊息觸發的任務；暫停後訊息也不會觸發。一次性任務和 `--until-done` 任務不能設訊息觸發。
- Telegram 的限制：群組裡的 bot 預設開著隱私模式，只收得到指令、@它 和回覆它的訊息，其他人的一般訊息收不到，也就無法觸發。要比對所有訊息，請在 @BotFather 關掉隱私模式，或把 bot 設為群組管理員（見下方「群上下文共享」）。同一個 daemon 的 bot 發的訊息不受影響，在 daemon 內部直接比對。

## 一個需求一個空間：`/g`

`/g <名稱>`（也可以寫 `/group`）幫一個需求開一個專屬空間，**整個空間就是一個 CLI 會話**，裡面不用 @ bot 就會回答。對齊 botmux 的「一鍵新建會話群」。

Telegram bot 不能自己建群組（Bot API 10.5 沒有任何建群的方法），所以 `/g` 有三種後端，用法一樣（`group.backend`，或每次用 `/g --space topic|group|real`）：

| | 話題（`topic`） | 自己建的群組（`request_chat`，預設） | 真群組（`mtproto`，選用） |
|---|---|---|---|
| 建出來的是 | Forum 超級群組裡的一個新話題 | 你在 Telegram 自己的選群選單裡建立（或選擇）的群組 | 一個新的超級群組 |
| 需要 | 一個開啟話題的「工作區」群組，bot 是可管理話題的管理員 | 不需要：bot 在私聊給你一個按鈕 | `tgmux group login`：用**你自己的 Telegram 帳號**建群 |
| 其他 bot（`--agents`） | 已經在工作區裡的 bot | 回執裡附一鍵「加入群組」連結（bot 不能拉 bot） | 自動加進新群並設為管理員 |
| 回執 | 話題的 t.me 連結 | 加群邀請連結 | 加群邀請連結 |

**自己建的群組（`request_chat`，預設）**：`/g <名稱>` 會在你和 bot 的私聊送出一個鍵盤按鈕（Bot API `KeyboardButtonRequestChat`）；Telegram 只在私聊顯示這種按鈕，所以在群組裡下 `/g` 會請你到私聊。點按鈕選「建立新群組」（或你自己的群組），Telegram 會以要求的管理員權限把 bot 加進去，並告訴 tgmux 是哪個群（`chat_shared`）。之後整個群組就是一個會話，和真群組一樣。`/g` 有給名稱就改成那個名稱，否則保留你在 Telegram 裡取的群名。按 `✖️ 取消建群` 會取消；按鈕一天內有效。

想用 forum 話題？單次用 `/g --topic <名稱>`（或 `--space topic`），或設定 `"group": { "backend": "topic" }` 把話題改回預設。

### 話題模式：設定工作區

1. 在 Telegram 建一個群組 → 群組設定 → 開啟「話題（Topics）」
2. 把 bot 加進去並設為管理員，至少勾選「管理話題」
3. 在那個群組傳 `/workspace`（只有 `admins` 能用），或在 `config.json` 寫 `"group": { "workspaceChatId": -100… }`；`tgmux setup` 也會問，`tgmux setup -y --workspace-chat <id>` 可以腳本化

`/g` 會開在哪裡：在 Forum 群組裡傳就開在那個群組；其他地方開在工作區；沒有工作區時，私聊會開私聊話題（要在 @BotFather 開 Threaded Mode）。都不行時會回覆上面三個步驟。`tgmux doctor` 會檢查工作區有沒有開話題、bot 有沒有管理話題權限。

### 用法

```text
/g 卡片競態 bug                          開一個叫「卡片競態 bug」的話題，等你在裡面說需求
/g                                      名稱先用「新會話 MM/DD HH:mm」，第一則訊息後自動起標題
/g --start 排查購物車價格顯示錯誤          正文就是任務：建好就開工，標題自動產生
（引用一則訊息）/g --start                 任務是被引用的那則訊息
/g 支付重構 --agents codex --dir ~/pay --branch feat/refactor
```

| 選項 | 作用 |
|---|---|
| `--start` / `--no-start` | 正文當任務直接開工／只建不開工（覆蓋 `autoStart`） |
| `--agents a,b` / `--no-agents` | 一起帶上這個 daemon 的其他 bot（名稱、@username 或 id）；在指令裡 @ 它們也一樣。沒 @ 誰的訊息由建立的 bot 回答，@ 誰就是誰接手 |
| `--dir <路徑>` | 綁定工作目錄：空間裡每個 bot 開會話都用它 |
| `--branch <分支>` | 從 `--dir`（或目前目錄）的倉庫建 git worktree 並綁定。會檢查：倉庫存在、分支名稱合法、分支沒有在別的 worktree 使用、目標路徑不存在（絕不覆蓋）。預設放在 `<倉庫>-worktrees/<分支>`，可用 `group.worktreeDir` 改 |
| `--space topic\|group\|real` | 這次用話題／選單裡自己建的群組／真群組（`--topic`、`--real` 是簡寫） |
| `--color <顏色>` | 話題圖示顏色：blue、yellow、purple、green、pink、red（預設輪流） |
| `--tag <標籤>` / `--no-tag` | 顏色名稱（或 Telegram 話題圖示裡有的 emoji）設定話題圖示；其他文字當名稱前綴 `[標籤]`，自動起標題時也會保留 |
| `--avatar name\|<圖片>\|<emoji>\|off` | 群組頭像：名稱縮寫（需要 `@napi-rs/canvas`）或主機上的 `.jpg`／`.png`。話題不能設圖片，只能用 emoji 圖示 |
| `--card` / `--no-card` | 在新空間釘選一張專案進度卡（和 `/project` 同一張），bot 用 `tgmux project` 更新 |
| `--role-profile <名稱>` | 新群組裡每個 bot 套用這組 `/role profile` 裡自己的條目（只用在真群組：角色是整個聊天室共用的） |
| `--` | 之後的內容都算名稱或任務 |

- 選項只認第一行，第二行起原樣當任務；值有空白就加引號。缺值、重複的選項、找不到的 bot、不合法的分支都會在建立前報錯。
- `--start` 時首輪輸入是你的原話加上來源（來源聊天、訊息 id、話題、被引用的訊息內容），不帶原會話的上下文；被引用的訊息和帶附件的指令訊息會轉發進新空間。
- 回執回到你下指令的地方：話題連結或邀請連結（在群組裡下指令，連結就發在那個群組）。
- 多個 bot 都在同一個群時，第一個被 @ 的 bot 負責建立；沒有 @ 時由 `bots` 裡排最前面、而且在這個群的 bot 負責。

**自動標題**：沒給名稱時，用一次性、便宜的 CLI 呼叫產生不超過 20 字的標題並改話題名（真群組改群名），同時改 tgmux 的會話名稱。Claude 用 `claude -p --model haiku`（不載入工具、MCP，不存會話），Codex 用 `codex exec`，Antigravity、OpenCode、Gemini 用各自的單次模式；子行程的環境變數會先清掉 `TGMUX_*`、`BOTMUX_*`、`CLAUDECODE`、`CLAUDE_CODE_*`，有逾時。失敗會在之後的訊息重試（間隔至少 30 秒、2 分鐘，共三次），最後退回取前 20 字。agent 開了沙箱、`group.autoTitle.enabled: false`、或 CLI 沒有單次模式時，直接用前 20 字。有人手動改過話題名稱／群名後就不再自動改。

```json
"group": {
  "backend": "topic",
  "workspaceChatId": -1001234567890,
  "iconColor": "auto",
  "autoTitle": { "enabled": true, "maxLen": 20, "timeoutMs": 45000 },
  "worktreeDir": "~/worktrees"
}
```

`autoTitle.command` 可以換成任何單次指令（提示詞會接在最後一個參數）。

**每個 bot 的預設值**（`bots[].groupCreation`，指令裡的選項優先）：

```json
{ "name": "main", "groupCreation": { "agents": ["codex"], "autoStart": true, "dir": "~/projects/app", "backend": "auto", "privateReplyMode": "chat", "tag": "ops", "avatar": "name", "card": false, "roleProfile": "collab-main" } }
```

**在 `/g` 空間裡**：

- `/invite all`：產生邀請連結，私訊給 `/g` 來源聊天裡發過言的人（沒按過 bot「開始」的人 bot 無法私訊，回覆會告訴你幾人沒收到）。話題的話，私訊裡另附加入工作區群組的連結。
- `/dismiss`：在話題裡會關閉它的會話並關閉話題（訊息保留、不會退出工作區）；在群組裡會關閉這個 daemon 所有 bot 的會話並退出。bot 不能刪除群組；用你帳號建的群組可用 `/dismiss delete` 以那個帳號刪除。兩者都只有空間的建立者或管理者能用。

**Dashboard**：協作 →「建立群組」是同一張表單（bot、空間、名稱、任務、其他 bot、目錄、分支、標籤、頭像、角色配置集、專案卡），效果和在你和 bot 的私聊下 `/g` 一樣：回執、選群按鈕、私聊話題都在那裡。

### `/t`、`/tw`：在目前的 Forum 群組開話題

- `/t <標題>`：在這個群組（或開了話題的私聊）開一個新話題和新會話，沿用目前的目錄和 agent；換行後寫任務就直接開工。不寫標題時先用「新會話 MM/DD HH:mm」，再自動起標題。
- `/tw <標題>`：同上，但先從目前目錄的倉庫建一個 git worktree（`--branch` 指定分支，不指定時用 `tgmux/<MMDD-HHmm>-<標題>`）。
- 也接受 `--dir`、`--branch`、`--color`。

### 私聊模式：`/reply-mode`

| 指令 | 效果 |
|---|---|
| `/reply-mode chat`（預設） | 整個私聊一個連續會話 |
| `/reply-mode topic` | 每則頂層私聊訊息開一個私聊話題和獨立會話；在話題裡回覆就接著那個會話（需要 Threaded Mode，否則會提示並改用一般私聊） |
| `/reply-mode group` | 每則頂層私聊訊息都像 `/g --start` 一樣開一個專屬空間並開工 |
| `/reply-mode inherit` | 回到 bot 的預設（`groupCreation.privateReplyMode`） |

Telegram 的指令不能有 `-`，所以選單裡是 `/reply_mode`；直接打 `/reply-mode` 也可以。

### 真群組模式（選用，用你自己的帳號）

```bash
tgmux group login     # api_id / api_hash（https://my.telegram.org）、手機號碼、登入碼、兩步驟驗證密碼
tgmux group status
tgmux group logout    # 撤銷 Telegram 端的 session 並刪除本機副本
```

登入後設定 `"group": { "backend": "mtproto" }`（或 `"auto"`：有登入就用真群組），或每次用 `/g --real`。`/g` 會用你的帳號建一個超級群組（`channels.createChannel`，megagroup）、把 bot 加進去並設為管理員（看得到所有訊息，不受隱私模式影響；可改群名、管理話題、邀請人，不能加管理員）、匯出邀請連結回給你。tgmux 記錄哪些群是這樣建的，整個群就是一個會話。這個模式需要一個 MTProto 函式庫，自行安裝、用到時才載入：[teleproto](https://www.npmjs.com/package/teleproto)（建議：gramjs 維護中的分支）或 [gramjs](https://github.com/gram-js/gramjs)（npm 套件 `telegram`，上游已封存）。tgmux 先試 `teleproto` 再試 `telegram`；teleproto 保留 tgmux 用到的 gramjs 呼叫、讀得懂 gramjs 的 session 字串，換過去不用重新登入（`npm uninstall telegram && npm install teleproto`）。只支援 SOCKS 或 MTProxy，不支援 HTTP proxy：需要時設 `group.mtproto.proxy`（`{ "ip", "port", "socksType": 5 }`）或 `group.mtproto.useWSS: true`（teleproto 會改用它的 WebSocket transport）。

**風險，請先看完再開**：

- 登入後的 session 等同**你帳號的完整權限**（能讀你所有聊天、用你的身分發訊息）。tgmux 只用它建群和加 bot，session 只以加密方式存在 secret store（`tg-user-session`），不寫日誌、不顯示；但同一個系統帳號下的程式（包括 AI CLI 本身）理論上都能解密，請不要在共用或不信任的主機上登入。
- Telegram 對用戶帳號建群、邀請有頻率限制（flood wait），濫用或被檢舉可能讓帳號受限甚至被封；同一帳號能加入的群組數也有上限。tgmux 遇到限流會直接回報要等多久，不會自動重試。
- 這是自動化操作個人帳號（userbot），使用前請自行確認符合 Telegram 的服務條款。預設關閉，只有你執行 `tgmux group login` 並設定 backend 後才會用。
- 不用時執行 `tgmux group logout`，或到 Telegram 設定 → 裝置 結束名為 tgmux 的工作階段。

## 多 bot 協作

一個 daemon 可以同時跑多個 Telegram bot，每個 bot 綁不同的預設 agent。把它們拉進同一個群，就能一個寫、一個審。

```json
"bots": [
  { "name": "main", "defaultAgent": "claude" },
  { "name": "codex", "defaultAgent": "codex", "defaultCwd": "~/projects/app" }
]
```

- 每個 bot 的 token 存在加密 secret 裡：第一個 bot 沿用 `bot-token`，其他是 `bot-token-<name>`（可用 `tokenSecret` 改名），用 `tgmux secret set bot-token-codex` 寫入，或設環境變數 `TGMUX_BOT_TOKEN_CODEX`。
- 每個 bot 可以有自己的 `allowedUsers` 和 `admins`（沒寫就用全域的；見「管理者指令」）。
- 會話、偏好（`/cd`、`/agent`）和訊息紀錄都按 bot 分開：同一個話題裡兩個 bot 各有各的會話。會話鍵是 `<bot>/<chatId>:<threadId>`；舊版單 bot 的狀態啟動時自動歸到第一個 bot。沒設定 `bots` 時這個 bot 叫 `main`，所以從單 bot 改成多 bot 時，第一個 bot 的 `name` 請用 `main`，既有會話才接得上。
- `/sessions`、`/resume`、`/fork` 只看得到、恢復得了目前這個 bot 的會話；`/cot` 和 `/usage` 也是按 bot 計算。
- 沒有 `bots` 欄位時行為和以前一樣。
- 新增 bot 最簡單的方法：`tgmux setup --add-bot`（互動式），或 `tgmux setup -y --add-bot codex --token-stdin --agent codex < token.txt`。它會驗證 token、存成 `bot-token-<name>`、把 bot 加進 `bots`（原本沒有 `bots` 時，現有的 bot 記成 `main`），並提醒隱私模式；完成後 `tgmux restart`。`tgmux setup` 最後也會問要不要再加一個 bot。

在會話裡：

```bash
tgmux bots                              # 這個 daemon 有哪些 bot、在不在這個聊天室
tgmux handoff codex <<'MSG'
交接：
- 目前結論：支付回調逾時集中在 09:00–09:10
- 上下文：服務 pay-gateway，最近一次變更 PR #1234
- 期望下一步：判斷要不要回滾 #1234
- 完成標準：給出根因和回滾決定
MSG
```

`tgmux handoff` 會由目前的 bot 在同一個聊天室／話題發一則看得到的交接訊息（@ 對方），同時在 daemon 內部直接把內容送進對方 bot 在這個話題的會話，對方的回覆照常串流回來。對方 bot 不在這個聊天室時會拒絕。同一個話題 10 分鐘內最多交接 12 次，避免兩個 bot 無限互丟。交接主要用在群組：私聊的話題是每個 bot 各自的，跨 bot 不通。

### 群上下文共享

每個 bot 都會記錄它在群組裡看得到的訊息（包括沒有 @ 它的），存在訊息紀錄裡。之後在某個群組或話題叫到它時，prompt 前面會先附上一段「群組近況」：它上次在這裡發言之後、它沒參與的訊息，從舊到新，標明是誰說的（人名／@username，其他 bot 標成「（bot）」），不包括它自己的訊息和斜線指令。同一個 daemon 其他 bot 的回覆和它們看到的訊息也會算進來，所以就算這個 bot 開著隱私模式，只要有一個 bot 看得到，大家都能補上。

```json
"groupContext": { "enabled": true, "maxMessages": 20, "maxChars": 4000 }
```

- **每個群組各自開關**：`/context-sharing on|off` 只改這個群組（存在 state.json，記稽核），`/context-sharing default` 改回跟全域設定，不帶參數顯示目前狀態。全域 `enabled: false` 時也可以只對某幾個群組打開。
- **編輯與刪除**：使用者編輯過的訊息，近況裡顯示編輯後的內容（`edited_message` 會更新紀錄）。Telegram Bot API **不會**通知 bot 訊息被刪除，所以刪掉的訊息仍會出現在近況和紀錄裡，這是平台限制，無法做到。
- 只在群組生效（私聊沒有東西會錯過）；只往回看 7 天；超過 `maxMessages` 則或 `maxChars` 字時保留最新的，並註明省略了幾則。單則訊息最多 600 字。
- 這段文字會算進模型的輸入 token；不想要時設 `"enabled": false`。訊息紀錄關掉（`history.enabled: false`）時這個功能也不會作用。
- **Telegram 隱私模式**：bot 在群組裡預設只看得到指令、@它 和回覆它的訊息。要讓它看到所有訊息，在 @BotFather 傳 `/setprivacy` → 選 bot → `Disable`（改完要把 bot 移出群組再加回來才生效），或把 bot 設為群組管理員。`tgmux doctor` 會用 `getMe` 的 `can_read_all_group_messages` 檢查每個 bot，`/introduce` 在群組裡也會提醒。

`/introduce` 讓 bot 在聊天室裡自我介紹：它用哪個 agent、能做什麼、在群組裡怎麼叫它、同一個 daemon 還有哪些 bot（以及在不在這個聊天室）。多個 bot 剛加進同一個群時各傳一次，大家就知道該叫誰。

**其他機器上的 bot（hub 名冊）**：設定了 `hub` 的 daemon 會在啟動後和每 10 分鐘把自己的 bot（名稱、username、預設 agent、`capabilities`、`description`）登記到 hub，`tgmux bots` 和 `/bots` 會多列一段「其他機器」，30 分鐘內沒更新的標成「離線」。只看得到 hub token 範圍（`--bot`）內的 bot；名冊是各 daemon 自己回報的，只用來讓人和 agent 知道有誰可以叫，不是授權依據。`tgmux bots --local` 只列本機。

```jsonc
"bots": [{ "name": "main", "capabilities": ["review", "ops"], "description": "審 PR、看監控" }],
"hub": { "url": "https://hub.example.com", "machineName": "build-box", "roster": true }
```

**跨 daemon 的 bot**：Telegram bot 預設看不到其他 bot 的訊息。Bot API 10.0（2026 年 5 月）起可以在 @BotFather 為 bot 開啟 bot 對 bot 通訊（兩邊都要開）。開啟後，把對方 bot 的 user id 加進自己這個 bot 的 `allowedBots`，對方 @ 你的 bot 或回覆它的訊息就會被當成一般請求處理。同一個 daemon 裡的 bot 不需要這個設定：它們的交接走內部傳遞，彼此經由 Telegram 收到的訊息一律忽略，不會重複處理。

## Workflow

把多步驟的工作寫成一張流程圖（DAG）：沒有依賴的節點並行，節點可以帶條件分支、迴圈、人工核准，上游的輸出自動交給下游。模型和 botmux 的 v3 workflow 相同，落在 Telegram 上。定義放在 `~/.tgmux/workflows/<名稱>.json`（流程庫；config `workflows.dir` 可改），也可以用 `/workflow new <目標>` 讓 agent 現場起草。

```json
{
  "description": "調研 → 審查 → 修到測試通過 → 核准後公告",
  "params": { "repo": { "default": "." } },
  "nodeTarget": "here",
  "concurrency": 3,
  "nodes": [
    { "id": "research", "title": "調研", "prompt": "調研 {{params.repo}} 的現況", "target": "topic" },
    { "id": "spec", "title": "規格", "bot": "writer", "prompt": "寫規格", "target": "topic" },
    { "id": "review", "depends": ["research", "spec"], "prompt": "審查", "result": { "verdict": { "enum": ["ok", "fix"] } } },
    { "id": "fix", "depends": [{ "from": "review", "when": { "field": "verdict", "equals": "fix" } }],
      "type": "loop", "maxIterations": 3, "until": { "node": "test", "field": "pass", "equals": true }, "output": "code",
      "body": [
        { "id": "code", "agent": "codex", "effort": "high", "cwd": "~/src/app", "prompt": "照審查意見修（第 {{loop.iteration}} 輪）\n{{loop.feedback}}" },
        { "id": "test", "depends": ["code"], "prompt": "跑測試", "result": { "pass": { "type": "boolean" } } }
      ] },
    { "id": "announce", "depends": ["review", "fix"], "trigger": "any", "send": "完成：{{nodes.fix.output}}", "gate": true }
  ]
}
```

```text
/workflow list                         /workflow show <名稱>
/workflow run <名稱> repo=api 補充說明    /workflow status [runId]   /workflow runs   /workflow cancel <runId>
/workflow new 調研三家競品的定價，整理成對比表    （/workflow <目標> 也可以）
/workflow save <runId|last|草稿ID> <名稱>   /workflow clone <名稱> <新名稱>   /workflow delete <名稱>
/workflow approve|reject <runId> <節點>     /workflow edit <runId> <節點> <內容>
/workflow retry <runId> [節點]   /workflow skip <runId> <節點>   /workflow grant <runId> [節點]
```

```bash
tgmux workflow validate my.json                     # 不需要 daemon，印出流程圖摘要
tgmux workflow run review-fix --param repo=api --input "看 #123"   # 在會話裡：目前的聊天室／話題
tgmux workflow run review-fix --chat -100123 --thread 7            # 主機終端要指定位置
tgmux workflow draft <草稿ID> --file spec.json      # agent 送草稿（也可 --stdin）
tgmux workflow status|runs|cancel|approve|reject|edit|retry|skip|grant|save|clone|delete …   # tgmux workflow --help
```

- **節點**：`prompt`（agent 節點：送進會話、等回合結束，輸出是這個回合的最終答覆；send 模式下就是最後一則 `tgmux send --response-kind final`）、`send`（發一則訊息）、`type: "gate"`（只有人工決定，按鈕選項就是輸出）、`type: "loop"`。每個 agent 節點可指定 `bot`、`agent`、`model`、`effort`、`cwd`（後四個只在新開的會話生效）、`timeout`（預設 30 分鐘）、`retries`（0–3 次自動重試）。
- **落點**：`target: "here"`（預設，跑這個流程的聊天室／話題）或 `"topic"`：在 forum 群組為節點開一個新話題，裡面有節點卡（狀態原地更新），會話是全新的。`nodeTarget` 設全流程的預設；`topic: "new"` 讓進度板本身開在新話題。同一個 bot 在同一個聊天室／話題只有一個會話，所以落在同一處的節點會輪流跑；要真正並行就用不同 bot 或 `"topic"`。有人正在跟那個會話說話時，節點會等它閒下來。
- **依賴與分支**：`depends` 是節點 id 或 `{ "from": id, "when": 條件 }`（條件不成立，那條邊就不算）。`trigger`：`all`（預設，全部完成）、`any`、`{"quorum": N}`、`done`（不論成敗都等它們結束）。不滿足就略過，不花錢。條件寫法 `{ "node": id, "contains"|"matches"|"equals"|"notEquals"|"gt"|"gte"|"lt"|"lte"|"status": … }`，`field` 測結構化結果的欄位，`param` 測參數，`"not": true` 反過來；節點層的 `when` 不成立就略過，`abortIf` 成立就中止整個流程。
- **結構化結果**：`result: { "欄位": { "type": "string|number|boolean", "enum": [...] } }` 會要求 agent 在答覆最後附一個 ```json 區塊；缺欄位、型別不對時節點受阻。模板用 `{{nodes.ID.result.欄位}}`。
- **輸出傳遞**：`{{nodes.ID.output}}`、`{{nodes.ID.choice}}`、`{{nodes.ID.status}}`、`{{prev.output}}`（第一個依賴）、`{{inputs}}`、`{{input}}`、`{{params.X}}`、`{{loop.iteration}}`、`{{loop.feedback}}`、`{{loop.prev.ID.output}}`、`{{run.id}}`。prompt 沒引用上游時，直接依賴的輸出會自動附在後面（`inputs: false` 關掉，或列出要哪些）。只能引用依賴鏈上的節點，`validate` 會檢查；超過 8000 字截斷。
- **迴圈**：`body` 是一張小流程圖，每輪跑完看 `until`（測 body 裡的節點）；成立就結束，輸出是 `output` 指定的節點（預設 `until` 的節點），不成立就把結果當 `{{loop.feedback}}` 再跑一輪。跑滿 `maxIterations`（最多 20）就受阻，卡片上有「➕ 追加 1 輪」「✅ 用最後結果」「⏭ 略過」。body 裡不能有人工關卡或巢狀迴圈。
- **人工關卡**：`gate: true` 或 `{ "prompt": "…", "options": ["A", "B"], "approvers": [使用者ID], "edit": true }`。節點開始前在進度板所在處發核准卡：「✅ 通過」（或各選項）、「❌ 拒絕」、「✏️ 修改」（回覆那則訊息寫修改內容：send 節點換掉訊息，agent 節點附上修改指示，之後再按一次核准）。拒絕時節點記為「已拒絕」，依賴它的節點略過。
- **受阻與退回**：節點失敗時依 `onError`：`block`（預設，發受阻卡：🔄 重試／⏭ 略過／⏹ 取消）、`fail`（整個流程失敗）、`continue`（記失敗、繼續）。`revisitTo: ["上游id"]` 讓節點在 JSON 結果放 `"revisit": "<id>", "reason": "…"` 把上游連同它的下游打回重做，原因會附在上游下一次的 prompt；次數上限 `revisitBudget`（預設同一對 1 次、整個流程 8 次），用完時受阻卡上可以「➕ 准許回溯 +1」或「➡️ 不退回，繼續」。失敗、取消或中斷的流程可以 `/workflow retry` 從失敗處重新開始。
- **進度板**：開始時發一則，之後原地編輯（節點狀態、輪數、選擇、話題連結、耗時）；結束時若不是成功另發一則結果。核准卡、受阻卡的按鈕在 daemon 重啟後照樣有效。
- **接續**：每個執行存成 `~/.tgmux/workflow-runs/<runId>.json`（權限 600，最近 200 個）。daemon 重啟後自動接續：當時在跑的節點以新一次嘗試重跑，等核准或受阻的維持原狀。舊版的 `workflow-runs.json` 會在第一次啟動時匯入。
- **即興流程（`/workflow new`）**：把目標交給這個聊天室的 agent，它先一次一題釐清需求（附建議答案），再把流程寫成 JSON、用 `tgmux workflow draft <ID> --file …` 送出；格式錯誤會直接回給它修。聊天室裡出現確認卡（流程圖摘要＋「▶️ 開始執行」「✏️ 修改」「💾 存到流程庫」「✖️ 取消」），按開始才會跑。和 botmux 不同的是需求確認和編排是同一個 agent 對話，只有一道確認關卡。
- **流程庫**：`/workflow save` 把某次執行（或草稿）實際用的定義存成檔案，`clone`、`delete` 管理。Telegram 上只有管理者（沒設 `admins` 時是所有允許的使用者）能改流程庫；會話裡的 agent 不能改，只能送草稿。
- **管理後台**：Workflow 分頁有流程庫（檢視、JSON 編輯與檢查、執行、複製、刪除）、草稿、執行紀錄；點開一次執行可以看流程圖（SVG）、時間軸、每個節點的每次嘗試（prompt、輸出、錯誤），並直接核准／拒絕／重試／略過／追加。唯讀登入看不到 prompt、輸出和參數。API 見 [docs/dashboard-api.md](docs/dashboard-api.md)。
- **格式相容**：v1 的 `steps` 格式照常可用，讀進來時自動升級成依序相依的節點（`trigger: "done"`、`onError` 預設 `fail`，行為和以前一樣）。
- **限制**：同時最多 `workflows.maxConcurrent`（預設 5）個執行中的流程，每個流程同時最多 `concurrency`（1–8，預設 3）個節點。最多 50 個節點。`/workflow run` 的發起人就是每個節點回合的發起人。沒有 botmux 的「執行中改流程（版本）」、對外動作節點裡的建定時任務、節點交接給群裡其他 bot 的回報指令（`botmux report`）和側邊欄 H5 檢視。

## 整合：hooks、Trigger API、Webhook、無聊天室會話、語音

詳見 [docs/integrations-api.md](docs/integrations-api.md)：

- **Hooks**（`$TGMUX_HOME/hooks.json`）：會話開始／結束、每輪結束、工具呼叫、加入群組等事件執行你的指令或 HTTP；`prompt.submit`、`chat.bot_added` 可以同步攔截。
- **Trigger API**（`tgmux api token add`）：`POST /api/trigger` 從腳本或 CI 開一輪，支援同步等結果、非同步輪詢、冪等鍵；外部資料一律包成不可信內容交給 CLI。
- **Webhook**（`tgmux webhook add`）：令牌或 HMAC 驗證、防重放、呼叫紀錄（遮蔽敏感欄位），可固定聊天室、由請求指定、或每個事件開一個話題。
- **無聊天室會話**（`tgmux session start|send|wait|bind|publish`）：在終端或 CI 跑一輪，之後可以綁到某個聊天室繼續。`tgmux serve --api-only` 只跑 API、不連 Telegram。
- **語音**：語音訊息自動轉文字；`/tts` 把上一則回覆念成 5 句內的語音摘要。可接 OpenAI 相容服務、whisper.cpp、edge-tts、piper 或自訂指令。
- **接入已在跑的 CLI**：`/adopt` 列出本機 tmux 裡的 CLI 與最近的 Claude／Codex 對話；`/detach` 斷開，原 CLI 不受影響。
- **Skills 與提示詞**：`tgmux skills add`、`tgmux prompt set`；後台「自訂」頁可改內建提示詞與 skill，有快照可回滾。
- **自動恢復**：暫時性錯誤自動續跑、額度用完換備援 agent（`recovery`）；`resources` 限制同時執行數與最低可用記憶體。

## 架構

```
Telegram ──long polling──▶ tg.ts ──▶ manager.ts ──▶ runners/stream.ts  (claude -p, stream-json)
   ▲                                   │   ▲        runners/tmux.ts    (tmux + transcript + hooks)
   └──── reply.ts (throttled edits) ◀──┘   │
                                  ipc.ts ◀─┴── `tgmux send` / `tgmux hook`  (unix socket + per-session secret + per-turn token)
```

- `reply.ts` 加 `status.ts`：回覆的狀態列、工具時間軸、思考片段、長時間無進展、子任務數；`rich.ts`：Rich Messages；`display.ts` 加 `screenshot.ts`：tmux 畫面截圖（PNG 或文字，含游標、連結、copy mode、缺字替換）；`tui-scrape.ts`：畫面擷取型 TUI 的工具與思考判讀。
- `dashboard/termhub.ts`：網頁終端共用擷取迴圈與逐列差異更新。

- 會話鍵是 `<bot>/chatId:threadId`。狀態存在 `~/.tgmux/state.json`（權限 600）。
- 子行程拿不到 bot token：`TGMUX_*`、`BOTMUX_*`、`CLAUDECODE*` 這些環境變數會先清掉。tmux 模式使用獨立的 socket（`tmux -L tgmux`）。
- `tgmux send` 和 hook 呼叫都要帶每個會話各自的 secret（對聊天室動作的指令再加上每回合憑證），只能操作自己的會話。

## 安全

bot 能在你的機器上執行指令，等於一個遠端 shell。`allowedUsers` 一定要設定。`permissionMode: bypassPermissions` 只建議在隔離環境使用。完整的威脅模型見 [SECURITY.md](SECURITY.md)。

- **管理後台**：管理後台的 token（`~/.tgmux/dashboard-token`，權限 600）和可寫終端連結也一樣，只給自己用。`allowedUsers` 一定要設定，token 檔案要維持 600 權限。`permissionMode: bypassPermissions` 只建議在隔離環境使用。

- **機敏資料加密存放**：bot token、hub token 存在 `~/.tgmux/secrets.json`，用 AES-256-GCM 加密（每筆隨機 nonce）。金鑰在 `~/.tgmux/secrets.key`（第一次使用時產生，權限 600），也可以改用環境變數 `TGMUX_MASTER_KEY`，或放進系統 keychain（見下）。舊版的明文 `~/.tgmux/token` 會在啟動時自動搬進加密檔並刪除。
  - 金鑰檔和資料放在同一台機器上：這能防止備份或複製出去的資料外洩，**擋不住**用同一個系統帳號執行的程式（包括 AI CLI 本身）。需要更強的隔離時，把 `TGMUX_MASTER_KEY` 放在獨立的密鑰管理工具裡。
  - 權限不是 600、擁有者不是自己、或是 symlink 的憑證檔一律拒絕使用。
- **管理機敏資料**：`tgmux secret list`、`tgmux secret set bot-token`（從 stdin 讀取）、`tgmux secret rm <name>`。不提供印出明文的指令。
- **主金鑰輪換**：`tgmux secret rekey` 用新金鑰重新加密全部機敏資料。過程中先備份（`secrets.json.rekey-backup`、`secrets.key.rekey-backup`，權限 600），寫入並驗證成功後才刪掉備份；中途失敗會還原，中途斷電時下次讀取會自動用備份裡的舊金鑰，再跑一次 `rekey` 就完成。用 `TGMUX_MASTER_KEY` 的話，先把新值放進 `TGMUX_NEW_MASTER_KEY` 再執行，成功後把 `TGMUX_MASTER_KEY` 換成新值。完成後 `tgmux restart`。
- **系統 keychain**：`tgmux secret backend keychain` 把主金鑰搬進系統 keychain（Linux 用 libsecret 的 `secret-tool`，macOS 用 `security`），並刪掉 `secrets.key`；`tgmux secret backend file` 搬回檔案；`tgmux secret backend` 查看目前位置。keychain 通常要有已解鎖的桌面工作階段（D-Bus），無頭主機或 systemd 服務可能讀不到。macOS 的部分還沒在真機上測過。
- **不再把長期 secret 放進 CLI 環境**：新啟動的 CLI 環境變數裡沒有 `TGMUX_SECRET`。tmux 型 agent 的 hook 和回合外的唯讀指令（`tgmux history`、`bots`）改用 `~/.tgmux/run/turn/<會話>/session` 裡的行程憑證（每次啟動／重新接上都換一組，`/close`、`/restart` 作廢）；headless 用 `TGMUX_TURN_TOKEN`。行程憑證任何時候都能讀，但對聊天室的動作一樣只在回合內與寬限期有效。daemon 只保存這些憑證的 SHA-256 雜湊和到期時間（`~/.tgmux/run/turn/state.json`，權限 600，沙箱裡看不到），所以 daemon 重啟時進行中的回合還能 `tgmux send`（最多 `ipc.restartWindowMinutes`）。**相容性**：升級前就在跑的 tmux 會話環境裡還有舊 secret，照舊可用（依 `ipc.sessionSecret`）；`/restart` 之後就換成新做法。需要舊行為（例如自己的腳本讀 `TGMUX_SECRET`）就設 `ipc.secretInEnv: true`
- **每回合 IPC 憑證**：每個回合開始時 daemon 產生新的短期憑證。tmux 型 agent 從 `~/.tgmux/run/turn/<會話>/token`（權限 600，沙箱裡只看得到自己的）讀取，headless agent 從環境變數 `TGMUX_TURN_TOKEN` 取得（每個行程一組）。`tgmux send`、`schedule`、`handoff` 和提問轉發只在回合進行中與結束後的寬限期（預設 120 秒）有效；`/close`、`/restart` 立即作廢。舊會話的 secret 在回合期間仍可用（`ipc.sessionSecret`），設成 `never` 就只認每回合憑證。背景程式在回合結束後想發訊息會被拒絕並記進稽核日誌。
- **稽核日誌**：`~/.tgmux/audit/YYYY-MM.jsonl`，記錄被拒絕的使用者、IPC 驗證失敗、會話建立／關閉、機敏資料寫入、歷史讀取、hub 驗證失敗等事件，token 類欄位會自動遮蔽。
- 子行程拿不到 bot token；`tgmux send`、`tgmux history` 都要帶會話自己的憑證，只能存取自己的聊天室。
- **`/g` 真群組模式**：選用，會用你自己的 Telegram 帳號建群，session 等同帳號完整權限，只加密存在本機；有 Telegram 頻率限制與帳號風險，見上方「真群組模式」和 SECURITY.md。
- **主動私訊**：`tgmux send --dm caller '內容'`（或 `--dm <userId>`）只能私訊這個回合的發起人或管理者。對方從沒私訊過 bot 時 Telegram 會拒絕（403），指令會回報「請對方先對 bot 傳 /start」，不會改發到群組。

## 訊息紀錄與 `tgmux history`

Telegram Bot API 讀不到聊天歷史，所以 tgmux 自己存：收到的使用者訊息、bot 送出的訊息（串流回覆在定稿後記錄最終文字）、檔案路徑，按聊天室和話題存在 `~/.tgmux/history/`（JSONL，權限 600）。群組裡沒有 @ bot 的訊息也會存成上下文（需要關閉 privacy mode 才收得到）；未授權使用者的私訊不存。

在會話裡，CLI 可以這樣查：

```bash
tgmux history                          # 目前話題最近 50 則
tgmux history --scope session          # 只看這個會話期間的訊息
tgmux history --scope chat --since 2h  # 整個聊天室最近兩小時
tgmux history --query 部署 --limit 20 --json
tgmux history --scope chat --query '"build failed" prod'   # 多個詞都要出現；引號內是完整片語
tgmux history --scope chat --reply-to 1234                  # 回覆（引用）了訊息 1234 的訊息
```

- **全文搜尋**：`--query` 依空白拆成多個詞，全部都要出現（不分大小寫、不分順序），`"…"` 是完整片語；比對文字、發話人、附件名稱和被引用訊息的內容。每個聊天室旁邊有一份索引檔 `<聊天室>.fts`（字元 bigram 倒排索引，中文兩個字的詞也能找），增量更新，壞掉或被刪掉會自動重建；它只是快取，候選結果最後都會再用原始紀錄比對一次。
- **引用**：每筆紀錄會記下它回覆（引用）了哪則訊息（編號、作者、內容片段、附件），`tgmux history` 顯示成「↪ 回覆 msg N」。bot 自己的回覆也記錄它回覆的是哪一則。
- **編輯**：使用者編輯訊息時，紀錄改成編輯後的內容（同一個 key，較新的版本）。Telegram 不會通知訊息被刪除，所以刪掉的訊息會留在紀錄裡。
- **為什麼不用 SQLite**：Node 20 沒有內建 SQLite，要用就得每次寫入都叫外部的 `sqlite3`／`python3` 行程，而紀錄是在收訊息的同步路徑上寫的；FTS5 是否編進去也因系統而異，trigram tokenizer 又找不到兩個字的中文詞。所以保留 JSONL（可直接 `grep`、壞一行不影響其他行），另外加一個可丟棄的索引檔。儲存介面 `HistoryBackend` 仍然抽象，之後 Node 22 的 `node:sqlite` 普及時可以加 SQLite 後端。

`--since`／`--until` 接 ISO 時間或 `30m`、`2h`、`7d` 這種相對時間。config.json 可以設定保存期限：

```json
"history": { "enabled": true, "retentionDays": 180, "maxPerChat": 50000 }
```

## 中心化 hub（多台機器共用上下文）

一台機器跑 hub，其他機器上的 tgmux daemon 把訊息推上去，也從 hub 讀：

```bash
# hub 機器
tgmux hub serve --port 8787                       # 預設只綁 127.0.0.1
tgmux hub serve --host 0.0.0.0 --tls-cert cert.pem --tls-key key.pem --rate 300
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
- API 另有 `GET /v1/search?q=…`（全文搜尋，同上規則）或 `?reply_to=<訊息編號>`，`GET /v1/history` 也接受 `reply_to`；紀錄裡的 `replyTo` 欄位原樣保存。`GET|POST /v1/bots` 是跨機器 bot 名冊（見「多 bot 協作」）。
- **TLS**：`tgmux hub serve --tls-cert cert.pem --tls-key key.pem` 直接提供 HTTPS（PEM 檔變動時會重讀，換憑證不用重啟）。也可以照舊在前面加 TLS 反向代理（Caddy、nginx），或走 SSH tunnel／WireGuard；不要把明文埠直接開到網路上。
- **速率限制**：每個 token 每分鐘最多 `--rate` 次請求（預設 600，`0` 關閉；`--rate-burst` 是可以連續打的次數），搜尋算 5 次；認證失敗的來源 IP 每分鐘最多 30 次。超過時回 `429` 和 `Retry-After` 標頭，daemon 推送時會照它等待，並記進 hub 的稽核日誌（`hub.rate_limited`）。
- **多個 hub 行程**：速率限制的令牌桶、節點最後連線時間、主備租約和 bot 名冊預設放在資料目錄下加鎖的小檔案（`state/`、`bots.json`），所以同一個 `--data` 上的多個 `tgmux hub serve` 行程（例如掛在同一個負載平衡後面）共用同一份每 token 額度。跨機器需要支援原子 `O_EXCL` 建檔和 rename 的共用檔案系統（NFSv3 以上）；否則只跑一個 hub。`--memory-state` 讓這些狀態只留在各自行程裡。

### 憑證熱更新

執行中的 hub 會在檔案變動後 2 秒內重讀 `tokens.json`、憑證檔和撤銷清單，`kill -HUP <hub pid>` 可以立刻觸發。所以 `tgmux hub token revoke`、`tgmux hub cert revoke` 馬上生效。daemon 這邊，`hub.tokenFile` 裡的 token 和 `hub.tls` 的用戶端憑證變動時也會重讀，輪換節點憑證的步驟是：建新的、換掉節點上的檔案、撤銷舊的，全程不用重啟。

### 雙向 TLS（選用）

```bash
# hub 機器（需要 openssl）
tgmux hub cert init --san hub.example.com --san 10.0.0.5   # 在 <data>/pki 建私有 CA 和 hub 伺服器憑證
tgmux hub serve --mtls --host 0.0.0.0                      # HTTPS；用戶端必須出示這個 CA 簽的憑證
tgmux hub cert issue laptop --out ./laptop-cert            # 給這台節點的 laptop.key、laptop.crt、ca.crt
tgmux hub cert list
tgmux hub cert revoke laptop                               # 或序號
tgmux hub cert renew-server --san hub.example.com          # 換新的伺服器憑證，執行中直接套用
```

```jsonc
// 節點的 config.json
"hub": { "url": "https://hub.example.com:8787", "tokenFile": "~/.tgmux/hub.token",
         "tls": { "ca": "~/.tgmux/hub/ca.crt", "cert": "~/.tgmux/hub/laptop.crt", "key": "~/.tgmux/hub/laptop.key" } }
```

Bearer token 仍然必要：憑證證明是哪台機器，token 決定能讀寫什麼。CA 金鑰留在 `<data>/pki`（權限 600）；用戶端金鑰只寫到 `--out`。撤銷是 `<data>/pki/index.json` 裡的序號清單，hub 每個請求都會檢查（不用發布 CRL：只有 hub 會驗這些憑證）。只設 `hub.tls.ca`（沒有 `cert`／`key`）也可以：就是用私有 CA 的一般 TLS。

沒有 openssl 時，手動做好檔案，再用 `--tls-cert server.crt --tls-key server.key --tls-ca ca.crt` 啟動：

```bash
openssl req -x509 -new -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -keyout ca.key -out ca.crt -days 3650 -subj "/CN=tgmux hub CA"
openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -keyout server.key -out server.csr -subj "/CN=hub"
printf "subjectAltName=DNS:hub.example.com\nextendedKeyUsage=serverAuth\n" > server.ext
openssl x509 -req -in server.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 825 -extfile server.ext -out server.crt
openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -keyout laptop.key -out laptop.csr -subj "/CN=laptop"
printf "extendedKeyUsage=clientAuth\n" > client.ext
openssl x509 -req -in laptop.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 365 -extfile client.ext -out laptop.crt
```

其他能做出 CA 和具備這些用途憑證的工具也可以（例如 step-ca、cfssl）。要撤銷手動做的憑證，在 `<data>/pki/index.json` 的 `certs` 加一筆 `{ "serial": "<hex>", "name": "laptop", "kind": "client", "notAfter": "…", "issuedAt": "…", "revokedAt": "<現在>" }`。

### daemon 主備切換

兩台機器跑同一組 bot；只有拿到 hub 租約的那台會輪詢 Telegram：

```jsonc
"hub": { "url": "…", "primary": { "enabled": true, "ttlSeconds": 30 } }
```

- 啟動時 daemon 向 hub 要第一個 bot 的租約（`POST /v1/lease`）。拿到：正常啟動，每 `ttlSeconds / 3` 續約一次。被占用：記一行 `telegram: standby`，用同樣的間隔再試，租約過期就接手。
- 主節點續約失敗（hub 連不上超過大半個租約，或被別人拿走）會停下來並以代碼 75 結束；服務管理器重啟後它變成備援。正常停止會釋放租約，備援馬上接手。
- 租約持有者是 `hub.primary.holder`，沒設就用 `hub.machineName`，再沒有就用主機名稱，所以快速重啟不會丟掉租約。
- hub token 需要那個 bot 的寫入權限。
- 不會跟著移動的：會話、tmux 視窗和 `state.json` 都留在各自機器上，所以接手的備援從沒有執行中會話開始（訊息紀錄在 hub 上）。這是 botmux `BOTMUX_COORDINATION_MODE=primary` 裡適合 Telegram 的那一部分：botmux 還會透過外部協調儲存在副本間搬移會話、定時任務和後台登入，tgmux 沒有這一層。

### hub 狀態

`GET /v1/status` 列出節點（每個 token 一個）、最後連線、速率限制用量、用戶端憑證、憑證到期日和租約；用 `tgmux hub token create --admin` 建的 token 看得到全部節點，其他 token 只看得到自己。`tgmux hub status` 從資料目錄印出同樣的內容，daemon 後台也有「Hub」頁（`/api/hub`）。

## 開發

```bash
npm run build && npm test
```

QA 端對端測試（`test/e2e-*.test.ts`、`test/ext-e2e.test.ts`）在子行程裡啟動真的 daemon，接假的 Telegram Bot API、假的 Claude TUI 和隔離的 tmux server，檢查使用者在聊天室裡實際看到的內容（訊息、編輯、按鈕）。測試骨架在 `test/fixtures/e2e.ts`，包含在 `npm test` 裡。

`node --test` 會平行跑多個測試檔，同一台機器上其他 checkout 也可能同時在跑測試，所以測試不共用固定資源：每個檔案有自己的 tmux server（`npm test` 預載的 `test/fixtures/isolate.ts` 在檔案沒有自訂時給每個行程 `tgmux-test-<pid>`；e2e 骨架用 `tgmux-qa-<名稱>-<pid>`）；埠由核心分配（`listen(0)`；daemon 的 dashboard 埠先挑空埠，萬一啟動前被佔走，骨架會換一個埠重啟 daemon）；等待一律用條件加上寬鬆但有限的上限，不用固定 sleep。不要加固定的 socket 名稱、固定埠，或對共用名稱 `tmux kill-server`。
