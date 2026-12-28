# 訊息紀錄與中心化 hub

[← README](../../../README.zh-TW.md)

## 訊息紀錄

Telegram Bot API 讀不到聊天紀錄，所以 tgmux 自己存一份：收到的使用者訊息、bot 送出的訊息（串流回覆在定稿後記錄最終文字）和檔案路徑，依聊天室和話題存放在 `~/.tgmux/history/`（JSONL，權限 600）。群組裡沒有 @ bot 的訊息也會存成上下文（必須關閉隱私模式才收得到）；未授權使用者的私訊不會儲存。

在會話裡，CLI 可以這樣查詢：

```bash
tgmux history                          # 目前話題最近的 50 則訊息
tgmux history --scope session          # 只看這個會話期間的訊息
tgmux history --scope chat --since 2h  # 整個聊天室，最近兩小時
tgmux history --query deploy --limit 20 --json
tgmux history --scope chat --query '"build failed" prod'   # 所有詞都要出現；引號內是整個片語
tgmux history --scope chat --reply-to 1234                  # 回覆（引用）訊息 1234 的訊息
```

- **全文搜尋**：`--query` 依空白切成多個詞，所有詞都必須出現（不分大小寫、順序不拘），`"…"` 是整個片語；比對範圍是文字、發送者、附件名稱和被引用訊息的內容。每個聊天室旁邊有一個索引檔 `<chat>.fts`（字元二元組的倒排索引，所以兩個字的中文詞也找得到），會增量更新，損毀或被刪除時自動重建；它只是快取，候選結果最後還會再對原始紀錄比對一次。
- **引用**：每筆紀錄會註明它回覆（引用）了哪則訊息（編號、作者、內容片段、附件），`tgmux history` 顯示為「↪ reply to msg N」。bot 自己的回覆也會記錄它回覆了哪則訊息。
- **編輯**：使用者編輯訊息時，紀錄會改成編輯後的內容（同一個鍵，較新的版本）。Telegram 不會通知訊息被刪除，所以被刪除的訊息仍留在紀錄裡。
- **為什麼不用 SQLite**：Node 20 沒有內建 SQLite，用它就得在每次寫入時啟動外部的 `sqlite3` / `python3` 行程，而紀錄是在接收訊息的同步路徑上寫入的；FTS5 有沒有編進去也因系統而異，trigram 分詞器又找不到兩個字的中文詞。所以保留 JSONL（可以直接 `grep`，一行壞掉不影響其他行），再加一個可丟棄的索引檔。儲存介面 `HistoryBackend` 仍是抽象的，等 Node 22 的 `node:sqlite` 普及後可以再加 SQLite 後端。

`--since` / `--until` 接受 ISO 時間或 `30m`、`2h`、`7d` 這類相對時間。保留期限可在 config.json 設定：

```json
"history": { "enabled": true, "retentionDays": 180, "maxPerChat": 50000 }
```

## 中心化 hub

一台機器跑 hub，其他機器上的 tgmux daemon 把訊息推送給它，也從它讀取：

```bash
# hub 機器
tgmux hub serve --port 8787                       # 預設只綁定 127.0.0.1
tgmux hub serve --host 0.0.0.0 --tls-cert cert.pem --tls-key key.pem --rate 300
tgmux hub token create --name laptop              # token 只顯示一次
tgmux hub token create --name ci --bot 123456 --chat -100123 --read-only
tgmux hub token list
tgmux hub token revoke <id>
```

```jsonc
// daemon 機器上的 config.json
"hub": { "url": "https://hub.example.com", "tokenFile": "~/.tgmux/hub.token" }
// 也可以不用 tokenFile：tgmux secret set hub-token，或環境變數 TGMUX_HUB_TOKEN
```

