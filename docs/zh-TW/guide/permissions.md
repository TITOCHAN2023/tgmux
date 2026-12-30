# 權限

[← README](../../../README.zh-TW.md)

這一頁說明 tgmux 裡誰可以做什麼，以及在哪裡設定。機密怎麼保存、威脅模型是什麼，請看[安全](security.md)。

## 三個原則

1. **能和 agent 說話，就幾乎等於有一個 shell。** 沒開沙箱的 agent 能做 daemon 系統帳號能做的所有事。只把權限給你願意讓他使用這個帳號的人。
2. **會產生權限的事，由主機決定。** bot 和 Telegram 登入可以使用或收回現有的權限；會給出新權限的設定，要在主機的終端機操作，或用 token 登入。
3. **每個 bot 各管各的。** 某個 bot 的管理員，不是其他 bot 的管理員，也不是主機的管理員。

## 身分

| 身分 | 設定位置 | 可以做 |
|---|---|---|
| 主機 | 主機的終端機，或 `tgmux dashboard` 的 token 連結 | 全部 |
| 全域管理員 | `admins` | 管理所有 bot、`/admin pair`、增減所有名單上的人 |
| 單一 bot 的管理員 | `bots[].admins` | 同類的管理功能，但只限那個 bot |
| 使用者 | `allowedUsers` 或 `bots[].allowedUsers` | 該 bot 的所有聊天指令和按鈕 |
| 訪客 | 授權、on-call 群組、開放私聊 | 和 agent 說話，加上少數無害的指令 |
| 其他人 | | 什麼都不能做；在群組裡可以申請 |

bot 有自己的名單（不是空的）時，**只**看那份名單；名單是空的或沒設，就用全域名單。所以清空某個 bot 的名單，是把它開放給全域使用者，不是關起來。反過來，名單填進第一個 ID 後，不在名單上的人都會被擋在外面，包括你自己，所以要把自己也加進去。`bots[].admins` 也一樣：在那個 bot 的聊天裡，只認它自己名單上的管理員（管理後台仍接受全域管理員）。

## 訪客

訪客的來源有：`/grant`（給一個人，有期限和則數；或給整個群組）、核准申請卡、`/oncall`、`p2pOpen`。他們和所在的聊天共用同一個會話和 agent。

- 可以：說話、傳檔案，在自己發起的回合裡回答 agent 的問題，使用 `/help`、`/start`，查看 `/role`、`/mention_mode`、`/assistant`，以及 `/close` 自己開的話題。
- 不行：其他指令、權限確認、停止和終端按鈕，替別人回答，或留下定時任務。
- `restrictGrantCommands` 會禁止個人授權的人用任何指令；`canTalkDaemonCommands` 可以多放行一些。`blockedUsers` 用來擋人，但擋不了該 bot 的使用者和管理員。

- 助理模式（`assistantMode`）本來就是給外人用的：私聊對所有人開放，把 bot 加進群組的人就是那裡的主人，所以它強制使用沙箱。`/revoke <使用者>` 會取消主人身分。

訪客還是可以叫 agent 做事，所以要給訪客用的 bot，請用開沙箱的 agent，或用獨立的系統帳號執行。

## 聊天指令

| 指令 | 誰可以用 |
|---|---|
| 會話、agent、資料夾、`/term`、`/schedule`、`/workflow`、`/g`、`/revoke` | 該 bot 的使用者 |
| `/admin`、`/grant` 與核准申請、`/oncall bind\|unbind`、`/assistant owner`、`/role team\|cap`、儲存角色 profile、`/cot`、`/models <值>`、`/budget override` | 該 bot 的管理員 |
| `/admin pair`、`/dash local\|public\|url`、`/dash shell lock\|off`、`/workspace`、修改 workflow 庫 | 全域管理員 |

