# tgmux 路線圖 / TODO

目標：把 botmux 能搬到 Telegram 的能力都搬過來，做成開源專案。參考實作是 botmux（MIT）。

狀態標記：✅ 完成　🚧 進行中　⬜ 未開始

## 核心
- ✅ 一個聊天或 Forum 話題對應一個會話；支援私聊、私聊話題、超級群話題
- ✅ 串流回覆（節流編輯、4096 字分段）、⏹ 停止、權限按鈕
- ✅ 會話持久化；重啟後 tmux 接回、headless 用 resume 接續
- ✅ 回合跨 daemon 重啟：進行中的回合存進 state.json，Claude tmux 重啟後接回同一則回覆、從回合起點重讀 transcript，停機期間漏掉的 Stop hook 用 transcript 回合結束紀錄或畫面閒置補上；SIGTERM 先送出待送編輯；`tgmux stop|restart` 等執行中的回合（`--force`）、`tgmux status --json`
- ✅ codex-tmux／TUI 回合跨重啟（對齊 botmux）：接回 pane、沿用同一則回覆繼續回合。Codex（observe）用 `thread/resume` 回傳的 turn items 重播回合起點之後的輸出，回合仍在跑就接著收通知、停機期間已結束就照紀錄收尾；TUI 從回合起點重讀 transcript（agy）／資料庫（OpenCode），畫面型只收重新接上之後的新行；停機期間 OSC 7501 已回報 done 的回合重啟時直接收尾；send 模式照舊從畫面判斷、final 走 `tgmux send`。pane 已不在時才標成已中斷
- ✅ 私聊原生串流（Bot API 10.3）：`sendRichMessageDraft` 草稿含狀態列與即時秒數、工具步驟、`<tg-thinking>`、回覆文字，`can_stop` 停止鍵對應 ⏹（`stopped_message_generation`），結束時 `sendRichMessage` 留存；每個聊天自動降級
- ✅ 即時截圖對齊 botmux：tmux 型會話預設開啟，新圖貼上再刪舊圖，最終回覆排在最後一張截圖之後
- ✅ `tgmux send`（文字和檔案），附件傳入
- ✅ `/fork`、`/sessions`、`/resume <id>`、`/retry`、`/rename`、`/restart`、`/cot`（關閉的會話保留紀錄；Claude `--fork-session`、Codex `thread/fork`，其他 CLI 用歷史摘要）
- ✅ `/rename` 同步 CLI 原生會話名稱（Claude tmux 的 `/rename`、Codex `thread/name/set`；其他 CLI 只改 tgmux 名稱）；`/fork` 在來源會話忙碌時排隊；`/forklist`
- ✅ 主動私訊發起人：`tgmux send --dm caller|<userId>`（只限發起人或管理者；對方沒 /start 過時回報清楚的錯誤）
- ✅ `/rename` 不帶名稱時讓 Claude 自己取名（botmux 的 bareRenamePassthrough），從 transcript 的 `custom-title` 讀回並存成會話名稱（Claude 2.1.346 實測）
- ✅ `/fork` 排隊存進 state.json（去重）；daemon 重啟後，進行中的 tmux 回合結束時執行，否則重啟時直接執行

