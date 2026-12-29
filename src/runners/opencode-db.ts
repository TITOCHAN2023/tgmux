/**
 * OpenCode (1.17+) keeps every session in one SQLite file (~/.local/share/opencode/opencode.db:
 * session / message / part tables; OpenCode 2: session_v2 / session_message, parts inside the message). Reading it gives clean output and token usage instead of
 * screen scraping. No native module: queries go through the `sqlite3` CLI or `python3`
 * (stdlib sqlite3), whichever exists; without either the TUI falls back to the screen diff.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { which } from './sandbox.js';
import { summarizeTool, type UsageDelta } from './types.js';
import type { TuiDbBridge, TuiItem } from './tui.js';

const PY = `import sqlite3,sys,json
db=sqlite3.connect('file:'+sys.argv[1]+'?mode=ro',uri=True,timeout=3)
cur=db.execute(sys.argv[2],json.loads(sys.argv[3]))
cols=[d[0] for d in cur.description]
print(json.dumps([dict(zip(cols,r)) for r in cur.fetchall()]))`;

export function opencodeDbPath(env: NodeJS.ProcessEnv = process.env): string {
  const data = env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
  return path.join(data, 'opencode', 'opencode.db');
}

type Engine = 'sqlite3' | 'python3';
let engine: Engine | null | undefined;

/** Which query engine is available (cached). */
export function sqliteEngine(): Engine | null {
  if (engine !== undefined) return engine;
  if (which('sqlite3')) return (engine = 'sqlite3');
  const py = which('python3');
  if (py && spawnSync(py, ['-c', 'import sqlite3'], { timeout: 5000 }).status === 0) return (engine = 'python3');
  return (engine = null);
}

/** Run a read-only query; `?` placeholders are bound (python) or inlined as SQL literals (sqlite3 CLI). */
export function sqliteQuery(db: string, sql: string, params: (string | number)[]): any[] {
  const e = sqliteEngine();
  if (!e || !fs.existsSync(db)) return [];
  let r;
  if (e === 'python3') {
    r = spawnSync('python3', ['-I', '-c', PY, db, sql, JSON.stringify(params)], { encoding: 'utf8', timeout: 8000, maxBuffer: 32 * 1024 * 1024 });
  } else {
    let i = 0;
    const inlined = sql.replace(/\?/g, () => {
      const v = params[i++];
      return typeof v === 'number' ? String(Math.trunc(v)) : `'${String(v).replace(/'/g, "''")}'`;
    });
    r = spawnSync('sqlite3', ['-readonly', '-json', db, inlined], { encoding: 'utf8', timeout: 8000, maxBuffer: 32 * 1024 * 1024 });
  }
  if (r.status !== 0 || !r.stdout.trim()) return [];
  try {
    return JSON.parse(r.stdout);
  } catch {
    return [];
  }
}

export interface DbTurn {
  items: TuiItem[];
  usage?: UsageDelta;
  /** Every assistant message of the turn has finished. */
  done: boolean;
}

/** Pure part: rows -> turn output. Exported for tests. */
export function opencodeTurn(messages: { id: string; data: string }[], parts: { message_id: string; data: string }[]): DbTurn {
  const assistant = new Map<string, any>();
  for (const m of messages) {
    try {
      const d = JSON.parse(m.data);
      if (d.role === 'assistant') assistant.set(m.id, d);
    } catch {}
  }
  const items: TuiItem[] = [];
  for (const p of parts) {
    if (!assistant.has(p.message_id)) continue;
    let d: any;
    try {
      d = JSON.parse(p.data);
    } catch {
      continue;
    }
    if (d.type === 'text' && d.text && !d.synthetic) items.push({ kind: 'text', s: String(d.text) });
    else if (d.type === 'tool') items.push({ kind: 'tool', s: summarizeTool(String(d.tool ?? 'tool'), d.state?.input) });
  }
  let usage: UsageDelta | undefined;
  let last: any;
  for (const d of assistant.values()) {
    const t = d.tokens;
    if (!t) continue;
    usage ??= { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 };
    usage.inputTokens! += t.input ?? 0;
    usage.outputTokens! += (t.output ?? 0) + (t.reasoning ?? 0);
    usage.cacheReadTokens! += t.cache?.read ?? 0;
    usage.cacheWriteTokens! += t.cache?.write ?? 0;
    usage.costUsd! += typeof d.cost === 'number' ? d.cost : 0;
    last = d;
  }
  if (usage && last) {
    const t = last.tokens;
    usage.contextUsed = (t.input ?? 0) + (t.cache?.read ?? 0) + (t.cache?.write ?? 0) + (t.output ?? 0);
    if (last.modelID) usage.model = last.providerID ? `${last.providerID}/${last.modelID}` : last.modelID;
    if (!usage.inputTokens && !usage.outputTokens && !usage.cacheReadTokens) usage = undefined;
  }
  const done = assistant.size > 0 && [...assistant.values()].every((d) => d.time?.completed);
  return { items, usage, done };
}

