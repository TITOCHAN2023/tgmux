# 多 bot 協作

[← README](../../../README.zh-TW.md)

一個 daemon 可以同時跑多個 Telegram bot，各自綁定不同的預設 agent。把它們放在同一個群組裡，一個寫程式時，另一個可以審查。

```json
"bots": [
  { "name": "main", "defaultAgent": "claude" },
  { "name": "codex", "defaultAgent": "codex", "defaultCwd": "~/projects/app" }
]
```

- 每個 bot 的 token 都存成加密的機敏資料：第一個 bot 繼續用 `bot-token`，其他的用 `bot-token-<name>`（可用 `tokenSecret` 改名）；用 `tgmux secret set bot-token-codex` 寫入，或設定環境變數 `TGMUX_BOT_TOKEN_CODEX`。
- 每個 bot 可以有自己的 `allowedUsers` 和 `admins`（bot 自己的清單沒設或是空的時就用全域的，和 botmux 一樣；所以跟任一個這樣的 bot 配對，就能使用所有這類 bot；見[指令 → 管理者指令](commands.md#管理者指令admin)）。
- 會話、偏好設定（`/cd`、`/agent`）和訊息紀錄都依 bot 分開：在同一個話題裡，兩個 bot 各有自己的會話。會話鍵是 `<bot>/<chatId>:<threadId>`；舊的單 bot 版本留下的狀態會在啟動時自動歸給第一個 bot。沒有設定 `bots` 時，bot 的名稱是 `main`，所以從單 bot 改成多 bot 時，請把第一個 bot 命名為 `main`，既有的會話才接得上。
- `/sessions`、`/resume` 和 `/fork` 只看得到、也只能恢復目前這個 bot 的會話；`/cot` 和 `/usage` 也是依 bot 計算。
- 沒有 `bots` 欄位時，行為和以前一樣。
- 每個 bot 的欄位：`name`、`tokenSecret`、`defaultAgent`、`defaultCwd`、`allowedUsers`、`admins`、`allowedBots`、`locale`、`capabilities`、`description`、`groupCreation`（[群組](groups.md)），加上任何[聊天選項](configuration.md#聊天選項)。
- 新增 bot 最簡單的方式：`tgmux setup --add-bot`（互動式），或 `tgmux setup -y --add-bot codex --token-stdin --agent codex < token.txt`。它會驗證 token，存成 `bot-token-<name>`，把 bot 加進 `bots`（之前沒有 `bots` 時，既有的 bot 會記為 `main`），並提醒你隱私模式的事。執行中的 daemon 會直接連上新 bot，其他 bot 和會話不中斷。如果失敗，會顯示原因，再用 `tgmux restart` 讓它上線；刪除 bot、更換 token、手動編輯 `bots`，或使用 `hub.primary` 時，也仍要重啟。`tgmux setup` 結尾也會問你要不要再加一個 bot。

## 交接

在會話裡：

```bash
tgmux bots                              # 這個 daemon 有哪些 bot，以及它們在不在這個聊天室
tgmux handoff codex <<'MSG'
交接：
- 目前結論：支付回呼逾時集中在 09:00–09:10
- 上下文：服務 pay-gateway，最近一次變更是 PR #1234
- 預期下一步：決定要不要回滾 #1234
- 完成條件：給出根因和回滾決定
MSG
```

`tgmux handoff` 讓目前的 bot 在同一個聊天室／話題裡貼出一則看得到的交接訊息（@ 另一個 bot），同時在 daemon 內部把內容直接送到另一個 bot 在這個話題的會話；另一個 bot 的回覆照常串流回來。如果另一個 bot 不在這個聊天室，就會被拒絕。在同一個話題裡，10 分鐘內最多允許 12 次交接，避免兩個 bot 無止境地把工作丟來丟去。交接主要用在群組：私聊話題各自屬於各自的 bot，不會跨 bot。

## 會話互相提問、派工作

handoff 是在同一個聊天室裡換一個 bot 接手。如果要找的是你在**別的群組或話題**裡的會話，直接對 agent 說「去問一下 fleet，128 機器現在什麼狀況」就好，它會用這些指令：

```bash
tgmux peers                      # 可以找的會話：名稱 [編號]、agent、狀態、目錄
tgmux peers read fleet           # 看那個聊天室最近的訊息；不喚醒對方，不花 token
tgmux ask fleet '磁碟還剩多少？'   # 請它回答
tgmux ask --wait <提問編號>       # 繼續等
tgmux assign fleet '清掉 30 天前的暫存檔，回報清了多少'   # 派工作
```

- **名稱就是地址**：會話名稱預設是群名，可以用 `/rename` 改；重名時改用方括號裡的編號。不同 agent（Claude、Codex、Antigravity……）之間都可以。
- **兩邊都看得到**：提問的聊天室和被問的聊天室各有一則通知，對方的答案也會照常出現在它自己的聊天室。
- **不打斷對方**：對方正在忙就排隊；已停止的會話會先被喚醒（很長的舊會話會重新讀整段上下文，比較花 token）。
- **答案怎麼回來**：90 秒內答完，提問的 agent 當場拿到；超過就在答案到了之後自動開始新的一輪。提問最多等 30 分鐘，派出去的工作最多 6 小時；失敗、被停止或逾時都會通知。daemon 重新啟動後，提問會繼續；做到一半的工作不會重做，會回報中斷。
- **誰能找誰**：看這一輪是誰發起的。這個人必須是對方 bot 的管理員，或是那個會話的擁有者；群組裡的訪客不能借 agent 去看你其他聊天室的內容。沙箱裡的會話只能找同樣在沙箱裡的會話。答案會出現在提問的聊天室，那裡的成員都看得到。
- **關閉**：在聊天室傳 `/peers off`，其他會話就看不到也問不到這裡；`/peers` 會列出最近的往來。
- **防護**：對方會知道這不是使用者本人傳的，提問只回答、不改檔案；`assign` 只能在使用者發起的回合使用，對方仍照自己的權限設定做事，需要確認的操作照樣在它的聊天室問你。正在回答的會話不能反問提問方，轉問最多一次；每個會話 10 分鐘最多 12 次，沒有人傳訊息時一天最多 30 次。

目前只限同一個 daemon 的會話。

## 其他機器上的 bot 與 hub 名冊

設定了 `hub` 的 daemon，會在啟動後以及每 10 分鐘，把它的 bot（名稱、username、預設 agent、`capabilities`、`description`）登記到 hub；`tgmux bots` 和 `/bots` 就會多列一個「其他機器」區段，30 分鐘沒更新的項目會標為「離線」。你只看得到 hub token 範圍（`--bot`）內的 bot；名冊是各個 daemon 自己回報的，只是讓人和 agent 知道可以叫誰，不能當作授權依據。`tgmux bots --local` 只列本機。

```jsonc
"bots": [{ "name": "main", "capabilities": ["review", "ops"], "description": "審查 PR、看監控" }],
"hub": { "url": "https://hub.example.com", "machineName": "build-box", "roster": true }
```

## 跨 daemon 的 bot

預設情況下，Telegram bot 看不到其他 bot 的訊息。從 Bot API 10.0（2026 年 5 月）起，你可以在 @BotFather 為 bot 開啟 bot 之間的通訊（雙方都要開啟）。開啟後，把對方 bot 的 user id 加進這個 bot 的 `allowedBots`，當對方 bot @ 你的 bot 或回覆它的訊息時，就會當作一般請求處理。同一個 daemon 裡的 bot 不需要這個設定：它們的交接走內部傳遞，而且它們透過 Telegram 收到彼此的訊息時一律忽略，以免重複處理。
