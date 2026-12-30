# 定時任務

[← README](../../../README.zh-TW.md)

時間到了，daemon 會把提示詞送進目標聊天室（話題）的會話。如果沒有會話，就開一個，回覆照常串流回聊天室。

## 在聊天室裡

```text
/schedule 0 9 * * * 整理昨天的 issue
/schedule 0 9 * * 1-5 檢查 CI；只有紅燈時才出聲
/schedule every 30m silent 檢查服務；只有掛掉時才用 tgmux send 通知
/schedule 每天9:00 整理昨天的 issue          （中文時間表達式也可以）
/schedule list            /schedule remove <id>     /schedule pause|resume|run <id>
```

時間表達式後面可以加關鍵字 `silent`（`靜默`）、`新話題`（每次執行開新話題）、`專屬話題`（一個固定的專屬話題）或 `私訊`（私訊），以及下面任何 `--flag`。

## 從會話或主機（`tgmux schedule`）

在會話裡，CLI 使用 `tgmux schedule`（和 `tgmux send` 一樣，用會話自己的 secret 驗證，而且只看得到、改得動屬於自己的 bot 和聊天室的任務）：

```bash
tgmux schedule add "every 2h" "巡檢服務" [--name N] [--silent] [--top-level]
tgmux schedule add "2026-12-31T10:00" "發版提醒"
tgmux schedule add "7 10 * * *" "PR #123 合併後，切回主幹" --until-done --deadline 2026-12-20 [--retry-every 6h]
tgmux schedule list [--all] [--json]
tgmux schedule update <id> --schedule "0 9 * * 1-5" --prompt "新的內容"
tgmux schedule pause|resume|remove|run <id>
tgmux schedule done <id|self> --note "已切回主幹"
```

## 行為

- **時間表達式**：5 欄位的 cron（`@daily` 這類巨集也可以）、`every 30m`（能整除 60 分鐘／24 小時的間隔會對齊時鐘）、`30m` / `in 2h`（單次）、ISO 時間、`每天9:00`、`工作日每天9:00`、`每週一10:00`、`每月1號9:00`、`每小時`、`30分鐘後`、`明天9:00`。cron 和中文寫法依設定的 `timezone` 計算；沒有時區的 ISO 時間也用那個時區。（中文寫法是解析器接受的唯一自然語言形式；英文寫法是 cron、`@` 巨集、`every <duration>`、`in <duration>` / `<duration>` 和 ISO 時間。）
- **位置**：預設是建立任務的那個聊天室和話題；`--top-level` 改成聊天室的主頁面。從主機終端機（會話之外）要加 `--chat <id> [--thread <id>] [--bot <name>]`；在那裡可以看到和管理所有任務。
- **靜默**（`--silent`，或 `/schedule` 裡的關鍵字 `silent` / `靜默`）：不送出開始通知，串流的回覆也不送達；agent 需要通知人時，自己呼叫 `tgmux send`。
- **做完為止**（`--until-done`）：每次執行時，提示詞結尾會附上執行次數、期限和如何標記完成；任務要等 agent 確認工作完成並執行 `tgmux schedule done <id>` 才會結束。單次任務結束後如果沒有被標記完成，會在 `--retry-every`（預設 1 天）後再跑一次；送達失敗會在 1 小時內重試。到了 `--deadline` 時，會再做最後一次收尾執行，然後任務以「已過期」關閉。
- **儲存**：`~/.tgmux/schedules.json`（權限 600，原子寫入），記錄下次執行時間、上次執行的時段，以及帳本（執行、失敗、錯過的次數）。
- **重啟與補跑**：「下次執行時間」會在送達之前就寫進檔案，所以 daemon 當掉或重啟都不會讓同一個時段跑兩次（送達途中被中斷的執行會記為失敗，不會重送）。排定時間之後 5 分鐘內都算準時。對於 daemon 停機期間錯過的時段：週期性任務直接跳到下一次（記為「錯過」）；單次任務如果在 24 小時內就補跑一次，否則以「錯過」關閉；`--until-done` 任務會立刻補跑一次，然後回到原本的節奏。暫停期間的時段，恢復後不會補。
- 管理後台的「定時任務」分頁可以新增、編輯（表單會驗證欄位並預覽接下來 5 次執行時間）、暫停、恢復、立即執行和刪除任務；每個任務都有「執行紀錄」頁。
- 本機 socket 的權限是 600，所以同一個系統帳號下的任何程式（包括 agent 本身）都能連線。會話範圍限制是為了防止誤操作，不是對抗同帳號下程式的安全邊界。