## 一個需求一個空間（/g，subagent group）
- ✅ Bot API 查證：10.5 沒有任何讓 bot 建群的方法（只有 createForumTopic、request_chat 按鈕讓使用者自己選群）
- ✅ 話題後端（預設）：工作區 Forum 群組（`group.workspaceChatId`、`/workspace`）或目前的 Forum／私聊話題；t.me 回執、話題顏色、`editForumTopic` 改名；沒地方開時回覆設定步驟；`tgmux setup`／`tgmux doctor` 有對應步驟和檢查
- ✅ 真群組後端（選用）：`tgmux group login|logout|status`（gramjs，session 加密存放），建超級群、加 bot 並設管理員、邀請連結；整個群一個會話（不用 @）
- ✅ `--start`（來源標註、轉發引用訊息）、`--agents`（含 @ 提及、選出負責建立的 bot）、`--dir`、`--branch`（git worktree，安全檢查）、`groupCreation` 預設值、自動標題（一次性 CLI，haiku，清理環境變數、逾時、重試、退回前 20 字、沙箱時關閉、手動改名優先）
- ✅ `/t`、`/tw`、私聊 `/reply-mode chat|topic|group`
- ✅ 第三種後端 `request_chat`（不用登入）：私聊送 KeyboardButtonRequestChat 鍵盤（`chat_is_created`、bot／使用者管理員權限、要群名和 username），收 `chat_shared` 後綁成整群會話；名稱、`--start`、`--dir`／`--branch`、`--agents`（附 `startgroup` 一鍵加 bot 連結）；基本群升級成超級群組時跟著 `migrate_to_chat_id`；`✖️ 取消建群`、一天過期；`group.backend: request_chat`、`/g --space topic|group|real`
- ✅ `--tag`（話題顏色／圖示，或名稱前綴 `[標籤]`，自動標題保留前綴）、`--avatar`（真群組 setChatPhoto：名稱縮寫或圖片；話題用 emoji 圖示）、`--card`（新空間釘選專案卡）、`--role-profile`（真群組裡每個 bot 套用）；`groupCreation` 可設預設值
- ✅ `/dismiss`：話題→關會話＋closeForumTopic（不退出工作區）；群組→關會話＋所有 bot 退群；MTProto 建的群可 `/dismiss delete` 用帳號刪除；`/invite all`：邀請連結私訊給來源聊天的發言者
- ✅ Dashboard「建立群組」頁（`/api/group-create`，和 `/g` 同一條建立流程）
- ✅ MTProto 函式庫改為先載 `teleproto`（gramjs 維護分支，API 相容、session 字串通用，`useWSS` 換成它的 WebSocketTransport），再退回 `telegram`
- ⬜ `request_chat` 未在真 Telegram 客戶端驗證：選單裡「建立新群組」的出現條件、bot 是否以要求的權限加入、新群是否為基本群（升級後 chat id 會變）
- ⬜ 真群組模式未在真帳號上驗證（測試全用假 client），`/dismiss delete`（channels.DeleteChannel）同樣只測過假 client
- ⬜ `--role-profile` 在話題後端不套用（角色以整個聊天室為單位）；`--avatar name` 需要主機有 `@napi-rs/canvas` 和 CJK 字型
- ⬜ botmux `--tag` 是飛書側邊欄分組、`--card` 是互動建群卡片（選目錄／分支），Telegram 沒有對應物；tgmux 改成話題圖示／名稱前綴和專案卡

## 回覆方式（對齊 botmux 的 `botmux send`）
- ✅ `replyMode: "send"`（預設）：agent 用 `tgmux send --response-kind progress|final|auxiliary` 回覆；每輪一次 final、final 後拒絕 progress、排隊訊息自動切到下一輪；`--mention`／`--mention-back`／`--no-mention`（群組三選一）、`--images|--files|--videos`、`--buttons`、`--content-file`／heredoc；JSON 輸出與 stderr 下一步提示
- ✅ 不入侵 CLI：無 hook、不讀 transcript、不改設定；Claude 用 `--append-system-prompt`（`<tgmux_routing>`）、`--plugin-dir`（四個技能）、`--session-id`、`--allowedTools`、`CLAUDE_ENV_FILE`；agy 用 `--settings '{"permissions":{"allow":["command(tgmux send)",…]}}'`（只對這個行程有效、不存檔，agy 的 `auto` 模式對 `tgmux send` 也會跳權限確認）；其他 CLI 在第一則訊息帶路由規則，`tgmux skill show`
- ✅ 回合由畫面判斷（輸入框＋閒置＋無 busy 標記，agy 用 OSC 7501）；靜默標記 `TGMUX_NOTHING_TO_SEND`；沒有 final 時提醒一次 → 說明＋截圖；權限與選單從畫面偵測
- ✅ 狀態卡承載 progress（私聊原生草稿），final 取代卡片成為留存的 rich／HTML 訊息（頁尾＋🔁／📸＋使用者按鈕）；send 狀態存進 `rec.turn.send`，重啟不依賴 transcript
- ✅ 協定型 agent（claude-headless、codex、ACP）用協定最終文字當沒有 final 時的後備
- ✅ `replyMode: "observe"`：保留舊的 transcript／hook 行為（標明會介入）
- ✅（附註）`send` 模式下 Claude（tmux）／agy／其他 TUI 的用量：改由 model proxy 記（`modelProxy` + agent `options.modelProxy`，逐 agent 選用；agy 只有在它的模型走 Anthropic／OpenAI 相容端點時才算得到）；沒開時 `tgmux doctor` 和 `/usage` 會說明怎麼開。Codex tmux 在 send 模式仍由 app-server 協定回報用量
- ✅ `observe` 對齊 botmux `replyDelivery: "transcript"`：回合結束時只留最後一則 assistant 訊息、最後一則是 `TGMUX_NOTHING_TO_SEND` 就不轉發（卡片註明「沒有要回覆的內容」）、回合中用 `tgmux send --response-kind final` 送過就不再轉發 transcript 文字；系統提示補上這兩條規則
- ✅ codex-tmux 在 `send` 模式（CodexSendRunner）：保留 app-server + `codex --remote` 混合架構（thread id、/rename、/fork、工具事件、collab、用量走協定），輸入改打進 TUI 視窗、回合結束看畫面（`›` 輸入框、沒有 `esc to interrupt`，app-server 仍回報回合進行中時不結束），不用協定文字後備、靜默標記從畫面判斷；TUI 加 `--no-alt-screen`、`-c check_for_update_on_startup=false`。新 thread 在第一個回合完成前沒有 rollout，`codex resume --remote` 會失敗（0.163 實測），所以第一則訊息走協定 `turn/start`，回合結束後才開 TUI 視窗（observe 模式同樣延後開窗，修掉新會話 TUI 視窗直接死掉的問題）。第一個回合進行中 daemon 重啟：`thread/resume` 因沒有 rollout 失敗時，若 tmux 裡的 app-server 還在且 `thread/loaded/list` 有這個 thread，就接回同一個 thread（先試只取中繼資料的 resume，不行就用 `thread/read` 輪詢狀態，回合結束、有了 rollout 再正式 resume 訂閱並開 TUI）；app-server 也不在時開新 thread，並把進行中的回合標成出錯、說明第一輪被中斷、請用 /retry（假 codex 測試涵蓋兩種情況，未用真 codex 重現）
- 🚧 `send` 模式真模型實測（每個 CLI 一個極小回合，最便宜模型，環境清掉 BOTMUX_*／CLAUDECODE／CLAUDE_CODE_*）：見下方「實測紀錄」；其他 TUI（Cursor、Kimi、Copilot、Gemini、pi、CodeBuddy、Kiro、Qwen）本機沒有

