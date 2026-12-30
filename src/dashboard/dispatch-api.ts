/**
 * 任務分派 (botmux #/assign): suggest which bot should take a task, hand it over, keep the last
 * hand-overs. The suggestion is a fixed rule, no model call: what the bot says it is good at
 * (`description`, `capabilities`) against the words of the task, then who is free.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { audit } from '../audit.js';
import { t } from '../i18n/index.js';
import type { SessionView } from '../manager.js';
import { botOf, type Target } from '../store.js';
import { ApiError, registerRoutes, sees, seesAll, type RouteContext } from './routes.js';
import type { BotInfo, ChatRef } from './core-api.js';

export interface Candidate {
  name: string;
  online: boolean;
  description?: string;
  capabilities?: string[];
  busy: number;
}

export interface Ranked {
  bot: string;
  score: number;
  /** Capabilities named in the task, then other shared words. */
  matched: string[];
  busy: number;
}

/** Latin words, and pairs of characters where words are not separated (Chinese, Japanese…). */
function words(s: string): Set<string> {
  const out = new Set<string>();
  for (const w of s.toLowerCase().match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+|[\p{L}\p{N}][\p{L}\p{N}+#.-]*/gu) ?? []) {
    if (/^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(w)) for (let i = 0; i + 1 < w.length; i++) out.add(w.slice(i, i + 2));
    else if (w.length > 2) out.add(w.replace(/[.-]+$/, ''));
  }
  return out;
}

/** Online bots, best first: 3 per capability named, 1 per shared word (at most 3), minus 1 per running turn. */
export function rankBots(task: string, bots: Candidate[]): Ranked[] {
  const low = task.toLowerCase();
  const mine = words(task);
  return bots
    .filter((b) => b.online)
    .map((b) => {
      const caps = (b.capabilities ?? []).filter((c) => c.trim() && (low.includes(c.trim().toLowerCase()) || [...words(c)].some((w) => mine.has(w))));
      const shared = [...words(b.description ?? '')].filter((w) => mine.has(w)).slice(0, 3);
      return { bot: b.name, score: caps.length * 3 + shared.length - b.busy, matched: [...new Set([...caps, ...shared])], busy: b.busy };
    })
    .sort((a, b) => b.score - a.score);
}

interface DispatchRecord {
  id: string;
  at: number;
  target: Target;
  text: string;
  sessionId?: string;
  by: string;
}

const KEEP = 100;

export interface DispatchDeps {
  file: string;
  bots(): (BotInfo & { capabilities?: string[] })[];
  chats(): ChatRef[];
  sessions(): SessionView[];
  /** Into the open session, or a new one; the chat sees who sent it. */
  deliver(target: Target, text: string, by: string, userId?: number): Promise<{ sessionId?: string }>;
}

export function registerDispatchRoutes(d: DispatchDeps): void {
  let records: DispatchRecord[] = [];
  try {
    const raw = JSON.parse(fs.readFileSync(d.file, 'utf8'));
    if (Array.isArray(raw)) records = raw;
  } catch {
    // none yet
  }
  const save = () => {
    fs.mkdirSync(path.dirname(d.file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(`${d.file}.tmp`, JSON.stringify(records), { mode: 0o600 });
    fs.renameSync(`${d.file}.tmp`, d.file);
  };
  const candidates = (c: RouteContext) => {
    const sessions = d.sessions();
    return d.bots().filter((b) => sees(c, b.name)).map((b) => {
      const own = sessions.filter((s) => botOf(s.target) === b.name);
      return { name: b.name, username: b.username, online: b.online, agent: b.defaultAgent, description: b.description, capabilities: b.capabilities ?? [], open: own.length, busy: own.filter((s) => s.status === 'busy').length };
    });
  };
  const taskText = (v: unknown): string => {
    const s = typeof v === 'string' ? v.trim() : '';
    if (!s || s.length > 8000) throw new ApiError(400, t('dashboard.dispatch.text'), { field: 'text' });
    return s;
  };

  registerRoutes('/api/dispatch', [
    {
      method: 'GET',
      path: '',
      handler: (c) => {
        const status = new Map(d.sessions().map((s) => [s.id, s.status as string]));
        return { bots: candidates(c), records: records.filter((r) => sees(c, r.target.bot)).reverse().map((r) => ({ ...r, status: r.sessionId ? (status.get(r.sessionId) ?? 'closed') : 'closed' })) };
      },
    },
    { method: 'POST', path: '/recommend', body: true, handler: (c) => ({ ranked: rankBots(taskText(c.body?.text), candidates(c)) }) },
    {
      method: 'POST',
      path: '',
      body: true,
      handler: async (c) => {
        const text = taskText(c.body?.text);
        const bot = d.bots().find((b) => b.name === c.body?.bot);
        if (!bot) throw new ApiError(404, t('dashboard.config.err.noBot', { bot: String(c.body?.bot) }));
        if (!bot.online) throw new ApiError(409, t('dashboard.dispatch.offline', { bot: bot.name }));
        const chatId = Number(c.body?.chatId);
        if (!d.chats().some((x) => x.bot === bot.name && x.chatId === chatId && (!x.scheduleOnly || seesAll(c)))) throw new ApiError(404, t('dashboard.api.noChat'));
        const threadId = c.body?.threadId === undefined ? undefined : Number(c.body.threadId);
        if (threadId !== undefined && (!Number.isSafeInteger(threadId) || threadId <= 0)) throw new ApiError(400, t('automation.schedule.dash.badThreadId'));
        const by = c.who.userId ? `tg:${c.who.userId}` : 'dashboard';
        const target: Target = { chatId, ...(threadId ? { threadId } : {}), bot: bot.name };
        const r = await d.deliver(target, text, by, c.who.userId);
        records = [...records, { id: crypto.randomBytes(4).toString('hex'), at: Date.now(), target, text: text.slice(0, 500), sessionId: r.sessionId, by }].slice(-KEEP);
        save();
        audit('dashboard.dispatch', { bot: bot.name, chatId, threadId: threadId ?? 0, by });
        return { sessionId: r.sessionId };
      },
    },
  ]);
}