## 進階選項

這些選項可以透過 `tgmux schedule add|update`、`/schedule` 和管理後台設定，全部存在 `schedules.json`：

```bash
tgmux schedule add "0 9 * * *" "準備日報" --workdays             # 只在工作日（使用假日清單檔）
tgmux schedule add "every 30m" "檢查部署結果" --if 'test -f deploy.done' --if-timeout 20s
tgmux schedule add "每天17:30" "產生今天的討論摘要" --new-topic    # 每次執行都開新話題
tgmux schedule add "every 30m" "檢查服務，只有異常時才回報" --silent --agent codex --model gpt-5-mini
tgmux schedule add "every 1h" "巡檢" --notify-failures 3          # 連續失敗 3 次後通知建立者（預設 3，0 = 不通知）
tgmux schedule add "每天9:00" "準備日報" --task-topic --reasoning-effort high   # 一個固定話題，推理強度 high
tgmux schedule add "0 18 * * 1-5" "今天的待辦" --dm --run-as 123456789          # 私訊給執行身分
tgmux schedule add "every 1h" "巡檢" --chats '-100123,-100456/7'                 # 同時送到其他聊天室
tgmux schedule add "every 30m" "檢查磁碟" --if 'df -h / >&3; test -f /srv/ready'   # FD 3 的輸出會附加到提示詞
tgmux schedule claim <id>                                       # 認領任務；之後以你的身分執行
tgmux schedule update <id> --no-workdays --no-if --no-new-topic --no-agent --no-model --no-task-topic --no-dm --no-chats --no-run-as
tgmux schedule runs <id>                                         # 最近的執行紀錄
tgmux schedule preview "0 9 * * *" --workdays                    # 接下來 5 次執行
```

```text
/schedule 每天9:00 新話題 --workdays 整理昨天的 issue
/schedule update <id> --if 'test -f /srv/ready.flag'
/schedule runs <id>
```

- **工作日曆**（`--workdays`，或用 `--calendar <name>` 選擇日曆）：只有自動觸發的週期性任務會查日曆，非工作日會被跳過（記為「略過」，不算失敗，之後也不補）。手動執行、訊息觸發，以及 `--until-done` 期限時的收尾執行都忽略日曆；單次任務不能使用它。如果希望任務也在落在週末的補班日執行，請把排程寫成每天（`0 9 * * *`），不要寫 `1-5`。tgmux 不附任何國家的假日資料，所以請自己維護 `~/.tgmux/work-calendar.json`（路徑可用設定 `workCalendar` 更改）；變更不用重啟就會生效。沒有這個檔案時，`default` 日曆就是週一到週五；如果檔案壞了、指定名稱的日曆不存在，或日期超出 `coverage`，任務不會執行，並記為失敗。`tgmux schedule calendars` 會印出目前的日曆和格式：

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
  | `version` | 固定為 `1` |
  | `calendars` | 日曆名稱 → 定義；名稱是 1–64 個英數字元、`_` 或 `-` |
  | `timeZone` | 選填；用來判斷「今天是哪一天」的時區；預設是定時任務的時區 |
  | `workWeek` | 選填；每週固定的工作日，`0` 是週日；預設是 `[1,2,3,4,5]` |
  | `restDates` | 額外的休息日（國定假日、公司假日），`YYYY-MM-DD` |
  | `workDates` | 額外的工作日（週末的補班日） |
  | `coverage` | 選填；資料已驗證過的日期範圍；超出範圍任務不會執行，並提醒你更新資料 |

  以上所有日期都只是範例，不代表任何地區實際的假日。