### 實測紀錄（send 模式，2026-12-15）
- codex 0.163.0（gpt-5.6-luna、low）：✅ 25 秒內收到 `tgmux send --response-kind final` 的答覆，卡片轉成 final；第一則走協定、回合結束後 TUI 視窗開啟。codex 自己的 workspace-write 沙箱第一次擋了 unix socket（EPERM），agent 自行重試成功；TUI 打字路徑只用假 TUI 測過（每個 CLI 只跑一個回合）
- agy（gemini-4-hydrogen-low）：🚧 第一次實測發現既有 bug：plain 輸入用 `send-keys -l` 送以 `-` 開頭的行（路由規則的清單項）被 tmux 當成旗標，整則訊息送不出去；已修（`-l --`，adopt 一併修）。修好後 agy 收到訊息並執行 `tgmux send --response-kind final`，但 agy 自己對 `tgmux send` 跳出權限確認（`auto` 模式也會）。已處理：啟動時帶 `--settings` 的 `permissions.allow`（`command(tgmux send|history|skill|bots)`，只對這個行程有效）；agy 1.5.30 實測接受這個設定、`/permissions` 看得到這些規則、`settings.json` 沒有被改。尚未用真模型再跑一輪確認不再跳確認；仍跳出的對話框（其他指令）照舊轉成 🔐 按鈕，標題寫明哪個 agent 在等什麼，沒有編號的選單 Enter 鍵標出目前反白的選項
- OpenCode 1.19.4（opencode/deepseek-v4.1-flash-free）：✅ 43 秒內收到 final（`tgmux send`），之後模型輸出 `TGMUX_NOTHING_TO_SEND`，卡片轉成 final、沒有重複訊息

