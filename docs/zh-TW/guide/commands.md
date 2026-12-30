# 指令

[← README](../../../README.zh-TW.md)

## 聊天指令

在和 bot 的私聊，或 bot 所在的群組／話題裡傳送。其他以 `/` 開頭的訊息會原樣傳給 CLI（例如 `/compact`），不加外層包裝，也不期待回覆。

### 會話

| 指令 | 作用 |
|---|---|
| `/new [path]` | 開新會話 |
| `/stop` | 中斷目前回合，會話會保留 |
| `/status` | 顯示會話狀態 |
| `/cd <path>` | 更換工作目錄。會開新會話，因為 Claude 的歷史是依目錄儲存的 |
| `/agent [id]`（`/cli`，舊名 `/mode`） | 切換 CLI；不帶 id 時列出 agent |
| `/attach` | 顯示 `tmux attach` 指令 |
| `/term` | 取得可輸入的網頁終端連結。一律用私訊傳送，不會貼在群組裡 |
| `/close` | 關閉會話。歷史會保留；之後可用 `/resume` 回來 |
| `/sessions` | 這個聊天室執行中和最近關閉的會話（含所有話題）；已關閉的有「▶ 恢復」按鈕 |
| `/resume [id]` | 恢復已關閉的會話：同一個 agent、目錄和 CLI 會話（tmux agent 會重新接回或用 resume 重啟）。不帶 id 時恢復這裡最近關閉的那個；若這裡已有會話，不帶 id 的 `/resume` 會原樣傳給 CLI。帶其他聊天室的完整會話 id 時，會像 `/fork` 一樣把會話複製到這裡 |
| `/retry` | 重送會話的上一則訊息（冷卻 10 秒；執行中請先 `/stop`） |
| `/rename <name>` | 幫會話命名（顯示在 `/status`、`/sessions`、管理後台、`tgmux list`）。CLI 執行中時，CLI 自己的名稱也會同步：Claude（tmux）會收到 `/rename <name>`（若有回合在跑，等回合結束後），Codex 用 app-server 的 `thread/name/set`；其他 CLI 只改 tgmux 的名稱。不帶名稱時（Claude tmux、閒置）：`/rename` 會交給 Claude，由 Claude 幫對話取名，tgmux 再從 transcript 讀回 `custom-title` |
| `/restart` | 重啟 CLI 行程，並用 resume 接續同一個上下文 |
| `/fork <task>` | 分叉出新會話，以該任務作為第一則訊息。Claude 用 `--resume <id> --fork-session`，Codex 用 `thread/fork`（完整上下文）；其他 CLI 會拿到最近對話的摘要。在 forum 群組（bot 需要「管理話題」權限）和有話題的私聊裡會開新話題；其他地方由新會話取代目前這個（原本的可用 `/resume` 找回）。來源忙碌時排隊 |
| `/forklist` | 從這個會話分叉出去的會話：狀態、上下文如何繼承、話題連結 |
| `/relay` | 把你的會話移到這裡 |
| `/quote` | 引用另一個話題當素材 |
| `/adopt`、`/detach` | 接上已在本機 tmux 裡執行的 CLI，或最近的 Claude / Codex 對話；`/detach` 讓 CLI 繼續執行。見[整合](integrations.md) |

### 顯示

| 指令 | 作用 |
|---|---|
| `/cot on\|off` | 整個聊天室顯示或隱藏工具時間軸和思考片段（狀態列保留）。和 botmux 一樣只限管理者 |
| `/screenshot`（`/shot`） | 傳送終端截圖（tmux agent） |
| `/display screenshot\|hidden` | 回合執行中的即時截圖（每個會話各自設定，預設開啟） |
| `/keys` | 終端按鍵板：Esc ↑ ↓ Enter Tab ^C |
| `/card pin on\|off\|status` | 在這個群組釘選狀態卡 |

### 模型與工作

| 指令 | 作用 |
|---|---|
| `/model`、`/effort` | 用按鈕切換模型／推理強度 |
| `/modelpin <model> [effort]` | 為這個聊天室固定模型和強度 |
| `/models <model\|default> [effort]` | 管理者：bot 開新會話時的預設模型 |
| `/repo` | 選一個儲存庫並開新會話（`/repo wt` 會先建立 worktree） |
| `/role …` | bot 在這個聊天室的角色（人設）：`set`、`set-mode`、`inject`、`team`、`cap`、`profile` |
| `/rewind`、`/btw <question>` | Claude（tmux）：倒回；不打斷工作，順便問一個旁支問題 |
| `/idlecompact on\|off\|<minutes>` | 自動壓縮閒置的會話 |
| `/autoclose <minutes>\|off` | 自動關閉閒置的會話 |
| `/project enable\|disable\|status\|card` | 專案模式和釘選的進度卡 |
| `/assistant [status\|claim\|owner <id>]` | 個人助理模式 |
| `/usage` | 這個會話，以及這個聊天室今天和 7 天內的 token 用量，並附上 CLI 自己的用量畫面（Claude 和 Antigravity 用 `/usage`，Codex 用 `/status`；忙碌時等這輪結束再傳；可用 agent 的 `options.usageCommand` 改指令，`false` 關閉） |
| `/budget` | 今天的預算使用量。管理者：`/budget override` 解除這個聊天室今天的限制，`/budget clear` 還原 |
| `/tts` | 把上一則回覆念成簡短的語音摘要 |
| `/skills` | 已安裝的技能 |