- **Bash 前置條件**（`--if '<command>'`）：每次執行前，用 `bash -c` 在主機上執行該指令；只有結束碼為 0 才會把提示詞送給 agent，其他結束碼都記為「略過」。逾時（`--if-timeout`，預設 30 秒，最多 10 分鐘）或無法執行則記為失敗。該指令在目標會話的工作目錄中，以 daemon 自己的系統帳號執行（不會切換到其他使用者，也不經過 sudo）；`TGMUX_*` 環境變數會被移除（bot token 和會話 secret 都看不到），逾時時會殺掉整個行程群組。手動執行也會檢查前置條件。**風險**：這等於讓建立任務的人可以在主機上執行任意指令，且不受 agent 沙箱限制。因此 agent 跑在沙箱（`"sandbox": true`）裡的會話和聊天室不能設定 `--if`；只能從主機終端機或管理後台設定。輸出的前 300 個字會存進執行紀錄，所以不要印出敏感資料。
- **每次執行開新話題**（`--new-topic`，或 `/schedule … 新話題 …`）：每次執行都用 `createForumTopic` 開一個新話題（以任務名稱或提示詞開頭加上日期時間命名），並在該話題的新會話中執行。如果聊天室不是 Forum 群組，或 bot 沒有「管理話題」權限，這次執行會退回任務原本的位置，並在執行紀錄中註明。
- **指定 agent／模型**（`--agent <id>`、`--model <name>`）：只影響這個任務自己開的新會話（使用 `--new-topic` 時每次執行都是新會話，所以一定生效）。如果目標位置已經有會話，會保留它現有的 agent 和模型，並在執行紀錄中註明。Claude 系列 agent 使用 `--model` 參數；其他 CLI 使用 agent 的 `options.model`。
- **連續失敗通知**（`--notify-failures N`，預設 3）：連續失敗 N 次後會通知建立者一次（用私訊；如果他從沒私訊過 bot，就改在任務的聊天室 @ 他）；成功一次後重新計數。失敗包括：送達失敗、回合以錯誤結束、前置條件逾時、日曆檔損壞。
- **執行身分**：任務以「認領者 → `--run-as <user id>` → 建立者」之中第一個有效的人的身分執行。這個人是那些回合的發起者（`tgmux send --dm caller` 會私訊他，用量也算在他身上）。如果那個人被從 `allowedUsers` 移除，任務仍會執行但沒有身分，並且每天在任務的聊天室貼一次附有「🙋 認領」按鈕的提醒；有人按下它（或使用 `/schedule claim <id>` 或 `tgmux schedule claim <id>`）時，就成為新的執行身分。`--run-as` 只能從主機終端機或管理後台設定。
- **權限層級**（設定 `schedule.permissions`）：`create`（`allowed`｜`admins`，誰可以建立）、`manage`（`allowed`｜`creator`｜`admins`，誰可以修改、暫停和刪除；預設 `creator`：建立者、認領者和管理者）、`claim`（`allowed`｜`admins`，誰可以認領失去身分的任務；身分仍有效時，認領需要有管理權限）。`admins` 是空的時候，所有 `allowedUsers` 都算管理者。會話裡的 `tgmux schedule` 使用目前回合發起者的身分；沒有發起者的回合（例如任務自己的回合）只能對 `self` 做 pause / remove / done。
  ```json
  "schedule": { "permissions": { "create": "allowed", "manage": "creator", "claim": "allowed" } }
  ```
- **專屬任務話題**（`--task-topic`，或 `/schedule … 專屬話題 …`）：第一次執行時開一個話題（以任務名稱命名），之後每次執行都在同一個話題、同一個會話裡進行；話題被刪除時會自動重開，並在執行紀錄中註明。這個和 `--new-topic`（每次執行開新話題）二選一，不能同時用。
- **私訊送達**（`--dm`，或 `/schedule … 私訊 …`）：每次執行都送到執行身分的私聊（他必須先私訊過 bot）。沒有執行身分時不能設定。
- **綁定多個聊天室**（`--chats '-100123,-100456/7,42'`，從主機終端機或管理後台設定）：每次執行時，同一個任務也會送到這些聊天室（`chatId[/話題 id]`，最多再加 4 個；私聊目標必須在 `allowedUsers` 裡），每個位置各在自己的會話中執行。部分失敗時，執行紀錄會說明哪些失敗；只有全部都失敗才算失敗。`--no-chats` 移除綁定。不能和 `--dm` 或 `--task-topic` 合用。
- **前置條件的額外資訊（FD 3）**：`--if` 指令寫到檔案描述符 3 的內容（最多 8000 字）會附加到提示詞，標示為「前置條件補充資訊（FD 3）」，例如 `--if 'df -h / >&3; test -f ready'`。stdout / stderr 仍然只進執行紀錄。**注意**：FD 3 的內容會直接送給模型，所以不要寫入敏感資料。
- **推理強度**（`--reasoning-effort low|medium|high|xhigh|max|minimal`，用 `--no-reasoning-effort` 移除）：和 `--agent` / `--model` 一樣，只影響任務新開的會話。Claude 用 `--effort`（不支援 `minimal`）；Codex 用 app-server 的 `model_reasoning_effort` 設定（不支援 `xhigh` 和 `max`）；其他 CLI 不支援，指定這類 agent 時會被拒絕。
- **執行紀錄**：每個任務保留最近 50 次執行（`~/.tgmux/schedule-runs.json`，權限 600）：開始時間、觸發類型（排程、補跑、手動、訊息觸發）、狀態（完成、失敗、略過、中斷）、耗時（直到 CLI 回合結束；30 分鐘內沒結束的執行記為已送出）、位置、備註，以及開始通知訊息的連結（只有超級群組才有 t.me 連結）。可用 `tgmux schedule runs <id>`、`/schedule runs <id>` 和管理後台的「執行紀錄」頁查看。