## CLI 接入（tmux 優先）
- ✅ Claude Code：tmux TUI；`send` 模式（預設）不用 hook，`observe` 模式用 hooks 和 transcript 取得輸出
- ✅ Codex：app-server 走 unix socket，tmux 裡跑 `codex --remote` 當 TUI
- ✅ Antigravity：tmux TUI，OSC 7501 判斷狀態；`observe` 模式從 transcript 取得輸出；`--settings` 的 allow 規則讓 tgmux 自己的指令免確認
- ✅ 通用 TUI：閒置偵測加畫面差異（OpenCode 等）
- ✅ headless：Claude stream-json、Codex app-server stdio、ACP（agy、opencode、gemini、qoder）
- ✅ OpenCode 改用 SQLite bridge 讀輸出和用量（經 `sqlite3` 或 `python3`，都沒有時退回畫面差異）
- 🚧 Cursor、Kimi、Copilot、Gemini 的 TUI profile 已加，未實測（本機沒有可用的 CLI）
- 🚧 額外 TUI profile（`"driver": "tui"` + `options.profile`）：`grok` 在 tmux 跑過一輪短對話；`pi`、`codebuddy`、`kiro`、`qwen` 已加，未實測（本機沒有安裝）
- ✅ `/agent <id>` 切換 agent；`tgmux upgrade [--check] [--dry-run]` 更新 tgmux
- ✅ Ask 轉發：Claude tmux（PreToolUse hook）、Claude stream-json（can_use_tool）、Codex（item/tool/requestUserInput）、agy（全域 hooks.json，需 `tgmux agy-hook install`）
- ✅ Claude 的 PermissionRequest hook 轉成「允許／一律允許（本會話）／拒絕」按鈕（2.1.346 實測 allow／deny／session 規則）；Notification + 畫面選項保留為後備
- 🚧 Ask 轉發：OpenCode 用每會話外掛（`OPENCODE_CONFIG_CONTENT`，不動全域設定）；外掛載入已確認，真模型提問流程未跑通（模型 API 當時失敗）
- ⬜ Kimi／Cursor 的提問：本機 cursor-agent 無法啟動、沒有 kimi，無法驗證，未實作
- ✅ 每回合用量事件（Claude、Codex、ACP、agy、OpenCode）

## 顯示（subagent display）
- ✅ 回覆狀態列：狀態（思考中／執行工具／回覆中／等待你的回應／完成／出錯／已中斷）、agent、即時經過時間、目前工具；可展開的工具時間軸（✓／✗、「…另外 N 個工具」）、思考片段（`/cot off` 隱藏）；結尾用量
- ✅ 按鈕：執行中 ⏹ 停止／📸 截圖／🖥 終端（走 `/term` 私訊流程），結束後 🔁 重試／📸 截圖；新回合開始時移除舊回覆的按鈕
- ✅ 終端截圖：`/screenshot`（`/shot`）、`/display screenshot|hidden`（每會話保存）；10 秒更新同一張圖、操作後 +1 秒、雜湊去重、結束補最後一張、每聊天室 3 秒間隔；沒有 canvas 時退回 `<pre>` 文字
- ✅ 工具結果與思考事件：Claude（stream-json、tmux transcript）、Codex（item/completed、reasoning）、ACP（tool_call_update、agent_thought_chunk）
- ✅ 截圖：游標方塊（`cursor_x/y`、`cursor_flag`）、OSC 8 連結畫成底線、copy mode 截捲動後的區段（`scroll_position`）、缺字替換（⏵⏴⏺⎿✻✶…，用 `fc-list` 判斷主機有沒有字型）；遠端（無終端）agent 明確說明沒有畫面
- 🚧 畫面擷取型 TUI 的工具結果 ✓／✗、思考片段：generic／cursor 用保守的通用規則、gemini 用 Gemini 規則，可用 `toolPattern`／`thinkingPattern` 自訂；只用畫面樣本測過，cursor、gemini 沒有實機驗證（本機沒有可用的 CLI）
- ✅ 狀態列：botmux 配色（🔵 進行中、🟡 等你、🟢 完成、🔴 出錯／無進展、🟠 中斷）、「⚠️ 長時間無進展 · 最後動作 Xm 前」（2 分鐘無事件，附建議按鈕和 🔄 重啟 CLI）、Claude Task／Agent 子任務數
- ✅ Codex collab agent 的子任務數：`spawnAgent` 是子任務（狀態列計數），一直開著到被派出的 agent 結束（`agentsStates`、子 thread 的 `turn/completed`／`thread/status/changed`）；`wait`／`sendInput`／`closeAgent` 等顯示成一般工具 `agents.<tool>`
- ✅ 背景子任務在主回合結束後仍在跑：卡片標頭改成「⏳ 主回合已結束 · 後台子任務運行中（N）」，結束後回到完成。來源：Claude tmux（observe）讀 transcript、Claude stream-json 讀事件（背景 Agent／Task 的 `isAsync`／`async_launched`、Bash `backgroundTaskId`，以 `<task-notification>` 終止狀態或 TaskStop 結束；Monitor 不計）、Codex collab agent（協定）；Claude tmux send 模式只能看畫面頁尾（`N background tasks` 之類，盡力而為、未在真機驗證）

