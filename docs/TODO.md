# tgmux 路線圖 / TODO

目標：把 botmux 能搬到 Telegram 的能力都搬過來，做成開源專案。參考實作是 botmux（MIT）。

狀態標記：✅ 完成　🚧 進行中　⬜ 未開始

## 核心
- ✅ 一個聊天或 Forum 話題對應一個會話；支援私聊、私聊話題、超級群話題
- ✅ 串流回覆（節流編輯、4096 字分段）、⏹ 停止、權限按鈕
- ✅ 會話持久化；重啟後 tmux 接回、headless 用 resume 接續
- ✅ `tgmux send`（文字和檔案），附件傳入
- ⬜ `/fork`、`/sessions`、`/resume <id>`、`/retry`、`/rename`、`/restart`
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
- ⬜ 後台查看已關閉的會話、恢復會話；多個 viewer 共用一份畫面擷取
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
- ⬜ 定時任務（`/schedule`、`tgmux schedule`）
- ⬜ 多 bot 同群協作（Bot API 10.0 起支援 bot-to-bot）、handoff
- ⬜ Workflow、用量帳本（usage ledger）
- ⬜ 原生串流 sendMessageDraft、Rich Messages
- ✅ 選用檔案沙箱（bwrap，`"sandbox": true`）：tmpfs 根目錄、私有家目錄、工作目錄與 CLI 狀態目錄可寫
- ⬜ 沙箱：macOS（sandbox-exec）、網路限制、Codex 內建沙箱與 bwrap 巢狀時的相容性（未測 shell 指令）
