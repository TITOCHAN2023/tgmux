# 安全

[← README](../../../README.zh-TW.md)

bot 會在你的機器上執行指令，所以等同於遠端 shell。完整的威脅模型、儲存位置，以及如何回報漏洞：[SECURITY.md](../../../SECURITY.md)。

## 基本原則

誰可以做什麼，整理在一頁：[權限](permissions.md)。

- 設定 `allowedUsers`（配對會幫你做）並保持精簡。空的名單表示拒絕所有人。
- 只在隔離的環境使用 `permissionMode: bypassPermissions`。
- 管理後台 token（`~/.tgmux/dashboard-token`，權限 600）和可輸入的終端連結都是管理者憑證。不要貼在群組裡；用 `tgmux dashboard rotate` 輪換。
- 管理後台的[主機終端](dashboard.md#主機終端)預設關閉，只限 owner 登入，每次使用都要在 Telegram 確認。
- **只有主機能決定的事。** 會給人權限的設定（`allowedUsers`、`admins`、`permissionMode`、`extraArgs`、`schedule.permissions`、管理後台的網址與登入方式、開放私聊、預設 on-call 群組、助理模式、決策看板、執行指令的 hook、排程的前置條件、API token 與 webhook、安裝 skill 和 plugin），只能用 owner 登入（token 連結，或驗證碼和裝置金鑰）或直接改 `config.json`，從 Telegram 開的管理後台不能改。全域管理員仍可用 `/admin` 加人；只管單一 bot 的管理員只能改那個 bot 自己的名單；在管理後台也只能動那個 bot 的會話、聊天、排程和設定。token 連結、`tgmux dashboard shell on`、`tgmux dashboard otp`、`tgmux pair`、`tgmux api token add`、`tgmux webhook add` 和[其他主機指令](permissions.md#主機上的指令)在 bot 會話裡會被拒絕。如果聊天的 agent 沒開沙箱，仍可用 `/schedule` 設定前置條件，因為對方本來就能叫 agent 執行指令。
- 這個限制擋的是「叫 agent 幫忙做」。沒開沙箱的 agent 用的是同一個系統帳號，仍然讀得到這些檔案。要讓別人管理某個 bot，請用獨立的系統帳號執行它。只把預設 agent 設成開沙箱並不夠，因為該 bot 的管理員可以用 `/agent` 換成別的；`assistantMode` 則會讓所有 agent 都進沙箱。
- 如果需要額外的檔案系統邊界，請在[檔案沙箱](agents.md#檔案沙箱選用)裡執行 agent。

## 機敏資料

- **機敏資料加密儲存**：bot token 和 hub token 存在 `~/.tgmux/secrets.json`，用 AES-256-GCM 加密（每筆有隨機 nonce）。金鑰在 `~/.tgmux/secrets.key`（第一次使用時產生，權限 600）；你也可以改用環境變數 `TGMUX_MASTER_KEY`，或放進系統鑰匙圈（見下方）。舊版的明文 `~/.tgmux/token` 會在啟動時自動搬進加密檔並刪除。
  - 金鑰檔和資料在同一台機器上：這能防止備份或複製出去的資料外洩，但**擋不住**同一個系統帳號下執行的程式（包括 AI CLI 本身）。需要更強的隔離時，請把 `TGMUX_MASTER_KEY` 放在獨立的機密管理工具裡。
  - 權限不是 600、擁有者不是你，或是符號連結的憑證檔，一律拒絕使用。
- **管理機敏資料**：`tgmux secret list`、`tgmux secret set bot-token`（從 stdin 讀取）、`tgmux secret rm <name>`。不提供印出明文的指令。
- **主金鑰輪換**：`tgmux secret rekey` 用新金鑰重新加密所有機敏資料。它會先做備份（`secrets.json.rekey-backup`、`secrets.key.rekey-backup`，權限 600），確認寫入無誤後才刪除；中途失敗時會還原，中途斷電時，下次讀取會自動使用備份裡的舊金鑰，之後再執行一次 `rekey` 就能完成。如果你使用 `TGMUX_MASTER_KEY`，執行前請把新值放進 `TGMUX_NEW_MASTER_KEY`，成功後再把 `TGMUX_MASTER_KEY` 換成新值。完成後執行 `tgmux restart`。
- **系統鑰匙圈**：`tgmux secret backend keychain` 把主金鑰搬進系統鑰匙圈（Linux 透過 libsecret 的 `secret-tool`，macOS 透過 `security`）並刪除 `secrets.key`；`tgmux secret backend file` 再搬回檔案；`tgmux secret backend` 顯示目前的位置。鑰匙圈通常需要已解鎖的桌面會話（D-Bus），所以無介面的主機或 systemd 服務可能讀不到。macOS 的部分還沒有在真機上測試過。

## 每回合 IPC 憑證

- **每回合 IPC 憑證**：每個回合開始時，daemon 會產生一組新的短效憑證。tmux 類 agent 從 `~/.tgmux/run/turn/<session>/token` 讀取（權限 600，在沙箱裡只看得到自己的），無介面 agent 從環境變數 `TGMUX_TURN_TOKEN` 取得（每個行程一個）。`tgmux send`、`schedule`、`handoff`、`peers`／`ask`／`assign` 和提問轉發只在回合進行中，以及回合結束後的寬限期（預設 120 秒）內有效；`/close` 和 `/restart` 會立即撤銷。舊會話的 secret 在回合期間仍可使用（`ipc.sessionSecret`）；設為 `never` 就只接受每回合憑證。背景程式在回合結束後嘗試傳訊息會被拒絕，並記入稽核日誌。
- **CLI 環境裡不再有長效 secret**：新啟動的 CLI 環境變數裡沒有 `TGMUX_SECRET`。tmux 類 agent 的 hook，以及回合之外的唯讀指令（`tgmux history`、`bots`）改用 `~/.tgmux/run/turn/<session>/session` 裡的行程憑證（每次啟動／重新接回都是新的，`/close` 和 `/restart` 會撤銷）；無介面 agent 用 `TGMUX_TURN_TOKEN`。行程憑證隨時可以讀取，但對聊天室的動作仍然只在回合期間和寬限期內有效。daemon 只儲存這些憑證的 SHA-256 雜湊和到期時間（`~/.tgmux/run/turn/state.json`，權限 600，在沙箱裡看不到），所以 daemon 重啟時，進行中的回合仍可以 `tgmux send`（最長 `ipc.restartWindowMinutes`）。**相容性**：升級前就已在執行的 tmux 會話，環境裡仍有舊的 secret，會照原樣繼續運作（依 `ipc.sessionSecret`）；執行 `/restart` 後就會改用新做法。如果你需要舊的行為（例如你自己的腳本讀 `TGMUX_SECRET`），請設定 `ipc.secretInEnv: true`。
- 子行程拿不到 bot token；`tgmux send` 和 `tgmux history` 必須帶上會話自己的憑證，而且只能存取自己的聊天室。

## 用驗證碼和裝置金鑰登入

選用功能，預設關閉（[設定方式](dashboard.md#用驗證碼和裝置金鑰登入)）。它的權限等同 token 連結，所以要清楚誰能進來：

| 對方拿到 | 能登入嗎 |
|---|---|
| 對外網址 | 不能。失敗次數有單一位址和全部位址兩種限制。但對方可以讓這個登入方式一直處於鎖定；token 連結不受影響 |
| 驗證碼或它的密鑰 | 不能，還缺裝置金鑰 |
| 已解鎖的裝置，但沒有驗證器 App | 不能。如果 App 就在同一支手機上，那支手機和它的螢幕鎖就等於兩個因素 |
| 假的登入頁 | 不能。瀏覽器只替真正的網址簽章，驗證碼也只能用一次 |
| bot 管理員的帳號，或叫 agent 代為設定 | 不能。設定和新增裝置都需要主機的終端機。全域管理員可以更改對外網址，但那會讓這個登入方式停用 |
| 用同一個系統帳號執行的程式 | 能。它可以讀寫 tgmux 的檔案，和其他資料一樣 |
| 已登入瀏覽器的 cookie | 能，直到那個瀏覽器登出、裝置被移除或執行 `rotate`。它不能用來新增裝置，但 owner 可以建立其他存取方式，例如 API token |

- 許多手機和密碼管理工具會透過帳號同步 passkey（iCloud 鑰匙圈、Google 密碼管理工具），能登入該帳號的人也可能取得金鑰。登記這類金鑰時，終端機會提醒。實體安全金鑰和電腦本身的金鑰不會同步。
- 驗證碼的密鑰放在加密儲存區（`dashboard-otp`），公鑰和計數器放在 `~/.tgmux/dashboard-login/`（權限 600，沙箱裡看不到）。

**手機遺失或被偷：** 在主機執行 `tgmux dashboard otp off`，再用新手機執行 `setup`。舊的密鑰和金鑰會刪除，用它們登入的瀏覽器也會登出。如果手機當時可能沒上鎖，請再執行 `tgmux dashboard rotate`，並檢查 API token、webhook 和 agent。沒有主機的存取權就不能停用或新增裝置，也沒有備用碼；這時仍可用 token 連結或 SSH。

## 稽核日誌

- **稽核日誌**：`~/.tgmux/audit/YYYY-MM.jsonl` 記錄被拒絕的使用者、IPC 驗證失敗、會話建立／關閉、機敏資料寫入、紀錄讀取和 hub 驗證失敗等事件，token 類欄位會自動遮蔽。

## 其他

- **主動私訊**：`tgmux send --dm caller '內容'`（或 `--dm <userId>`）只能私訊這個回合的發起者或管理者。如果收件人從沒私訊過 bot，Telegram 會拒絕（403），指令會回報「請對方先對 bot 傳 /start」，而不是退回貼到群組裡。
- **`/g` 真群組模式**：選用；它用你自己的 Telegram 帳號建群，會話擁有該帳號的完整權限，且只在本機加密儲存；有 Telegram 的速率限制和帳號風險，見[群組 → 真群組模式](groups.md#真群組模式選用用你自己的帳號)。