## Onboarding（subagent A）
- ✅ `tgmux setup` 互動式引導：驗證 token、配對白名單、選預設 agent 和工作目錄；`--non-interactive` 腳本模式
- ✅ `/pair <code>` 配對流程（一次性配對碼、雜湊存放、限速），`tgmux pair` 產生新碼；第一位配對者成為 admin
- ✅ `tgmux doctor`：檢查 node、tmux、各 CLI、token、Telegram 連線（proxy）、socket、檔案權限、保活狀態
- ✅ 服務安裝：`tgmux service install|uninstall`（systemd user unit，否則 cron + scripts/run.sh），加上 `tgmux start -d|stop|restart|status|logs`
- ✅ 管理者指令：`/admin users|pair|revoke|promote|demote|sessions|kill`（原子寫回 config.json、即時生效、稽核）
- ✅ `/admin` 依 bot 分開的權限（`bots[].admins`，沒寫就用全域 `admins`；有自己名單的 bot 只管自己的會話）；指令選單依身分顯示（預設 scope 給所有人，管理者私聊加 `/admin`，promote／demote／revoke／首次配對時更新，啟動時清掉非管理者殘留的選單）
- ⬜ 群組裡依身分顯示選單：Telegram 只能依群組管理員（`chat_administrators`）或逐人逐群（`chat_member`）設定，和 tgmux 的管理者對不上，暫不做

## 安全與上下文（subagent C）
- ✅ 機敏資料加密存放：AES-256-GCM、0600 金鑰檔或 `TGMUX_MASTER_KEY`、拒絕不安全權限和 symlink、舊 token 自動遷移（`tgmux secret`）
- ✅ 訊息紀錄（JSONL，依聊天室／話題）＋ `tgmux history`（session／topic／chat 範圍、時間與全文搜尋、`--reply-to`、保存期限）
- ✅ 中心化 hub：`tgmux hub serve`、token 雜湊存放與 bot／chat 範圍、冪等寫入、本機 spool 重試
- ✅ 稽核日誌（`~/.tgmux/audit/`），onboarding 和 dashboard 可直接呼叫 `audit()`
- ✅ 主金鑰輪換 `tgmux secret rekey`（備份到成功為止、失敗還原、中斷可自動接續；`TGMUX_MASTER_KEY` 用 `TGMUX_NEW_MASTER_KEY` 輪換）
- 🚧 系統 keychain 後端 `tgmux secret backend keychain|file`：Linux libsecret（`secret-tool`，以假 CLI 測試）✅；macOS `security` 已實作未實測
- ✅ 全文索引：JSONL 旁的字元 bigram 倒排索引（`<chat>.fts`，增量、可丟棄重建），`tgmux history --query` 和 hub `/v1/search` 共用；多詞 AND、`"片語"`、中文兩字詞
- ⬜ SQLite 後端：刻意不做（Node 20 沒有 `node:sqlite`，外部 `sqlite3`／`python3` 行程不適合同步寫入路徑，FTS5／trigram 依系統而異且找不到兩字中文詞）；`HistoryBackend` 介面保留，等 Node 22 `node:sqlite` 普及再加
- ✅ 每回合輪換的 IPC 憑證（tmux：0600 token 檔；headless：每行程環境變數；對聊天室動作的指令只在回合中與寬限期有效；`/close`、`/restart` 作廢；`ipc.sessionSecret` 控制舊 secret）
- ✅ 每回合憑證：daemon 重啟後保留進行中回合的憑證（只存雜湊與到期時間，0600；實測重啟後 `tgmux send` 成功）；hook 改用每次啟動輪換的行程憑證，新啟動的 CLI 環境變數不再帶長期 secret（`ipc.secretInEnv` 可回復舊行為）
- ✅ hub 速率限制（每 token 令牌桶、認證失敗每 IP 限制，429 + `Retry-After`，客戶端照著退避）、`hub serve --tls-cert --tls-key` 直接 HTTPS、引用訊息（`replyTo`）存進紀錄並可用 `reply_to` 查詢
- ✅ hub 第二輪（feat/hub2）：多個 hub 行程共用速率限制／節點／租約／名冊（資料目錄下加鎖檔案，`--memory-state` 關閉）；token、憑證、撤銷清單熱更新（2 秒內，SIGHUP 立即；daemon 端 tokenFile、用戶端憑證也重讀）；選用雙向 TLS（`tgmux hub cert init|issue|revoke|list|renew-server`、`hub serve --mtls`，沒有 openssl 時 README 有手動步驟）；daemon 主備（`hub.primary`，hub 租約、過期接手、失去租約以代碼 75 結束）；`GET /v1/status`、`tgmux hub status`、`token create --admin`、後台「Hub」頁（`/api/hub`）
- ⬜ hub 主備：接手的備援不會帶走會話／tmux／state.json（只有 hub 上的紀錄）；群組每分鐘訊息額度（`ChatBudget`）在切換後從零開始計算，最多一分鐘內可能略超
- ⬜ hub 跨機器多行程：需要共用檔案系統；沒有外部協調儲存（botmux 的 durable coordination provider）