### 群組、自動化與 bot

| 指令 | 作用 |
|---|---|
| `/g [name] [options]`（`/group`） | 一個需求一個專屬空間；見[群組](groups.md) |
| `/t [title]`、`/tw [title]` | 在這個 forum 群組開新話題和會話；`/tw` 會先建立 git worktree |
| `/reply-mode chat\|topic\|group` | 每則新的私訊如何開啟會話（選單項目為 `/reply_mode`） |
| `/topics [名稱]` | 管理者：點一個按鈕建立話題群；在 forum 群組裡等同 `/workspace` |
| `/workspace` | 管理者：把這個 forum 群組設為 `/g --topic` 的工作區 |
| `/invite all`、`/dismiss` | 在 `/g` 空間內：邀請原聊天室的人；關閉空間 |
| `/grant [count]`、`/revoke` | 讓群組裡的其他人可以跟 bot 說話（整個群組，或回覆／@ 某人；限管理員）；收回 |
| `/mention_mode always\|topic\|never\|ambient` | 群組是否需要 @ bot |
| `/oncall bind <dir>\|unbind\|status` | 值班群組：任何人都能問，目錄固定（限管理員設定） |
| `/serial on\|off` | 群組訊息一次處理一則 |
| `/context-sharing on\|off\|default` | 這個群組的群上下文共享（選單項目為 `/context_sharing`）；見[群組](groups.md#群上下文共享) |
| `/schedule …` | 定時任務；見[定時任務](schedules.md) |
| `/workflow …` | Workflow；見 [Workflow](workflows.md) |
| `/decisions [id]` | 決策看板上待處理的決策 |
| `/bots` | 這個 daemon 的 bot（有 hub 時也包含其他機器上的） |
| `/peers [on\|off]` | 你的其他會話能不能查看這裡、來提問或派工作；並列出最近的往來（見[多 bot](multi-bot.md)） |
| `/introduce` | bot 自我介紹：agent、能做什麼、怎麼叫它、其他 bot；隱私模式開啟時會提醒 |
| `/dash` | 以 Telegram Mini App 開啟管理後台 |
| `/dash local\|public [port]` | 監聽模式：只限本機（自己接 tunnel）／對外開放（全域管理員，立即生效） |
| `/dash shell [lock\|off]` | 管理後台的主機終端：查看、立即上鎖、停用（[說明](dashboard.md#主機終端)） |
| `/dash url [<網域>\|<ip:port>\|off]` | 連結使用的自訂網址；不帶參數時顯示目前設定並測試 |
| `/lang <code>\|auto\|reset` | 這個聊天室的介面語言；見[設定](configuration.md#語言) |
| `/pair <code>` | 用配對碼加入白名單 |
| `/admin …` | 僅限管理者，見下方 |
| `/help` | 指令清單 |

Telegram 指令不能含 `-`，所以選單顯示 `/reply_mode`、`/context_sharing` 和 `/mention_mode`；直接輸入帶 `-` 的寫法也可以。

**引用訊息**：回覆（引用）一則訊息並呼叫 bot，提示會以「使用者引用了訊息 #N（誰）：「內容」」開頭。被引用訊息的圖片和檔案也會下載，路徑交給 agent（每個最大 20 MB，與一般附件相同）。forum 話題自動產生的「開話題」訊息不算引用。

**附件**：圖片、檔案和語音訊息會下載到本機，路徑交給 CLI。設定好語音轉文字後，語音訊息會被轉成文字（[整合](integrations.md)）。

## 管理者指令（`/admin`）

僅限管理者；其他人會被拒絕，嘗試也會寫入稽核紀錄。變更會寫回 `config.json`（原子寫入，其他欄位保留）並立即生效。

| 指令 | 作用 |
|---|---|
| `/admin users` | 列出 `allowedUsers`（★ 表示管理者）和每個 bot 自己的名單 |
| `/admin pair` | 全域管理員可用。一次性配對碼，一律用私訊傳送（即使在群組裡使用）。如果你從沒私訊過 bot，它會請你先傳 `/start` |
| `/admin revoke <userId>` | 從 `allowedUsers`、`admins` 和每個 bot 的名單移除；從下一則訊息起就被拒絕。只管單一 bot 的管理員只會改到那個 bot 自己的名單。不能移除自己或最後一位管理者 |
| `/admin promote <userId>` / `demote <userId>` | 設為管理者／取消管理者（必須已在 `allowedUsers` 裡；不能降級最後一位管理者） |
| `/admin sessions` | 所有聊天室和 bot 執行中的會話 |
| `/admin kill <id>` | 關閉任何聊天室的會話（id 前綴需唯一） |

- **每個 bot 各自的管理者**：設有 `bots[].admins` 的 bot 只認自己的名單（否則用全域的 `admins`）。在那個 bot 上，`/admin promote|demote` 修改它自己的名單，`/admin sessions|kill` 只看得到它自己的會話。在那裡，`/admin revoke` 只改它自己的名單，`/admin pair` 不能用。
- **選單依身分而異**：所有人都看到一般指令；管理者在和 bot 的私聊裡還會看到 `/admin`（Telegram `BotCommandScope`，`scope: chat`），在 promote / demote / revoke 和第一次配對後立即更新。群組選單對所有人相同（Telegram 只認「群組管理員」）；你仍然可以在群組裡輸入 `/admin`。

## 配對

`tgmux setup` 會印出一組配對碼；`tgmux pair [--ttl MIN]` 產生新的（預設 10 分鐘）。用你自己的帳號對 bot 傳送 `/pair ABCD-EFGH`。第一個配對的人會成為管理者。只儲存配對碼的雜湊值；用過或過期就失效。短時間內猜錯 5 次的人會被封鎖一段時間，累計猜錯 10 次後配對碼就作廢。

## `tgmux` 指令

不帶參數執行 `tgmux` 可看完整清單。多數子指令都有 `--help`。

| 指令 | 用途 |
|---|---|
| `tgmux setup` | 互動式設定；腳本化旗標見 `--help`。見[維運](operations.md#設定精靈) |
| `tgmux pair [--ttl MIN]` | 新的配對碼 |
| `tgmux doctor [--offline]` | 檢查環境 |
| `tgmux start [-d] [--console]`、`stop`、`restart [--force]`、`status [--json]`、`logs [-f] [-n N]` | daemon 生命週期；見[維運](operations.md) |
| `tgmux service install\|uninstall` | 開機服務（systemd 使用者單元或 cron） |
| `tgmux update [--check] [--dry-run] [--force]` | 拉取、重建並重啟（別名 `upgrade`） |
| `tgmux init` | 只建立 `~/.tgmux/config.json` |
| `tgmux list`、`tgmux attach <id-prefix>` | 列出會話；進入 tmux 會話（Ctrl-b d 離開） |
| `tgmux dashboard [current\|rotate]` | 管理後台登入連結／輪換其 token |
| `tgmux dashboard shell [on <Telegram ID>\|lock\|off]` | 誰可以確認[主機終端](dashboard.md#主機終端)；`on` 只能在主機的終端機執行 |
| `tgmux dashboard otp [setup\|add [名稱]\|status\|devices\|remove <ID>\|off]` | [用驗證碼和裝置金鑰登入管理後台](dashboard.md#用驗證碼和裝置金鑰登入)；`setup` 和 `add` 只能在主機的終端機執行 |
| `tgmux dashboard local\|public [port]`, `tgmux dashboard url …` | 同 `/dash local`、`/dash public`、`/dash url` |
| `tgmux send`、`history`、`skill`、`bots`、`handoff`、`peers`、`ask`、`assign`、`schedule`、`workflow`、`decide`、`project`、`dispatch`、`report`、`whiteboard` | 由會話裡的 agent 使用；見[回覆方式](reply-modes.md)和各主題頁面 |
| `tgmux usage` | 從帳本查 token 用量 |
| `tgmux secret list\|set\|rm\|rekey\|backend` | 加密的機敏資料庫；見[安全](security.md) |
| `tgmux hub …` | 中心化 hub；見[紀錄與 hub](history-and-hub.md) |
| `tgmux group login\|logout\|status` | 用你自己的帳號建真群組（MTProto） |
| `tgmux agy-hook install\|uninstall\|status` | Antigravity 提問轉發 |
| `tgmux serve --api-only`、`session …`、`api token …`、`webhook …`、`hooks …`、`voice …`、`skills …`、`prompt …` | [整合](integrations.md) |
| `tgmux plugin …`、`model-proxy …` | [插件、代理、決策](plugins-proxy-decisions.md) |