- 只管單一 bot 的管理員使用 `/admin revoke`，只會改到那個 bot 的名單。對方的授權會一併收回。如果對方是某個 bot 專屬名單上的最後一人，會拒絕移除，因為名單一空，那個 bot 就會開放給全域使用者。
- 要改別人的定時任務，必須是建立者或管理員（[`schedule.permissions`](schedules.md)）。
- workflow 的關卡設了 `approvers` 時，會等名單上的人核准；要跳過也得是名單上的人。關卡和卡住的步驟只能由人決定，會話裡的 agent 不能。
- 按鈕只能透過它所屬的 bot 使用。
- agent 代表發起這一輪的人做事。同一輪裡有好幾個人說話時，以權限最小的那位為準；能回答它問題的，只有發起的人和該 bot 的使用者。把工作交給另一個 bot（`tgmux handoff`），這一輪裡的每個人都必須能使用那個 bot。
- agent 在沙箱裡執行的聊天，只有該 bot 的管理員能換成沒有沙箱的 agent（`/agent`、`/schedule --agent`、含有這種節點的 workflow）。沙箱裡的會話不能把工作交給沒有沙箱的 agent。
- `/term` 連結就是憑證。超過 `dashboard.termLinkMinutes`，或名單上的那位使用者失去權限後，連結就失效。訪客的連結到期才失效。

## 管理後台