- daemon 一律保留本機紀錄；推送前先寫進本機暫存佇列，hub 連不上時以退避方式重試，重啟後繼續推送，所以不會遺失資料。hub 確定不收的事件（超出 token 範圍、格式錯誤）會移到 `<spool>.rejected` 並記一筆警告，不會擋住其他事件。讀不到 hub 時，改讀本機；還有事件沒推送完時，查詢結果會補上本機的紀錄。
- Telegram 回報同一個 bot 有其他程式在輪詢（409）時，daemon 會記錄並重試（先等 3 秒，之後最多每 30 秒一次），不會從此沒有反應。bot token 被拒（401）則不重試。
- API：`POST /v1/events`（批次，依訊息鍵具冪等性）、`GET /v1/history`、`GET /v1/search`、`GET /healthz`。驗證用 `Authorization: Bearer <token>`，hub 只儲存 token 的 SHA-256。每個 token 可以依 bot、聊天室和讀／寫權限加以限制。
- API 也有 `GET /v1/search?q=…`（全文搜尋，規則同上）或 `?reply_to=<訊息編號>`，`GET /v1/history` 也接受 `reply_to`；紀錄裡的 `replyTo` 欄位原樣儲存。`GET|POST /v1/bots` 是跨機器的 bot 名冊（見[多 bot](multi-bot.md#其他機器上的-bot-與-hub-名冊)）。
- **TLS**：`tgmux hub serve --tls-cert cert.pem --tls-key key.pem` 直接提供 HTTPS（PEM 檔變更時會重新讀取，所以換憑證不需要重啟）。你也仍然可以在前面放 TLS 反向代理（Caddy、nginx），或走 SSH 通道／WireGuard；不要把明文連接埠直接暴露到網路上。
- **速率限制**：每個 token 每分鐘最多 `--rate` 個請求（預設 600，`0` 表示關閉；`--rate-burst` 是可連續發出的數量），一次搜尋算 5 個；驗證失敗的來源 IP 每分鐘最多 30 次嘗試。超過時回傳 `429` 並帶 `Retry-After` 標頭，daemon 推送時會照著等待，事件也會記錄在 hub 的稽核日誌（`hub.rate_limited`）。
- **多個 hub 行程**：預設情況下，速率限制的桶、節點最後上線時間、主備租約和 bot 名冊放在資料目錄下有鎖的小檔案裡（`state/`、`bots.json`），所以同一個 `--data` 上的多個 `tgmux hub serve` 行程（例如放在同一個負載平衡器後面）共用每個 token 的額度。跨機器時，這需要支援原子性 `O_EXCL` 建立和 rename 的共用檔案系統（NFSv3+）；否則請只跑一個 hub。`--memory-state` 讓這些狀態各行程獨立保存。

### 憑證熱更新

執行中的 hub 會在 `tokens.json`、憑證檔和撤銷清單變更後 2 秒內重新讀取，`kill -HUP <hub pid>` 可以強制重讀。所以 `tgmux hub token revoke` 和 `tgmux hub cert revoke` 會立即生效。daemon 端的 `hub.tokenFile` 內的 token 和 `hub.tls` 的用戶端憑證，變更時也會重新讀取，所以輪換節點憑證的做法是：建立新的、替換節點上的檔案、撤銷舊的。完全不用重啟。

### 雙向 TLS（選用）

```bash
# hub 機器（需要 openssl）
tgmux hub cert init --san hub.example.com --san 10.0.0.5   # 私有 CA + hub 伺服器憑證，放在 <data>/pki
tgmux hub serve --mtls --host 0.0.0.0                      # HTTPS；用戶端必須出示該 CA 簽發的憑證
tgmux hub cert issue laptop --out ./laptop-cert            # 該節點的 laptop.key、laptop.crt、ca.crt
tgmux hub cert list
tgmux hub cert revoke laptop                               # 或用序號
tgmux hub cert renew-server --san hub.example.com          # 新的伺服器憑證，即時生效
```

```jsonc
// 節點上的 config.json
"hub": { "url": "https://hub.example.com:8787", "tokenFile": "~/.tgmux/hub.token",
         "tls": { "ca": "~/.tgmux/hub/ca.crt", "cert": "~/.tgmux/hub/laptop.crt", "key": "~/.tgmux/hub/laptop.key" } }
```

仍然需要 bearer token：憑證證明是哪台機器，token 決定它能讀寫什麼。CA 私鑰留在 `<data>/pki`（權限 600）；用戶端私鑰只會寫到 `--out`。撤銷是 `<data>/pki/index.json` 裡的序號清單，hub 每個請求都會檢查（不需要散發 CRL：hub 是唯一檢查這些憑證的一方）。只設 `hub.tls.ca`（沒有 `cert`/`key`）也有用：就是用私有 CA 的一般 TLS。

沒有 openssl 時，請手動產生檔案，並用 `--tls-cert server.crt --tls-key server.key --tls-ca ca.crt` 啟動：

```bash
openssl req -x509 -new -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -keyout ca.key -out ca.crt -days 3650 -subj "/CN=tgmux hub CA"
openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -keyout server.key -out server.csr -subj "/CN=hub"
printf "subjectAltName=DNS:hub.example.com\nextendedKeyUsage=serverAuth\n" > server.ext
openssl x509 -req -in server.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 825 -extfile server.ext -out server.crt
openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -keyout laptop.key -out laptop.csr -subj "/CN=laptop"
printf "extendedKeyUsage=clientAuth\n" > client.ext
openssl x509 -req -in laptop.csr -CA ca.crt -CAkey ca.key -CAcreateserial -days 365 -extfile client.ext -out laptop.crt
```

任何其他能用這些金鑰用途建立 CA 和憑證的工具也行（例如 step-ca 或 cfssl）。要撤銷手動產生的憑證，把 `{ "serial": "<hex>", "name": "laptop", "kind": "client", "notAfter": "…", "issuedAt": "…", "revokedAt": "<now>" }` 加進 `<data>/pki/index.json` 的 `certs`（或傳 `--tls-ca`，自己在那裡維護清單）。

### 主／備 daemon

在兩台機器上跑同樣的 bot；只有持有 hub 租約的那一台會輪詢 Telegram：

```jsonc
"hub": { "url": "…", "primary": { "enabled": true, "ttlSeconds": 30 } }
```

- 啟動時，daemon 為每個 bot 各向 hub 要一份租約（`POST /v1/lease`）。拿到：正常啟動，並每 `ttlSeconds / 3` 續約一次。被占用：記錄 `telegram: standby`，並以同樣的間隔再檢查，租約過期後接手。主機和備機應該跑同樣的 bot。
- 續約時若租約已被別人拿走，主機會停止並以代碼 75 結束；服務管理員會重啟它，它回來時就是備機。正常停止會釋放租約，所以備機會立刻接手。
- 連不上 hub 時，主機會繼續服務，因為備機也要透過 hub 才能接手。如果只有主機斷線、備機已經接手，Telegram 會回報有第二個輪詢者，主機就會讓出。想在大半個租期連不上時就停止，請設 `"stopWithoutHub": true`。
- 租約持有者是 `hub.primary.holder`；沒設定時，用 `hub.machineName` 或主機名稱，加上存在 `$TGMUX_HOME/hub-holder` 的識別碼。所以快速重啟能保住租約，同名的兩台機器也不會混淆。
- hub token 需要對該 bot 有寫入範圍。
- 不會搬移的東西：會話、tmux 窗格和 `state.json` 留在各自的機器上，所以接手的備機一開始沒有執行中的會話（紀錄在 hub 上）。這是 botmux 的 `BOTMUX_COORDINATION_MODE=primary` 中適用於 Telegram 的部分：botmux 還會透過外部協調儲存在副本之間搬移會話、排程和管理後台登入，tgmux 沒有這部分。

### Hub 狀態

`GET /v1/status` 列出節點（每個 token 一個）、最後上線時間、速率限制使用量、用戶端憑證、憑證到期日和租約；用 `tgmux hub token create --admin` 建立的 token 看得到所有節點，其他 token 只看得到自己的。`tgmux hub status` 從資料目錄印出同樣的內容，daemon 的管理後台也有「Hub」頁（`/api/hub`）。

### 同一個群組裡、不同機器上的 bot

有 hub 時，跑在不同機器上的 bot 可以在群組裡協作：

- `tgmux history`（話題和聊天室範圍）和群組摘要，會包含群組裡其他 bot 記錄的訊息，每則只出現一次。範圍是這個 daemon 的 bot，以及 hub token 有權讀取的其他機器的 bot。私訊一律只屬於各自的 bot。用 `/context-sharing off` 可以在某個聊天室關閉。
- `tgmux handoff @other_bot '訊息'` 也能交接給另一台機器的 bot。Telegram 不會把 bot 的訊息送給另一個 bot，所以內容經由 hub 傳送。接收的機器要先允許：

```jsonc
"hub": { "url": "…", "acceptHandoffs": true }
```

  預設關閉，因為開啟後，任何能寫入 hub 的人都能派工作給這台機器的 agent。只接受接收方 bot 已加入的群組，每個聊天室 10 分鐘內最多 12 次。
- 群組升級成超級群組後，升級前的紀錄仍然讀得到。
