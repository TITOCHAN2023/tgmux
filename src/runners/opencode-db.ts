/**
 * OpenCode (1.17+) keeps every session in one SQLite file (~/.local/share/opencode/opencode.db:
 * session / message / part tables). Reading it gives clean output and token usage instead of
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

export function opencodeDbBridge(db = opencodeDbPath()): TuiDbBridge {
  return {
    available: () => sqliteEngine() !== null && fs.existsSync(db),
    discover(since, marker) {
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
      const messages = sqliteQuery(db, 'select id, data from message where session_id = ? and time_created >= ? order by time_created, id', [sessionId, since]);
      if (!messages.length) return { items: [], done: false };
      const parts = sqliteQuery(db, 'select message_id, data from part where session_id = ? and time_created >= ? order by time_created, id', [sessionId, since]);
      return opencodeTurn(messages, parts);
    },
  };
}
