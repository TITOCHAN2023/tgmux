# tgmux 路線圖 / TODO

目標：把 botmux 能搬到 Telegram 的能力都搬過來，做成開源專案。參考實作是 botmux（MIT）。

狀態標記：✅ 完成　🚧 進行中　⬜ 未開始

## 核心
- ✅ 一個聊天或 Forum 話題對應一個會話；支援私聊、私聊話題、超級群話題
- ✅ 串流回覆（節流編輯、4096 字分段）、⏹ 停止、權限按鈕
- ✅ 會話持久化；重啟後 tmux 接回、headless 用 resume 接續
- ✅ `tgmux send`（文字和檔案），附件傳入
- ✅ `/fork`、`/sessions`、`/resume <id>`、`/retry`、`/rename`、`/restart`、`/cot`（關閉的會話保留紀錄；Claude `--fork-session`、Codex `thread/fork`，其他 CLI 用歷史摘要）
- ⬜ `/rename` 同步 CLI 原生會話名稱；`/fork` 在來源會話忙碌時排隊（目前直接分叉）；`/forklist`
- ⬜ 主動私訊發起人（需要對方先 /start）

## CLI 接入（tmux 優先）
- ✅ Claude Code：tmux TUI，用 hooks 和 transcript 取得輸出
- ✅ Codex：app-server 走 unix socket，tmux 裡跑 `codex --remote` 當 TUI
- ✅ Antigravity：tmux TUI，OSC 7501 判斷狀態、transcript 取得輸出
- ✅ 通用 TUI：閒置偵測加畫面差異（OpenCode 等）
- ✅ headless：Claude stream-json、Codex app-server stdio、ACP（agy、opencode、gemini、qoder）
- ✅ OpenCode 改用 SQLite bridge 讀輸出和用量（經 `sqlite3` 或 `python3`，都沒有時退回畫面差異）
- 🚧 Cursor、Kimi、Copilot、Gemini 的 TUI profile 已加，未實測（本機沒有可用的 CLI）
- ✅ Ask 轉發：Claude tmux（PreToolUse hook）、Claude stream-json（can_use_tool）、Codex（item/tool/requestUserInput）、agy（全域 hooks.json，需 `tgmux agy-hook install`）
- ⬜ Ask 轉發：OpenCode（plugin）、Kimi／Cursor 的提問；Claude 的 PermissionRequest hook 轉成按鈕（目前靠 Notification + 畫面選項）
- ✅ 每回合用量事件（Claude、Codex、ACP、agy、OpenCode）

## Onboarding（subagent A）
- ✅ `tgmux setup` 互動式引導：驗證 token、配對白名單、選預設 agent 和工作目錄；`--non-interactive` 腳本模式
- ✅ `/pair <code>` 配對流程（一次性配對碼、雜湊存放、限速），`tgmux pair` 產生新碼；第一位配對者成為 admin
- ✅ `tgmux doctor`：檢查 node、tmux、各 CLI、token、Telegram 連線（proxy）、socket、檔案權限、保活狀態
- ✅ 服務安裝：`tgmux service install|uninstall`（systemd user unit，否則 cron + scripts/run.sh），加上 `tgmux start -d|stop|restart|status|logs`
- ⬜ `admins` 目前只記錄，還沒有管理者專屬指令（例如在 Telegram 裡移除使用者、產生配對碼）

## 管理後台（subagent B）
- ✅ Web Dashboard：會話列表、中斷、關閉、狀態、設定（遮蔽機敏欄位）、agents 執行檔檢查、日誌
- ✅ Web 終端（tmux，唯讀和可寫兩種；可寫連結每個會話各自簽發、會過期）、`/term` 私訊連結
- ✅ Dashboard 登入：token 和 cookie、CSRF 與同源檢查、輪換，對齊 botmux 的 dashboard current/rotate
- ⬜ 後台查看已關閉的會話、恢復會話（聊天裡已可用 `/sessions`、`/resume`）；多個 viewer 共用一份畫面擷取
- ⬜ 終端增量更新（目前每 400ms 擷取整個畫面，有變化才送）

