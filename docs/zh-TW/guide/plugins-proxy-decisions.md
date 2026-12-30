# 插件、模型代理與決策看板

[← README](../../../README.zh-TW.md)

三個選用的擴充。完整參考：[docs/plugins-api.md](../../plugins-api.md)。tgmux 絕不會為它們寫入 CLI 的全域設定；每個會話只為自己加上額外的環境變數、參數和提示詞行。

## 插件

可安裝的套件，能加入斜線指令、技能、MCP server 和受監管的常駐服務。依 bot 啟用。

```bash
tgmux plugin install <dir|file.tgz|npm-spec> [--link]
tgmux plugin list [--json] | info <id>
tgmux plugin enable|disable <id> [--bot <name>]
tgmux plugin remove <id>
tgmux plugin service status|start|stop|restart|logs [<id>]
tgmux plugin skill <id>/<name>          # 在會話裡：讀取插件的技能
```

- 插件是 npm 風格的套件，關鍵字為 `tgmux-plugin`（帶 `botmux-plugin` 的 botmux 插件也能載入），`package.json` 裡有 `tgmux` 欄位。
- 它可以包含：技能（`skills/<name>/SKILL.md`）、MCP server（`mcp/index.json`）、斜線指令（`commands/index.json`，由它的常駐服務提供）和常駐服務（`service/index.json`）。
- Claude 透過 `--plugin-dir` 取得插件技能，透過 `--mcp-config` 取得 MCP server；其他 CLI 在第一則訊息裡看到技能清單。
- 常駐服務以 daemon 的子行程執行，環境變數採白名單：bot token、主金鑰和 `CLAUDE*` / `BOTMUX_*` 變數都不會傳到它們那裡。當掉後會以退避方式重啟。
- 資料放在 `~/.tgmux/plugins/`。管理後台有「插件」頁。

## 模型代理

模型 API（Anthropic 和 OpenAI 協定）前面的選用本機代理。可用於每會話各自的 token、上游自動切換、`send` 模式下的用量計算，以及預算強制執行。

```json
"modelProxy": {
  "enabled": true,
  "upstreams": {
    "anthropic": { "protocol": "anthropic", "baseUrl": "https://api.anthropic.com", "keySecret": "proxy-anthropic" },
    "backup":    { "protocol": "anthropic", "baseUrl": "https://example-gateway", "keySecret": "proxy-backup" }
  },
  "routes": [{ "match": ["claude-*"], "upstream": "anthropic", "fallback": ["backup"] }],
  "accounting": "auto",
  "enforceBudget": true
}
```

- agent 用 `agents.<id>.options.modelProxy: true` 選擇加入。之後會話會拿到指向 `127.0.0.1` 的 `ANTHROPIC_BASE_URL` 和／或 `OPENAI_BASE_URL`，路徑帶有每會話各自的 token。
- 金鑰：`tgmux model-proxy key set <upstream>`（從 stdin 讀取，加密儲存）。沒有金鑰時，用戶端自己的登入會直接穿透。
- 只轉送 CLI 需要的呼叫（`POST /v1/messages`、`/v1/messages/count_tokens`、`/v1/chat/completions`、`/v1/responses`、`/v1/responses/compact`、`GET /v1/models`）；其他的（例如 files、batches、embeddings）會得到 404。
- 遇到網路錯誤、408、429、5xx 和 529 時，切換到下一個上游。
- 用量從回應中讀取，寫進[用量帳本](usage-and-budgets.md)。啟用 `enforceBudget` 時，預算已用完的會話的呼叫會得到 `403 budget_exceeded`。
- `tgmux model-proxy status`；管理後台頁面「模型代理」。

## 決策看板

agent 可以請人做決定，同時繼續做別的事；答案會以新訊息的形式回到它的會話。

```bash
tgmux decide ask "Roll back PR #1234?" --option "A=Roll back" --option "B=Keep and patch" --recommend A --reason "errors started after the deploy"
tgmux decide list [--all] | cancel <id>
```

```json
"steward": { "enabled": true, "bot": "main", "chatId": 123456, "owners": [42], "maxPendingPerSession": 5 }
```

- 每個選項一個按鈕（外加「略過」）的卡片會送到 steward 聊天室；沒有設 `chatId` 時，送到提問的聊天室。
- 只有 owner 能回答：`steward.owners`，否則是 steward bot 的管理者，再不然是它的白名單使用者。
- 已關閉的會話會因為答案而恢復。
- `/decisions` 列出待處理的決策；`/decisions <id>` 重新貼一次卡片。在主機上：`tgmux decide answer <id> [choice] [--text …]`。管理後台頁面「決策」。
