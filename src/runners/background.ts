/**
 * Background work still running after the main turn ended (botmux BackgroundTaskTracker, reduced).
 *
 * Claude Code (transcript JSONL and stream-json share the event shapes):
 *   launch  — a user event whose tool result says the work went to the background:
 *             `toolUseResult` / `tool_use_result` with `isAsync` or `status: "async_launched"` + `agentId`
 *             (background Agent / Task), or `backgroundTaskId` (Bash run_in_background);
 *             a resumed agent (`resumedAgentId` / `revivedAgentId`) runs again.
 *   stop    — a `<task-notification>` (user text, queued_command attachment, queue-operation enqueue)
 *             with a terminal `<status>`; a TaskStop result (`task_id` + `task_type`);
 *             stream-json `system` / `task_notification` with a terminal status.
 * Monitors are not tracked: a non-persistent one expires without any record, which would leave the
 * count stuck.
 */

const TERMINAL = new Set(['completed', 'failed', 'killed', 'stopped', 'cancelled', 'canceled', 'error']);

export class ClaudeBackground {
  private live = new Set<string>();
  private settled = new Set<string>();

  get count(): number {
    return this.live.size;
  }

  /** Feed one event; true when the count changed. */
  observe(e: any): boolean {
    if (!e || typeof e !== 'object' || e.isSidechain || e.parent_tool_use_id) return false;
    const before = this.live.size;
    for (const id of launches(e)) {
      if (this.settled.has(id) && !resumed(e)) continue;
      this.settled.delete(id);
      this.live.add(id);
    }
    for (const id of stops(e)) {
      this.live.delete(id);
      this.settled.add(id);
    }
    if (this.settled.size > 2000) this.settled.clear();
    return this.live.size !== before;
  }

  /** The CLI process was replaced: its background work died with it. */
  reset(): void {
    this.live.clear();
  }
}

function resultOf(e: any): Record<string, unknown> | undefined {
  const r = e.toolUseResult ?? e.tool_use_result;
  return r && typeof r === 'object' && !Array.isArray(r) ? r : undefined;
}

function isUser(e: any): boolean {
  return e.type === 'user' || e.message?.role === 'user';
}

function resumed(e: any): boolean {
  const r = resultOf(e);
  return !!r && (typeof r.resumedAgentId === 'string' || typeof r.revivedAgentId === 'string');
}

function launches(e: any): string[] {
  if (!isUser(e)) return [];
  const r = resultOf(e);
  if (!r) return [];
  const str = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
  if ((r.isAsync === true || r.status === 'async_launched') && str(r.agentId)) return [r.agentId as string];
  if (r.status === 'async_launched' && str(r.taskId)) return [r.taskId as string];
  if (str(r.backgroundTaskId)) return [r.backgroundTaskId as string];
  const again = str(r.resumedAgentId) ?? str(r.revivedAgentId);
  if (again && r.success !== false) return [again];
  return [];
}

function notificationText(e: any): string | undefined {
  let text = '';
  if (e.type === 'queue-operation') text = e.operation === 'enqueue' && typeof e.content === 'string' ? e.content : '';
  else if (e.type === 'attachment' && e.attachment?.type === 'queued_command') {
    const p = e.attachment.prompt;
    text = typeof p === 'string' ? p : Array.isArray(p) ? p.map((b: any) => (typeof b?.text === 'string' ? b.text : '')).join('') : '';
  } else if (isUser(e)) {
    const c = e.message?.content;
    text = typeof c === 'string' ? c : Array.isArray(c) ? c.find((b: any) => b?.type === 'text' && typeof b.text === 'string')?.text ?? '' : '';
  }
  return text.trimStart().startsWith('<task-notification>') ? text : undefined;
}

function stops(e: any): string[] {
  if (e.type === 'system' && e.subtype === 'task_notification') {
    const id = e.task_id ?? e.taskId;
    return typeof id === 'string' && id && TERMINAL.has(String(e.status ?? 'completed').toLowerCase()) ? [id] : [];
  }
  const text = notificationText(e);
  if (text !== undefined) {
    const status = /<status>([^<]*)<\/status>/.exec(text)?.[1]?.trim().toLowerCase();
    if (!status || !TERMINAL.has(status)) return [];
    return [...text.matchAll(/<task-id>([^<]+)<\/task-id>/g)].map((m) => m[1].trim()).filter(Boolean);
  }
  const r = resultOf(e);
  if (isUser(e) && r && typeof r.task_id === 'string' && r.task_id && typeof r.task_type === 'string') return [r.task_id];
  return [];
}