## 訊息觸發

```bash
tgmux schedule add --on-message '部署失敗|deploy failed' "調查失敗原因並整理給大家" [--from-bot ci] [--max-per-hour 6] [--debounce 30s]
tgmux schedule add "0 9 * * *" "每日巡檢" --on-message '巡檢一下'     # 排程和訊息觸發可以合用
tgmux schedule add --on-message '.' "依要求取資料" --trigger-include '取數,撈資料' --trigger-exclude '測試' --max-per-day 20
tgmux schedule update <id> --no-on-message
```

```text
/schedule --on-message '部署失敗' 調查失敗原因
```

- 在任務所屬的聊天室（如果任務綁定了話題，就只看該話題）裡，任何符合正規表示式（不分大小寫）的訊息，都會讓任務的提示詞執行一次。觸發的那則訊息會以 JSON 附加在提示詞後面，標示為「不受信任的資料」；該做什麼由任務內容決定。
- 只算任務自己的 bot 讀得到的訊息；其他 bot 在別處收到或發出的不算。會被比對的訊息：`allowedUsers` 中的人發的訊息、同一個 daemon 其他 bot 在這個 bot 所在群組發的訊息（包括它們的回覆，串流結束後才比對），以及這個 bot 的 `allowedBots`。群組裡其他陌生人的訊息一律不會觸發。`--from-bot <name|@username|id>` 只監看某一個 bot。
- 它不會觸發自己：任務自己的 bot 送出的訊息一律忽略。
- 需要有建立者：在 Telegram 建立的任務，會記錄傳訊息的人；在會話裡用 `tgmux schedule` 建立的任務，會記錄目前回合的發話者；從主機終端機或管理後台建立時，要加 `--creator <Telegram user id>`（必須在這個 bot 的 `allowedUsers` 裡）。如果建立者之後被從 `allowedUsers` 移除，就不再觸發。
- 洪水防護：`--debounce`（預設 30 秒）內的多則符合訊息會合併成一次執行（最多附 5 則）；每個任務每小時最多執行 `--max-per-hour` 次（預設 6，最大 60），同一個聊天室／話題裡的所有任務合計每小時最多執行 20 次，超過時會在聊天室貼一次通知；任務還在執行時，新的觸發要等它結束才執行（最多等 10 分鐘）。這些限制也能擋住兩個 bot 互相觸發的無限迴圈。
- **關鍵字過濾**：`--trigger-include '取數,報表'` 要求訊息還要包含其中至少一個關鍵字，`--trigger-exclude '測試'` 則在包含其中任何一個時抑制觸發（不分大小寫，以逗號分隔，各最多 20 個）；它們在正規表示式之後才判斷。
- **每日上限**：`--max-per-day N`（最大 500）：任務在 24 小時內最多觸發 N 次；計數存在任務裡，重啟不會歸零。
- **被引用的附件**：觸發的訊息是在回覆（引用）另一則訊息時，資料區段會包含被引用訊息的 id、作者和內容；如果被引用的訊息有檔案，會在執行時下載，路徑也一併附上（下載失敗時會註明原因）。
- 只有 `--on-message`、沒有時間時，任務只由訊息觸發；暫停之後，訊息不再觸發它。單次任務和 `--until-done` 任務不能有訊息觸發。
- Telegram 的限制：群組裡的 bot 預設開著隱私模式，只會收到指令、@ 提及和對它的回覆；其他人的一般訊息收不到，因此也無法觸發。要比對所有訊息，請在 @BotFather 關閉隱私模式，或讓 bot 當群組管理員（見[群組 → 群上下文共享](groups.md#群上下文共享)）。同一個 daemon 裡 bot 的訊息不受影響，因為它們是在 daemon 內部直接比對的。