## 後台可用性（對標 botmux）
- ✅ 第一批：系統頁（版本、更新、重啟、功能開關）、白板頁、聊天用名稱選、會話改名與開新會話、角色／workflow 範本、hook 事件說明、每個操作都有提示、駕駛艙／監控室／訊息紀錄打開就有內容
- ✅ 用量與監控趨勢圖
- ✅ Agent 頁能新增與編輯（含每個 agent 的模型代理開關）
- ✅ JSON 設定改表單
- ✅ 訊息監聽、任務分派、授權人員三頁
- ⬜ 任務分派尚未對齊 botmux 的部分：讓 bot 判斷交給誰、失敗時自動換人

## 之後
- ✅ 用量帳本（usage ledger，`~/.tgmux/usage/usage-YYYY-MM-DD.jsonl`）、回覆結尾的 token 與上下文用量、`/usage`、`tgmux usage`、後台「用量」頁（Claude、Codex、ACP、agy、OpenCode 的 runner 都已回報 `usage`）
- ✅ Workflow（精簡版）：`~/.tgmux/workflows/*.json`，依序的 prompt／send 步驟、跨 bot、等回合結束、輸出傳遞、`when`／`abortIf`／`onError`、逾時、取消、狀態訊息、執行紀錄；`/workflow`、`tgmux workflow`
- ✅ Workflow v2（feat/workflow2，`src/workflow/*`）：DAG 平行分支、條件、迴圈、人工核准節點（gate 按鈕）、節點各自的 bot／agent／模型／目錄與話題、daemon 重啟後接續、進度看板、`/workflow new` 草稿確認、流程庫、後台 DAG／時間軸
- ⬜ Workflow 尚未對齊 botmux 的部分：執行中改版本、外發節點裡建定時任務、`botmux report` 式交棒、側欄 H5 檢視；botmux 那種多群 goal 編排刻意不做（見 README）
- ✅ 用量依自備價目表估算（`pricing`，帳本另存 `estCostUsd`，不內建價格）；每聊天／bot 每日預算，80% 提醒、100% 暫停新回合、管理者 `/budget override`
- ✅ 原生串流 sendMessageDraft（私聊，`"streamMode": "draft"`，失敗自動退回編輯）
- ✅ Rich Messages（Bot API 10.1 `sendRichMessage`／`sendRichMessageDraft`／`editMessageText` 的 `rich_message`）：`"streamMode": "rich"`，伺服器不支援或內容被拒時退回 HTML；只用假 Bot API 測過，尚未在真的 Telegram 上驗證顯示效果
- ✅ 選用檔案沙箱（bwrap，`"sandbox": true`）：tmpfs 根目錄、每個會話有自己的家目錄和 /tmp，工作目錄可寫，CLI 的設定唯讀
- ✅ 沙箱網路限制（`"sandbox": {"net": false}` → `--unshare-net`，預設不限制）；Codex 自己的沙箱在 bwrap 裡可巢狀運作（Linux 實測 `codex sandbox`）
- 🚧 沙箱 macOS（sandbox-exec profile 已實作並測文字，未在真機上跑過）
- ✅ Codex `collabAgentToolCall` 當成工具事件（`collab: …`），狀態列可計子 agent（runners2：只有 spawnAgent 算子任務，跟著子 agent 結束）

