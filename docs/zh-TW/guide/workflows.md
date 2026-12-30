# Workflow

[← README](../../../README.zh-TW.md)

把多步驟的工作寫成流程圖（DAG）：沒有依賴的節點平行執行，節點可以有條件分支、迴圈和人工核准，上游節點的輸出會自動傳給下游節點。模型和 botmux 的 v3 workflow 相同，落地在 Telegram 上。定義放在 `~/.tgmux/workflows/<name>.json`（workflow 庫；可用 `workflows.dir` 設定），也可以用 `/workflow new <goal>` 讓 agent 當場起草一個。

## 範例

```json
{
  "description": "調查 → 審查 → 修到測試通過 → 核准後公告",
  "params": { "repo": { "default": "." } },
  "nodeTarget": "here",
  "concurrency": 3,
  "nodes": [
    { "id": "research", "title": "調查", "prompt": "調查 {{params.repo}} 的現況", "target": "topic" },
    { "id": "spec", "title": "規格", "bot": "writer", "prompt": "寫規格", "target": "topic" },
    { "id": "review", "depends": ["research", "spec"], "prompt": "審查", "result": { "verdict": { "enum": ["ok", "fix"] } } },
    { "id": "fix", "depends": [{ "from": "review", "when": { "field": "verdict", "equals": "fix" } }],
      "type": "loop", "maxIterations": 3, "until": { "node": "test", "field": "pass", "equals": true }, "output": "code",
      "body": [
        { "id": "code", "agent": "codex", "effort": "high", "cwd": "~/src/app", "prompt": "依審查意見修正（第 {{loop.iteration}} 輪）\n{{loop.feedback}}" },
        { "id": "test", "depends": ["code"], "prompt": "執行測試", "result": { "pass": { "type": "boolean" } } }
      ] },
    { "id": "announce", "depends": ["review", "fix"], "trigger": "any", "send": "完成：{{nodes.fix.output}}", "gate": true }
  ]
}
```

## 指令

在聊天室裡：

```text
/workflow list                         /workflow show <name>
/workflow run <name> repo=api extra notes    /workflow status [runId]   /workflow runs   /workflow cancel <runId>
/workflow new 調查三個競品的定價並整理成比較表    （/workflow <goal> 也可以）
/workflow save <runId|last|draftID> <name>   /workflow clone <name> <new name>   /workflow delete <name>
/workflow approve|reject <runId> <node>     /workflow edit <runId> <node> <content>
/workflow retry <runId> [node]   /workflow skip <runId> <node>   /workflow grant <runId> [node]
```

從會話或主機：

```bash
tgmux workflow validate my.json                     # 不需要 daemon；印出流程圖摘要
tgmux workflow run review-fix --param repo=api --input "看一下 #123"   # 在會話裡：目前的聊天室／話題
tgmux workflow run review-fix --chat -100123 --thread 7            # 從主機終端機必須指定位置
tgmux workflow draft <draftID> --file spec.json      # agent 提交草稿（也可以用 --stdin）
tgmux workflow status|runs|cancel|approve|reject|edit|retry|skip|grant|save|clone|delete …   # tgmux workflow --help
```

## 參考