/** A CoT node of the running turn, with a stable key (part id) for de-duplication across polls. */
export type OpencodeCotEntry =
  | { kind: 'thinking'; text: string; key: string }
  | { kind: 'tool_call'; id: string; name: string; args: string; subject?: string; key: string }
  | { kind: 'tool_result'; id: string; result: string; key: string };

/**
 * Pure part: the turn's reasoning parts (once finished) and tool parts (call when seen, result once
 * completed / failed) as botmux-shaped CoT entries. Text parts are never included. Exported for tests.
 */
export function opencodeCotEntries(messages: { id: string; data: string }[], parts: { id?: string; message_id: string; data: string }[]): OpencodeCotEntry[] {
  const assistant = new Set<string>();
  for (const m of messages) {
    try {
      if (JSON.parse(m.data).role === 'assistant') assistant.add(m.id);
    } catch {}
  }
  const out: OpencodeCotEntry[] = [];
  parts.forEach((p, i) => {
    if (!assistant.has(p.message_id)) return;
    let d: any;
    try {
      d = JSON.parse(p.data);
    } catch {
      return;
    }
    const key = String(p.id ?? d.id ?? `${p.message_id}:${i}`);
    if (d.type === 'reasoning' && typeof d.text === 'string' && d.text.trim() && d.time?.end) out.push({ kind: 'thinking', text: d.text, key });
    else if (d.type === 'tool') {
      const id = String(d.callID ?? key);
      const input = d.state?.input;
      let args = '';
      try {
        args = input === undefined ? '' : JSON.stringify(input).slice(0, 600);
      } catch {}
      const sum = summarizeTool(String(d.tool ?? 'tool'), input).replace(/^🔧 [^:]*:? ?/, '');
      out.push({ kind: 'tool_call', id, name: String(d.tool ?? 'tool'), args, ...(sum ? { subject: sum } : {}), key });
      const st = d.state?.status;
      if (st === 'completed' || st === 'error') out.push({ kind: 'tool_result', id, result: st === 'error' ? '✗' : '✓', key });
    }
  });
  return out;
}

/** Pure part: OpenCode 2 `session_message` rows as OpenCode 1 messages and parts. Exported for tests. */
export function opencode2Rows(rows: { id: string; type: string; data: string }[]): { messages: { id: string; data: string }[]; parts: { id: string; message_id: string; data: string }[] } {
  const messages: { id: string; data: string }[] = [];
  const parts: { id: string; message_id: string; data: string }[] = [];
  for (const r of rows) {
    if (r.type !== 'assistant') continue;
    let d: any;
    try {
      d = JSON.parse(r.data);
    } catch {
      continue;
    }
    messages.push({ id: r.id, data: JSON.stringify({ role: 'assistant', modelID: d.model?.id, providerID: d.model?.providerID, cost: d.cost, tokens: d.tokens, time: d.time }) });
    (Array.isArray(d.content) ? d.content : []).forEach((p: any, i: number) => {
      const id = String(p?.id ?? `${r.id}:${i}`);
      if (p?.type === 'tool') parts.push({ id, message_id: r.id, data: JSON.stringify({ type: 'tool', tool: p.name, callID: id, state: p.state }) });
      else if (p?.type === 'text' || p?.type === 'reasoning') parts.push({ id, message_id: r.id, data: JSON.stringify({ type: p.type, text: p.text, time: { end: p.time?.completed ?? d.time?.completed } }) });
    });
  }
  return { messages, parts };
}