## 自動化與多 bot（subagent automation）
- ✅ 定時任務：`/schedule`、`tgmux schedule add|list|update|remove|pause|resume|run|done`；5 欄 cron（自寫解析器、依 `timezone`）、`every`、一次性（`30m`、ISO、`明天9:00`）、中文寫法；`--silent`、`--until-done`（`--deadline`、`--retry-every`）
- ✅ 排程持久化（0600、原子寫入）、先記錄再送出（重啟不重複）、補跑規則、帳本；管理後台「定時任務」分頁（暫停／恢復／立即執行／刪除）
- ✅ 一個 daemon 多個 bot（`bots` 設定，向下相容），會話／偏好／紀錄按 bot 分開，舊狀態自動遷移
- ✅ `tgmux bots`、`tgmux handoff`（daemon 內部直接送達，加可見的交接訊息、防無限互丟）；跨 daemon 用 `allowedBots` + BotFather 的 bot-to-bot 設定
- ✅ 會話互相提問、派工作（`src/peers/`）：`tgmux peers [read]`、`tgmux ask`、`tgmux assign`、`/peers on|off`；依發起人的權限、排隊、喚醒、逾時、重啟後續跑
- ⬜ 跨機器的會話互問（經 hub）；對方忙碌時另開分身回答；後台顯示往來紀錄
- ✅ 定時任務：工作日曆（`--workdays`／`--calendar`，使用者自備假日清單 JSON，不內建國家資料）、Bash 前置條件（`--if`，逾時、清乾淨的環境、沙箱 agent 拒絕）、每次開新話題（`--new-topic`，`createForumTopic`，不支援時退回）、按任務指定 agent／模型、連續失敗通知建立者（`--notify-failures`）、執行紀錄（每任務 50 筆，狀態／耗時／訊息連結；`tgmux schedule runs`、`/schedule runs`）
- ✅ 定時任務：訊息觸發（`--on-message <regex> [--from-bot]`，含同 daemon 其他 bot 的輸出；去抖動、不自我觸發、每任務／每聊天室限速、需要建立者）
- ✅ 多 bot：群上下文共享（`groupContext`，被叫到時補看錯過的訊息，含其他 bot 的紀錄）、`/introduce`、隱私模式偵測（`getMe` `can_read_all_group_messages`，doctor 和 `/introduce` 提醒）
- ✅ 管理後台：新增／編輯定時任務（欄位檢查、預覽接下來 5 次）、執行紀錄頁；`tgmux setup --add-bot` 引導新增 bot，執行中的 daemon 直接上線，不用重啟（`src/bot-add.ts`）；⬜ 刪除 bot、換 token 仍要重啟
- ✅ 定時任務：執行身分（認領者 → `--run-as` → 建立者，失去身分時每天提示並附認領按鈕）與權限分級（`schedule.permissions` 的 create／manage／claim）、任務專屬話題（`--task-topic`，被刪會重開）、私訊投遞（`--dm`）、多群綁定（`--chats`，最多再 4 個）、前置條件 FD 3 輸出附加到 prompt、`--reasoning-effort`（Claude `--effort`、Codex `model_reasoning_effort`）
- ✅ 訊息觸發：關鍵字包含／排除（`--trigger-include`／`--trigger-exclude`）、每日上限（`--max-per-day`，重啟不歸零）、引用訊息附件在執行時下載並附上路徑
- ✅ 多 bot：跨機器 bot 名冊（hub `/v1/bots`，`tgmux bots` 列出其他機器，自我回報）、`/context-sharing on|off|default` 聊天室層級開關、編輯過的訊息以新版本取代
- ⬜ 撤回（刪除）訊息從近況與紀錄中移除：Telegram Bot API 不送刪除事件，做不到（已寫進 README／SECURITY.md）
- ⬜ 引用訊息：quote 的部分引用只取文字；引用的是很舊或 bot 看不到的訊息時，Telegram 仍會附上內容，但附件可能已過期無法下載

