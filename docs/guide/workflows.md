# Workflows

[← README](../../README.md)

Write multi-step work as a flowchart (DAG): nodes with no dependencies run in parallel, nodes can have conditional branches, loops, and human approval, and the output of upstream nodes is passed to downstream nodes automatically. The model is the same as botmux's v3 workflow, landed on Telegram. Definitions live in `~/.tgmux/workflows/<name>.json` (the workflow library; configurable via `workflows.dir`), or you can have the agent draft one on the spot with `/workflow new <goal>`.

## Example

```json
{
  "description": "Research → review → fix until tests pass → announce after approval",
  "params": { "repo": { "default": "." } },
  "nodeTarget": "here",
  "concurrency": 3,
  "nodes": [
    { "id": "research", "title": "Research", "prompt": "Research the current state of {{params.repo}}", "target": "topic" },
    { "id": "spec", "title": "Spec", "bot": "writer", "prompt": "Write the spec", "target": "topic" },
    { "id": "review", "depends": ["research", "spec"], "prompt": "Review", "result": { "verdict": { "enum": ["ok", "fix"] } } },
    { "id": "fix", "depends": [{ "from": "review", "when": { "field": "verdict", "equals": "fix" } }],
      "type": "loop", "maxIterations": 3, "until": { "node": "test", "field": "pass", "equals": true }, "output": "code",
      "body": [
        { "id": "code", "agent": "codex", "effort": "high", "cwd": "~/src/app", "prompt": "Fix according to the review feedback (round {{loop.iteration}})\n{{loop.feedback}}" },
        { "id": "test", "depends": ["code"], "prompt": "Run the tests", "result": { "pass": { "type": "boolean" } } }
      ] },
    { "id": "announce", "depends": ["review", "fix"], "trigger": "any", "send": "Done: {{nodes.fix.output}}", "gate": true }
  ]
}
```

## Commands

In chat:

```text
/workflow list                         /workflow show <name>
/workflow run <name> repo=api extra notes    /workflow status [runId]   /workflow runs   /workflow cancel <runId>
/workflow new Research the pricing of three competitors and compile a comparison table    (/workflow <goal> also works)
/workflow save <runId|last|draftID> <name>   /workflow clone <name> <new name>   /workflow delete <name>
/workflow approve|reject <runId> <node>     /workflow edit <runId> <node> <content>
/workflow retry <runId> [node]   /workflow skip <runId> <node>   /workflow grant <runId> [node]
```

From a session or the host:

```bash
tgmux workflow validate my.json                     # No daemon needed; prints a flowchart summary
tgmux workflow run review-fix --param repo=api --input "look at #123"   # Inside a session: the current chat / topic
tgmux workflow run review-fix --chat -100123 --thread 7            # From a host terminal you must specify the location
tgmux workflow draft <draftID> --file spec.json      # The agent submits a draft (--stdin also works)
tgmux workflow status|runs|cancel|approve|reject|edit|retry|skip|grant|save|clone|delete …   # tgmux workflow --help
```

## Reference

