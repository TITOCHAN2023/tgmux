/**
 * `tgmux whiteboard ...` (botmux `botmux whiteboard`). Inside a session the daemon resolves the
 * chat (IPC op "whiteboard", works in a sandbox); on the host the files are used directly with
 * --chat-id / --working-dir.
 */
import fs from 'node:fs';
import type { SessionRec } from '../store.js';
import { t } from '../i18n/index.js';
import { WhiteboardError, WhiteboardStore, type BoardMeta } from './store.js';

export function whiteboardUsage(): string {
  return t('chat.whiteboard.usage');
}

export interface WhiteboardReq {
  action: string;
  id?: string;
  create?: boolean;
  content?: string;
  expectedUpdatedAt?: string;
  yes?: boolean;
  title?: string;
  json?: boolean;
  chatId?: number;
  dir?: string;
}

export function parseWhiteboardArgs(args: string[], readStdin: () => string): WhiteboardReq {
  const [action = 'status', ...rest] = args;
  const r: WhiteboardReq = { action };
  const free: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    const val = () => {
      const v = rest[++i];
      if (v === undefined) throw new Error(t('chat.whiteboard.needsValue', { flag: a }));
      return v;
    };
    if (a === '--id') r.id = val();
    else if (a === '--create') r.create = true;
    else if (a === '--json') r.json = true;
    else if (a === '--yes' || a === '-y') r.yes = true;
    else if (a === '--title') r.title = val();
    else if (a === '--expected-updated-at') r.expectedUpdatedAt = val();
    else if (a === '--content-file') r.content = fs.readFileSync(val(), 'utf8');
    else if (a === '--chat-id') r.chatId = Number(val());
    else if (a === '--working-dir') r.dir = val();
    else if (a === '--session-id') val(); // accepted for botmux compatibility; the session comes from the env
    else free.push(a);
  }
  if ((action === 'update' || action === 'write') && r.content === undefined) r.content = free.length ? free.join(' ') : readStdin();
  return r;
}

/** Run one whiteboard request. `rec`: the calling session (chat scope); otherwise chatId / dir from the request. */
export function runWhiteboard(store: WhiteboardStore, req: WhiteboardReq, rec?: SessionRec): unknown {
  const scope = rec ? { chatId: rec.target.chatId, bot: rec.target.bot } : req.chatId !== undefined && Number.isFinite(req.chatId) ? { chatId: req.chatId } : { dir: req.dir ?? process.cwd() };
  const mine = (m: BoardMeta) => !!rec && m.chatId === rec.target.chatId;
  switch (req.action) {
    case 'status':
      return { enabled: store.enabled(), boards: (rec ? store.list().filter(mine) : store.list()).length };
    case 'enable':
    case 'disable':
      if (rec) throw new WhiteboardError(t('chat.whiteboard.hostOnly'), 'disabled');
      store.setEnabled(req.action === 'enable');
      return { enabled: req.action === 'enable' };
    case 'list':
      // A session sees its own chat's boards, never other chats'.
      return { boards: rec ? store.list().filter(mine) : store.list() };
  }
  if (!store.enabled()) throw new WhiteboardError(t('chat.whiteboard.disabled'), 'disabled');
  const resolve = (create: boolean): BoardMeta => {
    if (req.id) {
      const m = store.meta(req.id);
      if (!m || (rec && !mine(m))) throw new WhiteboardError(t('chat.whiteboard.notFoundId', { id: req.id }), 'not_found');
      return m;
    }
    const m = store.current(scope, create);
    if (!m) throw new WhiteboardError(t('chat.whiteboard.noneHere'), 'not_found');
    return m;
  };
  switch (req.action) {
    case 'current':
      return resolve(!!req.create);
    case 'create':
      return store.create({ id: req.id, title: req.title, ...scope });
    case 'read':
      return store.read(resolve(false).id);
    case 'update':
      return store.write(resolve(true).id, req.content ?? '', req.expectedUpdatedAt);
    case 'write':
      if (!req.yes) throw new WhiteboardError(t('chat.whiteboard.writeNeedsYes'), 'cas_mismatch');
      return store.write(resolve(true).id, req.content ?? '');
    case 'path':
      if (rec) throw new WhiteboardError(t('chat.whiteboard.noPath'), 'not_found');
      return { path: store.path(resolve(false).id) };
    default:
      throw new WhiteboardError(t('chat.whiteboard.unknownCmd', { cmd: req.action, usage: whiteboardUsage() }), 'not_found');
  }
}

/** Human output for the CLI. */
export function printWhiteboard(req: WhiteboardReq, out: any): string {
  if (req.json) return JSON.stringify(out, null, 1);
  if (req.action === 'read') return out.content;
  if (req.action === 'list') return (out.boards as any[]).map((b) => `${b.id}  ${b.chatId !== undefined ? `chat ${b.chatId}` : b.dir ?? ''}  ${b.updatedAt}  ${b.size}B`).join('\n') || t('chat.whiteboard.noBoards');
  if (req.action === 'status') return t('chat.whiteboard.status', { state: out.enabled ? t('chat.whiteboard.on') : t('chat.whiteboard.off'), n: out.boards });
  if (req.action === 'path') return out.path;
  return JSON.stringify(out);
}