## 擴充與整合
- ✅ 整合（feat/integrations，見 docs/integrations-api.md）：事件匯流排＋hooks（`$TGMUX_HOME/hooks.json`，指令或 HTTP；`prompt.submit`、`chat.bot_added` 可同步攔截）；Trigger API（`tgmux api token add`、`POST /api/trigger`，同步／非同步、冪等鍵）；Webhook（`tgmux webhook add`，令牌或 HMAC、防重放、呼叫紀錄）；無聊天室會話（`tgmux session start|send|wait|bind|publish`）、`tgmux serve --api-only`；`recovery`（暫時性錯誤續跑、換備援 agent）與 `resources` 限制
- ✅ 語音：語音訊息轉文字、`/tts` 念上一則回覆的摘要；引擎可接 OpenAI 相容服務、whisper.cpp、edge-tts、piper 或自訂指令（測試用假引擎，未記錄真引擎實測）
- ✅ `/adopt` 接入本機 tmux 裡已在跑的 CLI 或最近的 Claude／Codex 對話，`/detach` 斷開（不動原 pane；沙箱 agent 不能用）
- ✅ Skills 與提示詞：`tgmux skills add|list|update|rm|show`、`tgmux prompt set|show|reset|history|rollback|export|import`，後台「自訂」頁可改、有快照可回滾
- ✅ 插件（feat/plugins，見 docs/plugins-api.md）：`tgmux plugin install|list|info|enable|disable|remove|service|skill`，加斜線指令、技能、MCP server 與受監管的常駐服務，依 bot 啟用；後台「插件」頁
- ✅ 模型代理：`modelProxy` + agent `options.modelProxy` 逐 agent 選用，每會話各自的 token、上游自動切換、金鑰加密存放（`tgmux model-proxy key set`、`status`），用量與預算記進帳本；後台「模型代理」頁
- ✅ 決策看板＋steward：`tgmux decide ask|list|cancel|answer`，附選項按鈕的卡片送到 steward 聊天室、答案回到原會話（已關閉的會話會被恢復）；`/decisions`、後台「決策看板」頁
- ✅ 聊天功能（feat/chat，見 docs/chat-api.md）：`/grant`／`/revoke` 與封鎖使用者、`/mention_mode`、`/oncall`、`/role`（版本與回滾）、`/model`／`/effort` 選單、`/repo`、`/relay`／`/quote`、`/assistant`（`assistantMode`）、專案模式（`/project`、`tgmux dispatch|report`、專案卡）、白板（`tgmux whiteboard`）、回覆回饋按鈕；後台「群組」頁的每聊天設定
- ✅ 介面語言（feat/i18n）：英文與繁體中文，`/lang en|zh-TW|auto|reset`、`locale`／`bots[].locale`（聊天 > bot > 全域）；全新安裝預設英文、既有設定沒寫 `locale` 維持繁體中文；CLI、後台、agent 路由提示跟著切換
- ✅ 管理後台第二輪（feat/dashboard2，見 docs/dashboard-api.md）：route registry、設定寫入（`/api/settings/patch`，原子寫入、版本衝突 409）、Telegram Mini App 登入（`/dash`，需 https 的 `dashboard.publicUrl`；owner／admin／viewer 角色）、會話看板、bot 設定、工作台、群組、監控、角色／skills／洞察、主機終端、總覽；Mini App 登入未記錄在真 Telegram 上的實測

## 測試
- ✅ 端對端測試（`test/e2e-*.test.ts`、`test/ext-e2e.test.ts`）：真 daemon（`src/cli.ts`，用 tsx 跑原始碼，不需要先 build）＋假 Bot API＋假 CLI＋隔離的 tmux server，檢查使用者在聊天室看到的內容
- ✅ 高負載下的穩定性：不共用固定資源（每個行程自己的 tmux server，`test/fixtures/isolate.ts` 預載；ext-e2e／runners2 不再用固定的 `tgmux-plg`／`tgmux-r2`，也不再對共用名稱 kill-server）；dashboard 埠改由核心挑空埠、等到「dashboard listening」才算啟動，被搶走時換埠重啟（原本 20000–40000 隨機埠落在本機的臨時埠範圍內，偶爾綁不到，dashboard／trigger／webhook／SIGTERM 幾個測試就一起失敗）；固定 sleep 換成條件等待（回合寫進 state.json、hub SIGHUP 的日誌行、workflow 用節點起訖時間判斷並行並等看板最後一次編輯送出、ext-e2e 等 daemon 的 IPC 開始監聽才呼叫 CLI，原本選單設好時 socket 可能還沒建立；runners2 的假 codex 子 agent 改由測試通知才結束，不再賭 1.5 秒內畫面先判定回合結束）；關機時間只對照 daemon 的 8 秒看門狗（exit code 0），不用固定毫秒數。`npm test` 連跑 5 次、CPU 半數核心滿載下 2 次全綠

## 已完成（摘要）
- 管理後台（subagent B）：Web Dashboard（會話、中斷／關閉、設定遮蔽、agents 檢查、日誌）、Web 終端（唯讀／可寫、每會話簽發會過期的連結、`/term`、共用擷取迴圈與逐列差異）、登入（token＋cookie、CSRF、同源、輪換）、「已關閉」分頁一鍵恢復