- **節點**：`prompt`（agent 節點：送進會話，等回合結束；輸出是該回合的最終回覆，在 send 模式下是最後一則 `tgmux send --response-kind final` 訊息）、`send`（貼一則訊息）、`type: "gate"`（只有人工決定；按鈕選項就是輸出）、`type: "loop"`。每個 agent 節點可以指定 `bot`、`agent`、`model`、`effort`、`cwd`（後四個只對新啟動的會話生效）、`timeout`（預設 30 分鐘）和 `retries`（0–3 次自動重試）。
- **位置**：`target: "here"`（預設；執行 workflow 的聊天室／話題）或 `"topic"`：在 forum 群組為該節點開一個新話題，裡面有節點卡（狀態原地更新）和全新的會話。`nodeTarget` 設定整個 workflow 的預設值；`topic: "new"` 會把進度板本身開在新話題裡。同一個 bot 在每個聊天室／話題只有一個會話，所以落在同一處的節點會輪流執行；要真正平行，請用不同的 bot 或 `"topic"`。如果目前有人正在跟那個會話對話，節點會等到它閒置。
- **依賴與分支**：`depends` 是節點 id 或 `{ "from": id, "when": 條件 }`（條件為假時，那條邊不算數）。`trigger`：`all`（預設，全部完成）、`any`、`{"quorum": N}`、`done`（不論成敗，等它們都結束）。不滿足時，節點會被跳過，不花任何成本。條件語法：`{ "node": id, "contains"|"matches"|"equals"|"notEquals"|"gt"|"gte"|"lt"|"lte"|"status": … }`；`field` 測試結構化結果的欄位，`param` 測試參數，`"not": true` 會反轉。節點層級的 `when` 為假時會跳過該節點，`abortIf` 為真時會中止整個 workflow。
- **結構化結果**：`result: { "field": { "type": "string|number|boolean", "enum": [...] } }` 要求 agent 在回覆結尾附上一個 ```json 區塊；欄位缺少或型別錯誤時，節點會被阻擋。在範本裡使用 `{{nodes.ID.result.field}}`。
- **輸出傳遞**：`{{nodes.ID.output}}`、`{{nodes.ID.choice}}`、`{{nodes.ID.status}}`、`{{prev.output}}`（第一個依賴）、`{{inputs}}`、`{{input}}`、`{{params.X}}`、`{{loop.iteration}}`、`{{loop.feedback}}`、`{{loop.prev.ID.output}}`、`{{run.id}}`。提示詞沒有引用上游節點時，直接依賴的輸出會自動附加（`inputs: false` 可關閉，或列出你要的那幾個）。只能引用依賴鏈上的節點，`validate` 會檢查；超過 8000 字的輸出會被截斷。
- **迴圈**：`body` 是一個小流程圖；每一輪之後檢查 `until`（它測試 body 內的某個節點）。成立時迴圈結束，輸出是 `output` 指定的節點（預設：`until` 節點）；不成立時，結果會以 `{{loop.feedback}}` 回饋，再跑一輪。達到 `maxIterations`（最多 20）時節點會被阻擋，卡片提供「➕ 再加 1 輪」、「✅ 使用最後的結果」和「⏭ 略過」。body 裡不能有人工閘門或巢狀迴圈。
- **人工閘門**：`gate: true` 或 `{ "prompt": "…", "options": ["A", "B"], "approvers": [userID], "edit": true }`。節點開始前，會在進度板所在的地方貼一張核准卡：「✅ 核准」（或各個選項）、「❌ 拒絕」、「✏️ 編輯」（回覆那則訊息來編輯：對 send 節點是取代訊息，對 agent 節點是附加編輯指示，然後再核准一次）。拒絕時，節點記為「已拒絕」，依賴它的節點會被跳過。設了 `approvers` 時，要跳過也得是名單上的人；會話裡的 agent 不能決定關卡或卡住的節點。
- **阻擋與回退**：節點失敗時套用 `onError`：`block`（預設；貼出阻擋卡：🔄 重試／⏭ 略過／⏹ 取消）、`fail`（整個 workflow 失敗）、`continue`（記錄失敗並繼續）。`revisitTo: ["upstream id"]` 讓節點在它的 JSON 結果裡放 `"revisit": "<id>", "reason": "…"`，把某個上游節點連同它的下游送回去重做；理由會附加到該上游節點的下一次提示詞。次數上限由 `revisitBudget` 控制（預設每一對 1 次、每個 workflow 8 次）；用完時，阻擋卡會提供「➕ 允許再退回一次」或「➡️ 不退回，繼續」。失敗、取消或被中斷的 workflow，可以用 `/workflow retry` 從失敗的地方重新開始。
- **進度板**：開始時貼出一則訊息，之後原地編輯（節點狀態、輪數、選擇、話題連結、經過時間）；執行以失敗收場時，會另外貼一則結果訊息。核准卡和阻擋卡上的按鈕在 daemon 重啟後仍然有效。
- **接續執行**：每次執行都存成 `~/.tgmux/workflow-runs/<runId>.json`（權限 600，保留最近 200 筆）。daemon 重啟後會自動接續：執行中的節點會以新的嘗試重跑，等待核准或被阻擋的則維持原狀。舊的 `workflow-runs.json` 會在第一次啟動時匯入。
- **臨時 workflow（`/workflow new`）**：目標會交給這個聊天室的 agent，它先一次一個問題地釐清需求（附建議答案），再把 workflow 寫成 JSON，用 `tgmux workflow draft <ID> --file …` 提交；格式錯誤會直接退給它去修。聊天室裡會出現確認卡（流程圖摘要加上「▶️ 開始」、「✏️ 編輯」、「💾 存入流程庫」、「✖️ 取消」），在你按下開始之前什麼都不會執行。與 botmux 不同的是，需求釐清和編排發生在同一段 agent 對話裡，只有一道確認關卡。
- **Workflow 庫**：`/workflow save` 把某次執行（或草稿）實際使用的定義存成檔案，`clone` 和 `delete` 用來管理。在 Telegram 上，只有全域管理者（沒設 `admins` 時是所有白名單使用者）能修改流程庫；會話裡的 agent 不行，只能提交草稿。
- **管理後台**：Workflow 分頁有流程庫（檢視、JSON 編輯與檢查、執行、複製、刪除）、草稿和執行歷史；打開一次執行會看到流程圖（SVG）、時間軸和每個節點的每一次嘗試（提示詞、輸出、錯誤），並可直接核准／拒絕／重試／略過／加輪數。唯讀登入看不到提示詞、輸出或參數。API 見 [docs/dashboard-api.md](../../dashboard-api.md)。
- **格式相容性**：v1 的 `steps` 格式仍然可用；載入時會自動升級成依序相依的節點（`trigger: "done"`，`onError` 預設為 `fail`，行為與以前相同）。
- **限制**：最多同時執行 `workflows.maxConcurrent`（預設 5）個 workflow，每個 workflow 最多同時執行 `concurrency`（1–8，預設 3）個節點。最多 50 個節點。`/workflow run` 的發起者就是每個節點回合的發起者。與 botmux 相比不支援：workflow 執行中修改它（版本）、在對外動作節點裡建立定時任務、把節點交給群組中其他 bot 的 report 指令（`botmux report`），以及側邊欄 H5 檢視。