/** OpenCode 2 closes every run with an `idle` record. */
export interface OpencodeEnd {
  at: number;
  error?: string;
}

/** Pure part: the last `idle` record of OpenCode 2 rows, with the error of a failed run. Exported for tests. */
export function opencode2End(rows: { type: string; time_created: number; data: string }[]): OpencodeEnd | undefined {
  const idle = rows.filter((r) => r.type === 'idle').at(-1);
  if (!idle) return undefined;
  const parse = (s: string | undefined): any => {
    try {
      return JSON.parse(s ?? '');
    } catch {
      return undefined;
    }
  };
  if (parse(idle.data)?.outcome !== 'failed') return { at: idle.time_created };
  const err = parse(rows.filter((r) => r.type === 'assistant').at(-1)?.data)?.error;
  return { at: idle.time_created, error: String(err?.message ?? err?.data?.message ?? 'failed').slice(0, 300) };
}

export interface OpencodeCotBridge {
  available(): boolean;
  discover(since: number, marker: string): string | undefined;
  /** CoT entries and usage of the turn that started at `since` (ms). */
  cot(sessionId: string, since: number): { entries: OpencodeCotEntry[]; usage?: UsageDelta; ended?: OpencodeEnd };
}

export function opencodeDbBridge(db = opencodeDbPath()): TuiDbBridge & OpencodeCotBridge {
  // Sessions known to be OpenCode 2's (both versions share the file; a session is in one of them).
  const v2 = new Map<string, boolean>();
  let tables: Set<string> | undefined;
  const has = (table: string): boolean => {
    if (!tables?.size) tables = new Set(sqliteQuery(db, "select name from sqlite_master where type = 'table'", []).map((r) => String(r.name)));
    return tables.has(table);
  };
  const isV2 = (id: string): boolean => {
    if (!has('session_v2')) return false; // OpenCode 1, or no database yet
    if (!v2.has(id)) v2.set(id, sqliteQuery(db, 'select id from session_v2 where id = ?', [id]).length > 0);
    return v2.get(id)!;
  };
  const read = (sessionId: string, since: number): ReturnType<typeof opencode2Rows> & { ended?: OpencodeEnd } => {
    if (isV2(sessionId)) {
      const rows = sqliteQuery(db, 'select id, type, time_created, data from session_message where session_id = ? and time_created >= ? order by seq', [sessionId, since]);
      return { ...opencode2Rows(rows), ended: opencode2End(rows) };
    }
    const messages = sqliteQuery(db, 'select id, data from message where session_id = ? and time_created >= ? order by time_created, id', [sessionId, since]);
    return { messages, parts: messages.length ? sqliteQuery(db, 'select id, message_id, data from part where session_id = ? and time_created >= ? order by time_created, id', [sessionId, since]) : [] };
  };
  return {
    available: () => sqliteEngine() !== null && fs.existsSync(db),
    discover(since, marker) {
      if (has('session_v2')) {
        const id = sqliteQuery(
          db,
          `select s.id as id from session_v2 s where s.time_created >= ? and s.parent_id is null
             and exists (select 1 from session_message m where m.session_id = s.id and m.type = 'user' and m.data like ?)
           order by s.time_created desc limit 1`,
          [since - 5000, `%${marker}%`],
        )[0]?.id;
        if (id) return id;
      }
      if (!has('session')) return undefined;
      const rows = sqliteQuery(
        db,
        `select s.id as id from session s where s.time_created >= ? and s.parent_id is null
           and exists (select 1 from part p where p.session_id = s.id and p.data like ?)
         order by s.time_created desc limit 1`,
        [since - 5000, `%${marker}%`],
      );
      return rows[0]?.id;
    },
    turn(sessionId, since) {
      const { messages, parts } = read(sessionId, since);
      if (!messages.length) return { items: [], done: false };
      return opencodeTurn(messages, parts);
    },
    cot(sessionId, since) {
      const { messages, parts, ended } = read(sessionId, since);
      if (!messages.length) return { entries: [], ended };
      return { entries: opencodeCotEntries(messages, parts), usage: opencodeTurn(messages, parts).usage, ended };
    },
  };
}