| 角色 | 登入方式 | 可以做 |
|---|---|---|
| owner | token 連結，或[驗證碼和裝置金鑰](dashboard.md#用驗證碼和裝置金鑰登入) | 全部 |
| admin | 從 Telegram 開啟，全域管理員 | 管理功能，不含下面列出的項目 |
| 單一 bot 的 admin | 從 Telegram 開啟，只在 `bots[].admins` 裡 | 只看得到、改得了那些 bot；排程只能送到該 bot 看過的聊天 |
| viewer | 從 Telegram 開啟的使用者，且 `miniApp.viewers: true` | 唯讀頁面，只含自己能用的 bot |

**只能用 owner 登入做的事：** 使用者與管理員名單、`permissionMode`、`extraArgs`、`schedule.permissions`、管理後台的網址與登入方式、開放私聊、預設 on-call、助理模式、決策看板（`steward`）、排程的前置條件、建立或更換 API token 與 webhook、hook、插件、安裝或更新 skill、新增 bot、編輯 agent、`allowedBots`、`restrictGrantCommands`、`canTalkDaemonCommands`、`customPassthroughCommands`、`assistantTemplateDir`。

單一 bot 的 admin 看不到整台主機的頁面（設定檔、日誌、hook、連接器、skill、插件、自訂內容、模型代理、hub、系統）。Workflow 在管理後台只能看，私聊的白板不會列出。群組的上下文共享會影響群裡所有 bot，只有全域管理員能改。

管理不只一個 bot 的人，請從主要 bot 開啟管理後台；從其他 bot 開啟時，登入資料必須有 Telegram 的簽章。

**主機終端：** 要用 owner 登入，要有一位在主機上登記過的全域管理員，而且每次使用都要在 Telegram 確認（[說明](dashboard.md#主機終端)）。

## 主機上的指令

會給出權限或更改主機設定的指令，在 bot 的會話裡會被拒絕，所以不能叫 agent 代為執行：

| 會話裡會拒絕 | 會話裡仍可使用 |
|---|---|
| `setup`、`init`、`pair`、`service …`、`dashboard …`、`serve`、`attach` | `setup --help` |
| `secret set\|rm\|rekey`、`secret backend <位置>` | `secret list`、`secret backend` |
| `hub serve`、`hub token create\|revoke`、會更改憑證的 `hub cert …` | `hub status`、`hub token list`、`hub cert list` |
| `group login\|logout`、`model-proxy key …`、`agy-hook install\|uninstall` | 各自的 `status` |
| `plugin install\|enable\|disable\|remove`、`plugin service start\|stop\|restart` | `plugin list\|info\|skill`、`plugin service status\|logs` |
| `api token add\|revoke`、`webhook add\|rotate\|enable\|disable\|rm` | `api token list`、`webhook list\|logs` |
| `voice tts\|asr\|disable`、`hooks test` | `voice status\|test-tts\|test-asr`、`hooks list` |
| `skills add\|update\|rm`、`prompt set\|reset\|rollback\|import` | `skills list\|show`、`prompt show\|history\|export` |
| `decide answer` | `decide ask\|list\|cancel` |
| `session start\|send\|close\|bind\|publish`（以主機身分執行） | `session list\|result\|wait` |

- 沒有列為無害的指令也一律拒絕；清單是 `src/host-only.ts` 的 `BOT_COMMANDS`。
- `update`、`restart`、`stop`、`start` 刻意保留，讓你可以請 agent 更新 tgmux。
- `status`、`list`、`logs`、`doctor`、`usage` 只會讀取，可以使用。
- daemon 啟動的程式都算在會話裡，包括你自己的 hook、插件服務和排程前置條件。這些程式沒有會話憑證時，`schedule`、`workflow`、`whiteboard` 也會被拒絕。
- `tgmux dashboard shell on` 和 `tgmux dashboard otp setup`、`otp add` 還必須由人在互動式終端機執行。

`send`、`history`、`schedule`、`handoff`、`peers`、`ask`、`assign`、`whiteboard`、`workflow` 在會話裡執行，使用那個會話的憑證，作用範圍是它自己的聊天（[說明](security.md#每回合-ipc-憑證)）。其中 `peers`、`ask`、`assign` 可以接觸發問者的其他會話。會話關閉後，它的憑證就失效，連讀取也不行。

## API token 與 webhook

- **API token**：只能用範圍內的 bot 和聊天室。沒有 `--admin` 時不能設定 `workingDir` 和 `env`，`options.agent` 也不能從有沙箱的 agent 換成沒有沙箱的。
- **Webhook 連接器**：只能用自己的 bot 和自己的聊天室（有設話題時，也只限那個話題）。`?sessionId=` 和輪詢結果也受同樣的限制。`--allow-chats` 可以替 `--new-topic` 增加聊天室，也可以限制 `--request`；`--request` 沒有設它時，可以接觸這個 bot 的所有聊天室。詳見[整合](integrations.md#webhook)。

## 擋不住的情況

- **沒開沙箱的 agent。** 它用的是同一個系統帳號，讀得到設定檔和 token。上面的拒絕擋的是「請它幫忙做」，擋不了惡意程式。
- **檔案沙箱不是一道牆。** 它限制 agent 能讀寫的檔案，但和主機共用系統帳號、網路和 CLI 的登入，而且多數 CLI 的其他會話紀錄，它都能讀也能改（Claude 只限同一個目錄的）。對不信任的人，請用獨立的系統帳號或另一台機器。
- **token 連結外洩。** 它等於主機的鑰匙，請用 `tgmux dashboard rotate` 更換。
- **bot token 外洩。** 拿到的人就能控制那個 bot，請到 @BotFather 更換。你要加入的 bot，不要讓別人代為建立。

## 常見做法

| 你想要 | 怎麼做 |
|---|---|
| 只有自己用 | 不用設定：`allowedUsers` 和 `admins` 各一個 ID |
| 讓同事使用所有 bot | `/admin pair` |
| 讓同事只用某個 bot | 用 token 登入，把他和你自己的 ID 加進那個 bot 的 `allowedUsers` |
| 讓某人替團隊管一個 bot | 把他和你自己的 ID 加進 `bots[].admins` 和 `bots[].allowedUsers`，並用獨立的系統帳號執行 |
| 讓外人問個問題 | `/grant`，期限短、則數少 |
| 讓某人離開 | `/admin revoke`；訪客用 `/revoke`。如果他在對所有人開放的群組裡，還要用 `/revoke` 或 `/oncall unbind` 關閉，或封鎖他 |