- **Nodes**: `prompt` (agent node: sent into the session, waits for the turn to end; the output is the final reply of that turn, and in send mode it is the last `tgmux send --response-kind final` message), `send` (post a message), `type: "gate"` (human decision only; the button option is the output), `type: "loop"`. Each agent node can specify `bot`, `agent`, `model`, `effort`, `cwd` (the last four only take effect for newly started sessions), `timeout` (default 30 minutes), and `retries` (0–3 automatic retries).
- **Placement**: `target: "here"` (default; the chat / topic where the workflow is run) or `"topic"`: opens a new topic in a forum group for the node, containing a node card (status updated in place) and a brand-new session. `nodeTarget` sets the default for the whole workflow; `topic: "new"` opens the progress board itself in a new topic. The same bot has only one session per chat / topic, so nodes landing in the same place run in turn; for true parallelism use different bots or `"topic"`. If someone is currently talking to that session, the node waits until it is idle.
- **Dependencies and branches**: `depends` is a node id or `{ "from": id, "when": condition }` (if the condition is false, that edge does not count). `trigger`: `all` (default, all complete), `any`, `{"quorum": N}`, `done` (wait for them to finish regardless of success or failure). If not satisfied, the node is skipped at no cost. Condition syntax: `{ "node": id, "contains"|"matches"|"equals"|"notEquals"|"gt"|"gte"|"lt"|"lte"|"status": … }`; `field` tests a field of the structured result, `param` tests a parameter, and `"not": true` inverts it. A node-level `when` that is false skips the node, and `abortIf` being true aborts the whole workflow.
- **Structured results**: `result: { "field": { "type": "string|number|boolean", "enum": [...] } }` requires the agent to append a ```json block at the end of its reply; if a field is missing or has the wrong type, the node is blocked. In templates use `{{nodes.ID.result.field}}`.
- **Output passing**: `{{nodes.ID.output}}`, `{{nodes.ID.choice}}`, `{{nodes.ID.status}}`, `{{prev.output}}` (the first dependency), `{{inputs}}`, `{{input}}`, `{{params.X}}`, `{{loop.iteration}}`, `{{loop.feedback}}`, `{{loop.prev.ID.output}}`, `{{run.id}}`. When a prompt does not reference upstream nodes, the outputs of direct dependencies are appended automatically (`inputs: false` turns this off, or list the ones you want). Only nodes on the dependency chain can be referenced, which `validate` checks; output beyond 8000 characters is truncated.
- **Loops**: `body` is a small flowchart; after each round `until` is checked (it tests a node inside the body). If it holds, the loop ends and the output is the node named by `output` (default: the `until` node); if not, the result is fed back as `{{loop.feedback}}` and another round runs. Reaching `maxIterations` (at most 20) blocks the node, and the card offers "➕ Add 1 round", "✅ Use last result", and "⏭ Skip". The body cannot contain human gates or nested loops.
- **Human gates**: `gate: true` or `{ "prompt": "…", "options": ["A", "B"], "approvers": [userID], "edit": true }`. Before the node starts, an approval card is posted where the progress board lives: "✅ Approve" (or the individual options), "❌ Reject", "✏️ Edit" (reply to that message with the edit: for a send node it replaces the message, for an agent node it appends the edit instructions, and you then approve again). On rejection the node is recorded as "rejected", and nodes depending on it are skipped. With `approvers`, skipping needs one of them as well; the agent in a session cannot decide a gate or a blocked node.
- **Blocking and rollback**: when a node fails, `onError` applies: `block` (default; posts a blocked card: 🔄 Retry / ⏭ Skip / ⏹ Cancel), `fail` (the whole workflow fails), `continue` (record the failure and continue). `revisitTo: ["upstream id"]` lets a node put `"revisit": "<id>", "reason": "…"` in its JSON result to send an upstream node, together with its downstream, back for redo; the reason is appended to the upstream node's next prompt. The count is capped by `revisitBudget` (default 1 per pair, 8 per workflow); when exhausted, the blocked card offers "➕ Allow revisit +1" or "➡️ Don't send back, continue". A failed, cancelled, or interrupted workflow can be restarted from the point of failure with `/workflow retry`.
- **Progress board**: one message is posted at the start and then edited in place (node status, round count, choices, topic links, elapsed time); when the run ends unsuccessfully, a separate result message is posted. The buttons on approval and blocked cards still work after the daemon restarts.
- **Resuming**: each run is saved as `~/.tgmux/workflow-runs/<runId>.json` (permissions 600, the most recent 200). After a daemon restart it resumes automatically: nodes that were running are rerun as a new attempt, and those waiting for approval or blocked stay as they were. The legacy `workflow-runs.json` is imported on first startup.
- **Ad-hoc workflows (`/workflow new`)**: the goal is handed to this chat's agent, which first clarifies requirements one question at a time (with a suggested answer), then writes the workflow as JSON and submits it with `tgmux workflow draft <ID> --file …`; format errors are returned directly to it to fix. A confirmation card appears in the chat (flowchart summary plus "▶️ Start", "✏️ Edit", "💾 Save to library", "✖️ Cancel"), and nothing runs until you press Start. Unlike botmux, requirements clarification and orchestration happen in the same agent conversation, with only one confirmation gate.
- **Workflow library**: `/workflow save` stores the definition actually used by a run (or draft) as a file, and `clone` and `delete` manage it. On Telegram only global admins (all allowed users when `admins` is not set) can modify the library; the agent in a session cannot, and can only submit drafts.
- **Dashboard**: the Workflow tab has the library (view, JSON editing and checking, run, clone, delete), drafts, and run history; opening a run shows the flowchart (SVG), a timeline, and every attempt of every node (prompt, output, error), and lets you approve / reject / retry / skip / add rounds directly. Read-only logins cannot see prompts, outputs, or parameters. See [docs/dashboard-api.md](../dashboard-api.md) for the API.
- **Format compatibility**: the v1 `steps` format still works; on load it is automatically upgraded to sequentially dependent nodes (`trigger: "done"`, `onError` defaulting to `fail`, behaving as before).
- **Limits**: at most `workflows.maxConcurrent` (default 5) workflows run at once, and each workflow runs at most `concurrency` (1–8, default 3) nodes at once. At most 50 nodes. The initiator of `/workflow run` is the initiator of every node's turn. Not supported compared with botmux: changing a workflow while it runs (versions), creating scheduled tasks inside outward-action nodes, the report command for handing a node off to other bots in the group (`botmux report`), and the sidebar H5 view.
