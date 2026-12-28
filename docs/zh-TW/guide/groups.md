# 群組：`/g`、話題與群上下文

[← README](../../../README.zh-TW.md)

在群組裡使用 tgmux：一個需求一個專屬空間（`/g`）、話題（`/t`、`/tw`）、私聊模式，以及 bot 如何補看群組訊息。在群組裡使用 bot 之前，請先到 @BotFather 關閉隱私模式（`/setprivacy` → Disable），這樣它才看得到沒有 @ 它的訊息；見[群上下文共享](#群上下文共享)。

在任何有 bot 的群組裡，你都可以直接跟它說話（預設要 @；見 `/mention_mode`）。在 forum 超級群組（已啟用 Topics）裡，每個話題是獨立的會話。

## 一個需求一個空間：`/g`

`/g <name>`（也可寫成 `/group`）會為一項任務建立專屬空間，**整個空間就是一個 CLI 會話**；它在裡面回答，不需要 @ bot。這對應 botmux 的「一鍵新會話群」。

Telegram bot 無法自己建立群組（Bot API 10.5 沒有建群的方法），所以 `/g` 有三種後端，用法相同（`group.backend`，或每次用 `/g --space topic|group|real` 指定）：

| | 話題（`topic`） | 你自己建的群（`request_chat`，預設） | 真群組（`mtproto`，選用） |
|---|---|---|---|
| 建立什麼 | Forum 超級群組裡的新話題 | 你在 Telegram 自己的聊天選擇器中建立（或挑選）的群組 | 新的超級群組 |
| 需要 | 已啟用話題的「工作區」群組，且 bot 是能管理話題的管理員 | 不需要任何東西：bot 會在你的私聊傳一個按鈕給你 | `tgmux group login`：用**你自己的 Telegram 帳號**建群 |
| 其他 bot（`--agents`） | 已在工作區裡的 bot | 回條裡有一鍵「加入群組」的連結（bot 不能拉 bot） | 自動加進新群並設為管理員 |
| 回條 | 話題的 t.me 連結 | 群組邀請連結 | 群組邀請連結 |

**你自己建的群（`request_chat`，預設）**：`/g <name>` 會在你和 bot 的私聊傳一個回覆鍵盤按鈕（Bot API `KeyboardButtonRequestChat`）；Telegram 只在私聊顯示這個按鈕，所以在群組裡傳 `/g` 會引導你到私聊。點它並選「建立新群組」（或你自己的某個群組）：Telegram 會用要求的管理員權限加入 bot，並告訴 tgmux 是哪個聊天室（`chat_shared`）。之後整個群組就是一個會話，跟真群組一樣。給 `/g` 的名稱會成為群組名稱；否則保留你在 Telegram 輸入的名稱。`✖️ 取消` 會放棄這個請求；請求的有效期限是一天。

想用 forum 話題？單次用 `/g --topic <name>`（或 `--space topic`），或設定 `"group": { "backend": "topic" }` 讓話題重新成為預設。

## 話題群：`/topics`

一個專案一個群，每個話題一個會話。傳 `/topics [名稱]`（tgmux 管理者），在和 bot 的私聊點「建立話題群」：Telegram 會建立已開啟話題的群組，並把 bot 設為有「管理話題」權限的管理員（Bot API `chat_is_forum`），tgmux 再把它設為工作區。已經有開啟話題的群組：把 bot 設為管理員並勾選「管理話題」，在群裡傳 `/topics`（或 `/workspace`）。`config.json` 的 `"group": { "workspaceChatId": -100… }` 和 `tgmux setup -y --workspace-chat <id>` 仍然可用。工作區同時只有一個；之前的話題群仍可各自使用。

在話題群裡：

- **在 Telegram 新增話題**，直接說需求。它會沿用主頁面（General）的目錄和 agent。群裡只有你一個人時不用 @；有其他人時由 `/mention_mode` 決定。
- **關閉話題**會關閉這個 daemon 在裡面的會話；**重新開啟**會恢復最近的會話。只有能操作 bot 的人會觸發。
- 在話題裡用 `/dismiss` 只結束該話題。在 General 用，仍會關閉所有會話，bot 也會離開。

`/g --topic` 會開在哪裡：如果是在 Forum 群組傳的，就開在那個群組；在其他地方則開在工作區；沒有工作區時，私聊會得到一個私聊話題（需要在 @BotFather 開啟 Threaded Mode）。以上都行不通時，管理者會收到「建立話題群」按鈕，群組建好後自動開出該話題。`tgmux doctor` 會檢查工作區是否已啟用話題，以及 bot 有沒有「管理話題」權限。

## 用法

```text
/g card race bug                        建立名為「card race bug」的空間，等你在裡面描述任務
/g                                      名稱一開始是「新會話 MM/DD HH:mm」（依聊天室語言），第一則訊息之後自動產生
/g --start find why cart prices are wrong   內文就是任務：建立後立刻開工，並自動產生標題
(引用一則訊息) /g --start                 任務就是被引用的訊息
/g payment refactor --agents codex --dir ~/pay --branch feat/refactor
/g --topic flaky test                   這次用 forum 話題，而不是新群組
```

| 選項 | 作用 |
|---|---|
| `--start` / `--no-start` | 把內文當成任務並立刻開工／只建立不開工（覆寫 `autoStart`） |
| `--agents a,b` / `--no-agents` | 帶上這個 daemon 的其他 bot（名稱、@username 或 id）；在指令裡 @ 它們效果相同。沒有 @ 的訊息由建立空間的 bot 回答；被 @ 的那個接手 |
| `--dir <path>` | 綁定工作目錄：空間裡每個 bot 開會話時都用它 |
| `--branch <branch>` | 從 `--dir`（或目前目錄）裡的儲存庫建立 git worktree 並綁定。它會檢查儲存庫存在、分支名稱有效、分支沒有被其他 worktree 使用，且目標路徑不存在（絕不覆寫）。預設放在 `<repo>-worktrees/<branch>`，可用 `group.worktreeDir` 更改 |
| `--space topic\|group\|real` | 這次改用話題／你在選擇器建的群／真群組（`--topic` 和 `--real` 是簡寫） |
| `--color <color>` | 話題圖示顏色：blue、yellow、purple、green、pink、red（預設輪替） |
| `--tag <tag>` / `--no-tag` | 顏色名稱（或 Telegram 話題圖示集中的 emoji）設定話題圖示；其他文字會變成名稱前綴 `[tag]`，標題自動產生時也會保留 |
| `--avatar name\|<image>\|<emoji>\|off` | 群組照片：名稱的首字（需要 `@napi-rs/canvas`）或主機上的 `.jpg`/`.png` 檔。話題不能有照片，只能有 emoji 圖示 |
| `--card` / `--no-card` | 在新空間釘選專案進度卡（與 `/project` 同一張卡）；bot 會用 `tgmux project` 持續更新 |
| `--role-profile <name>` | 新群組裡每個 bot 都套用自己在這個 `/role profile` 的設定（僅限真群組：角色是依聊天室設定的） |
| `--` | 後面的所有內容都算名稱或任務 |

- 選項只在第一行辨識；從第二行起，文字原樣當作任務；含空格的值要加引號。缺少值、重複的選項、找不到的 bot 和無效的分支，都會在建立前以錯誤回報。
- 使用 `--start` 時，第一回合的輸入是你的原話加上它的來源（來源聊天室、訊息 id、話題、被引用訊息的內容），不含原會話的上下文；被引用的訊息和帶附件的指令訊息會轉進新空間。
- 回條會回到你下指令的地方：話題連結或邀請連結（如果指令是在群組下的，連結會貼在該群組）。
- 同一個群組裡有多個 bot 時，由第一個被 @ 的 bot 負責建立；沒有 @ 時，由 `bots` 中第一個在這個群組裡的 bot 負責。

**會話名稱**：`/g` 空間裡的會話用空間的名稱；已有其他會話同名時，後面加上數字（`fleet`、`fleet 1`、`fleet 2`…）。群組或話題改名時，裡面的會話跟著改名，用 `/rename` 取過名字的除外。agent 清楚工作內容後，可以用 `tgmux rename '<名稱>'` 替自己的會話改名，`tgmux list` 和管理台就看得出每個會話在做什麼；用 `/rename` 取的名字不會被改掉。daemon 啟動時，會替以前沒有名稱的會話補上。

**自動標題**：沒有給名稱時，會用一次便宜的 CLI 單次呼叫產生不超過 20 字的標題，並重新命名話題（真群組則是群組名稱），同時重新命名 tgmux 會話。Claude 用 `claude -p --model haiku`（不載入工具或 MCP，不儲存會話），Codex 用 `codex exec`，Antigravity、OpenCode 和 Gemini 用各自的單次模式；子行程的環境會先清掉 `TGMUX_*`、`BOTMUX_*`、`CLAUDECODE` 和 `CLAUDE_CODE_*`，並有逾時限制。失敗時會在之後的訊息重試（至少間隔 30 秒和 2 分鐘，共三次），最後退回取前 20 個字。如果 agent 啟用了沙箱、設了 `group.autoTitle.enabled: false`，或該 CLI 沒有單次模式，就直接取前 20 個字。一旦有人手動重新命名話題／群組，就不會再自動改名。

```json
"group": {
  "backend": "topic",
  "workspaceChatId": -1001234567890,
  "iconColor": "auto",
  "autoTitle": { "enabled": true, "maxLen": 20, "timeoutMs": 45000 },
  "worktreeDir": "~/worktrees"
}
```

`autoTitle.command` 可以換成任何單次指令（提示詞會附加為最後一個參數）。

**每個 bot 的預設值**（`bots[].groupCreation`；指令中的選項優先）：

```json
{ "name": "main", "groupCreation": { "agents": ["codex"], "autoStart": true, "dir": "~/projects/app", "backend": "auto", "privateReplyMode": "chat", "tag": "ops", "avatar": "name", "card": false, "roleProfile": "collab-main" } }
```

**在 `/g` 空間內**：

- `/invite all`：建立邀請連結，並私訊傳給在 `/g` 來源聊天室發過言的人（從沒啟動過 bot 的人，bot 無法私訊；回覆會說明有幾位）。如果是話題，訊息也會附上加入工作區群組的連結。
- `/dismiss`：在話題裡，關閉其會話並關閉話題（訊息保留；不會離開工作區）。在群組裡，關閉這個 daemon 所有 bot 的會話，bot 也會離開。bot 不能刪除群組；對於用你的帳號建立的群組，`/dismiss delete` 會用該帳號刪除它。兩者都只有空間的建立者或管理者能用。

**管理後台**：協作 →「建立群組」是同一個表單（bot、空間、名稱、任務、其他 bot、目錄、分支、標籤、頭像、角色設定、進度卡）。效果等同你在和 bot 的私聊裡傳 `/g`：回條、群組選擇器和私聊話題都會出現在那裡。

## `/t`、`/tw`：在目前的 Forum 群組開話題

- `/t <title>`：在這個群組（或啟用話題的私聊）開新話題和新會話，沿用目前的目錄和 agent；如果換行後寫了任務，就會立刻開工。沒有標題時，先用「新會話 MM/DD HH:mm」，之後自動產生標題。
- `/tw <title>`：相同，但會先從目前目錄的儲存庫建立 git worktree（用 `--branch` 指定分支；沒給的話用 `tgmux/<MMDD-HHmm>-<title>`）。
- 也接受 `--dir`、`--branch` 和 `--color`。

## 私聊模式：`/reply-mode`

| 指令 | 作用 |
|---|---|
| `/reply-mode chat`（預設） | 整個私聊是一個連續的會話 |
| `/reply-mode topic` | 每則最上層的私訊開一個私聊話題，各有自己的會話；在話題裡回覆會接續該會話（需要 Threaded Mode，否則會警告並退回一般私聊） |
| `/reply-mode group` | 每則最上層的私訊開一個專屬空間並開工，像 `/g --start` |
| `/reply-mode inherit` | 回到 bot 的預設值（`groupCreation.privateReplyMode`） |

Telegram 指令不能含 `-`，所以選單項目是 `/reply_mode`；直接輸入 `/reply-mode` 也可以。

## 真群組模式（選用，用你自己的帳號）

```bash
tgmux group login     # api_id / api_hash (https://my.telegram.org)、手機號碼、登入碼、兩步驟驗證密碼
tgmux group status
tgmux group logout    # 在 Telegram 端撤銷會話並刪除本機副本
```

登入後，設定 `"group": { "backend": "mtproto" }`（或 `"auto"`：已登入就用真群組），或每次用 `/g --real`。之後 `/g` 會用你的帳號建立超級群組（`channels.createChannel`，megagroup），把 bot 加進去並設為管理員（它看得到所有訊息，不受隱私模式影響；可以重新命名群組、管理話題和邀請人，但不能新增管理員），並匯出邀請連結給你。tgmux 會記錄哪些群組是這樣建立的，每個這樣的群組就是一個會話。這個模式需要 MTProto 函式庫，由你自己安裝，只有用到時才載入：[teleproto](https://www.npmjs.com/package/teleproto)（優先；gramjs 的維護分支）或 [gramjs](https://www.npmjs.com/package/telegram)（npm 套件 `telegram`，上游已封存）。tgmux 先試 `teleproto`，再試 `telegram`；teleproto 保留了 tgmux 用到的 gramjs 呼叫，也能讀 gramjs 的會話字串，所以切換不需要重新登入。用安裝程式時，`install.sh --with-mtproto`（或之後執行 `tgmux update`）會安裝 gramjs；要裝 teleproto，執行 `cd ~/.tgmux/app && npm install --no-save teleproto`，每次 `tgmux update` 之後也要再做一次（它會依 lockfile 重新安裝套件）。只支援 SOCKS 或 MTProxy 代理，不支援 HTTP 代理：需要時，設定 `group.mtproto.proxy`（`{ "ip", "port", "socksType": 5 }`）或 `group.mtproto.useWSS: true`（使用 teleproto 時會變成它的 WebSocket 傳輸）。

**風險；啟用前請先讀完**：

- 登入的會話等同你帳號的**完整權限**（可以讀你所有的聊天室，並以你的身分發訊息）。tgmux 只用它來建群和加 bot，會話只以加密形式存在機敏資料庫（`tg-user-session`），不會記錄在日誌或顯示出來；但同一個系統帳號下的程式（包括 AI CLI 本身）理論上可以解密它，所以不要在共用或不受信任的主機上登入。
- Telegram 會對使用者帳號的建群和邀請做速率限制（flood wait）；濫用或被檢舉可能使帳號受限甚至被封，帳號能加入的群組數也有上限。tgmux 遇到速率限制時會回報要等多久，不會自動重試。
- 這是把個人帳號自動化（userbot）；使用前請自行確認是否符合 Telegram 的服務條款。預設是關的，只有你執行 `tgmux group login` 並設定後端之後才會使用。
- 不使用時，請執行 `tgmux group logout`，或在 Telegram 設定 → 裝置裡結束名為 tgmux 的會話。

## 群上下文共享

每個 bot 都會把它在群組裡看得到的訊息（包括沒有 @ 它的）記錄在自己的訊息紀錄裡。之後在某個群組或話題被叫到時，提示詞前面會加上一段「群組近況」：自它上次在那裡發言之後出現、而它沒有參與的訊息，由舊到新排列，標示是誰說的（名稱／@username，其他 bot 標為「(bot)」），不含它自己的訊息和斜線指令。同一個 daemon 裡其他 bot 的回覆和它們看到的訊息也會算進來，所以即使這個 bot 開著隱私模式，只要有一個 bot 看得到某則訊息，大家就都能補上。

```json
"groupContext": { "enabled": true, "maxMessages": 20, "maxChars": 4000 }
```

- **每個群組各自開關**：`/context-sharing on|off` 只改變這個群組（存在 state.json 並寫入稽核），`/context-sharing default` 回到跟隨全域設定，不帶參數則顯示目前狀態。即使全域 `enabled: false`，你也可以只對部分群組開啟。
- **編輯與刪除**：使用者編輯過的訊息，近況裡會顯示編輯後的內容（`edited_message` 更新會改寫紀錄）。Telegram Bot API 刪除訊息時**不會**通知 bot，所以被刪除的訊息仍會出現在近況和紀錄裡；這是平台限制，無法繞過。
- 只在群組裡生效（私聊不會漏掉東西）；只往回看 7 天；超過 `maxMessages` 則或 `maxChars` 字時，保留最新的並註明省略了幾則。單則訊息上限 600 字。
- 這段文字會計入模型的輸入 token；不想要的話設 `"enabled": false`。關閉訊息紀錄（`history.enabled: false`）時，這個功能也不會運作。
- **Telegram 隱私模式**：預設 bot 在群組裡只看得到指令、@ 提及和對它的回覆。要讓它看到所有訊息，對 @BotFather 傳 `/setprivacy` → 選 bot → `Disable`（改完後要把 bot 從群組移除再加回來才會生效），或讓 bot 當群組管理員。`tgmux doctor` 會用 `getMe` 的 `can_read_all_group_messages` 檢查每個 bot，`/introduce` 在群組裡也會提醒。

`/introduce` 讓 bot 在聊天室自我介紹：它用哪個 agent、能做什麼、在群組裡怎麼叫它，以及同一個 daemon 還有哪些 bot（和它們有沒有在這個聊天室）。在同一個群組加入多個 bot 之後，請每個 bot 各傳一次，讓大家知道該叫誰。