## 安全與上下文（subagent C）
- ✅ 機敏資料加密存放：AES-256-GCM、0600 金鑰檔或 `TGMUX_MASTER_KEY`、拒絕不安全權限和 symlink、舊 token 自動遷移（`tgmux secret`）
- ✅ 訊息紀錄（JSONL，依聊天室／話題）＋ `tgmux history`（session／topic／chat 範圍、時間與關鍵字篩選、保存期限）
- ✅ 中心化 hub：`tgmux hub serve`、token 雜湊存放與 bot／chat 範圍、冪等寫入、本機 spool 重試
- ✅ 稽核日誌（`~/.tgmux/audit/`），onboarding 和 dashboard 可直接呼叫 `audit()`
- ⬜ 主金鑰輪換（re-key）、系統 keychain 後端（macOS Keychain、libsecret）
- ⬜ 歷史改用 SQLite（介面已抽出 `HistoryBackend`）、全文索引
- ⬜ 每回合輪換的 IPC 憑證（botmux 的 per-turn credentials）；目前是每會話固定 secret
- ⬜ hub 速率限制、hub 端 TLS 直接支援、引用訊息（reply_to）存進紀錄

## 之後
- ✅ 用量帳本（usage ledger，`~/.tgmux/usage/usage-YYYY-MM-DD.jsonl`）、回覆結尾的 token 與上下文用量、`/usage`、`tgmux usage`、後台「用量」頁（Claude、Codex、ACP、agy、OpenCode 的 runner 都已回報 `usage`）
- ⬜ Workflow；用量依 provider／定價歸屬、預算上限
- ⬜ 原生串流 sendMessageDraft、Rich Messages
- ✅ 選用檔案沙箱（bwrap，`"sandbox": true`）：tmpfs 根目錄、私有家目錄、工作目錄與 CLI 狀態目錄可寫
- ⬜ 沙箱：macOS（sandbox-exec）、網路限制、Codex 內建沙箱與 bwrap 巢狀時的相容性（未測 shell 指令）

## 自動化與多 bot（subagent automation）
- ✅ 定時任務：`/schedule`、`tgmux schedule add|list|update|remove|pause|resume|run|done`；5 欄 cron（自寫解析器、依 `timezone`）、`every`、一次性（`30m`、ISO、`明天9:00`）、中文寫法；`--silent`、`--until-done`（`--deadline`、`--retry-every`）
- ✅ 排程持久化（0600、原子寫入）、先記錄再送出（重啟不重複）、補跑規則、帳本；管理後台「定時任務」分頁（暫停／恢復／立即執行／刪除）
- ✅ 一個 daemon 多個 bot（`bots` 設定，向下相容），會話／偏好／紀錄按 bot 分開，舊狀態自動遷移
- ✅ `tgmux bots`、`tgmux handoff`（daemon 內部直接送達，加可見的交接訊息、防無限互丟）；跨 daemon 用 `allowedBots` + BotFather 的 bot-to-bot 設定
- ✅ 定時任務：工作日曆（`--workdays`／`--calendar`，使用者自備假日清單 JSON，不內建國家資料）、Bash 前置條件（`--if`，逾時、清乾淨的環境、沙箱 agent 拒絕）、每次開新話題（`--new-topic`，`createForumTopic`，不支援時退回）、按任務指定 agent／模型、連續失敗通知建立者（`--notify-failures`）、執行紀錄（每任務 50 筆，狀態／耗時／訊息連結；`tgmux schedule runs`、`/schedule runs`）
- ✅ 定時任務：訊息觸發（`--on-message <regex> [--from-bot]`，含同 daemon 其他 bot 的輸出；去抖動、不自我觸發、每任務／每聊天室限速、需要建立者）
- ✅ 多 bot：群上下文共享（`groupContext`，被叫到時補看錯過的訊息，含其他 bot 的紀錄）、`/introduce`、隱私模式偵測（`getMe` `can_read_all_group_messages`，doctor 和 `/introduce` 提醒）
- ✅ 管理後台：新增／編輯定時任務（欄位檢查、預覽接下來 5 次）、執行紀錄頁；`tgmux setup --add-bot` 引導新增 bot
- ⬜ 定時任務：認領／指定執行身分（runAs）與權限分級（建立者目前只用於通知和訊息觸發）、任務專屬話題（同一個任務固定一個話題）、私訊投遞、多群綁定、前置條件輸出（FD 3）附加到 prompt、`--reasoning-effort`
- ⬜ 訊息觸發：關鍵字包含／排除過濾、每日上限、引用訊息（reply_to）附件下載
- ⬜ 多 bot：跨機器 bot 名冊、`/context-sharing` 聊天室層級開關（目前是全域設定）、撤回訊息從近況中移除
