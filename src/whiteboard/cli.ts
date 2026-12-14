/**
 * `tgmux whiteboard ...` (botmux `botmux whiteboard`). Inside a session the daemon resolves the
 * chat (IPC op "whiteboard", works in a sandbox); on the host the files are used directly with
 * --chat-id / --working-dir.
 */
import fs from 'node:fs';
import type { SessionRec } from '../store.js';
import { WhiteboardError, WhiteboardStore, type BoardMeta } from './store.js';

export const WHITEBOARD_USAGE = `用法：tgmux whiteboard <指令>
  status                         開關狀態和白板數量
  enable | disable               開啟／關閉白板能力（關閉後白板保留在磁碟上）
  list                           列出所有白板
  current [--create]             目前會話（聊天）的白板；--create 沒有就建一塊
  read [--id <id>] [--json]      讀內容；--json 輸出 { id, updatedAt, content }
  update [--id <id>] [--expected-updated-at <ts>] [<內容> | --content-file <檔> | stdin]
                                 整篇覆蓋為最新狀態（帶版本號時，別人先改過就拒絕，退出碼 2）
  write --yes [--id <id>] <內容>  強制覆蓋
  create [--id <id>] [--title <標題>]
  path [--id <id>]               白板在本機的檔案位置
會話外：--chat-id <id> 或 --working-dir <目錄> 指定範圍。`;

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
      if (v === undefined) throw new Error(`${a} 需要一個值`);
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
      if (rec) throw new WhiteboardError('只能在主機上開關白板能力', 'disabled');
      store.setEnabled(req.action === 'enable');
      return { enabled: req.action === 'enable' };
    case 'list':
      // A session sees its own chat's boards, never other chats'.
      return { boards: rec ? store.list().filter(mine) : store.list() };
  }
  if (!store.enabled()) throw new WhiteboardError('白板能力目前關閉（主機上執行 tgmux whiteboard enable 開啟）', 'disabled');
  const resolve = (create: boolean): BoardMeta => {
    if (req.id) {
      const m = store.meta(req.id);
      if (!m || (rec && !mine(m))) throw new WhiteboardError(`找不到白板 ${req.id}`, 'not_found');
      return m;
    }
    const m = store.current(scope, create);
    if (!m) throw new WhiteboardError('這裡還沒有白板（tgmux whiteboard current --create 建一塊）', 'not_found');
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
      if (!req.yes) throw new WhiteboardError('write 會強制覆蓋，要加 --yes；日常更新請用 update', 'cas_mismatch');
      return store.write(resolve(true).id, req.content ?? '');
    case 'path':
      if (rec) throw new WhiteboardError('會話裡不提供本機路徑；用 read / update', 'not_found');
      return { path: store.path(resolve(false).id) };
    default:
      throw new WhiteboardError(`不認得的指令：${req.action}\n${WHITEBOARD_USAGE}`, 'not_found');
  }
}

/** Human output for the CLI. */
export function printWhiteboard(req: WhiteboardReq, out: any): string {
  if (req.json) return JSON.stringify(out, null, 1);
  if (req.action === 'read') return out.content;
  if (req.action === 'list') return (out.boards as any[]).map((b) => `${b.id}  ${b.chatId !== undefined ? `chat ${b.chatId}` : b.dir ?? ''}  ${b.updatedAt}  ${b.size}B`).join('\n') || '（沒有白板）';
  if (req.action === 'status') return `白板能力：${out.enabled ? '開啟' : '關閉'}，共 ${out.boards} 塊`;
  if (req.action === 'path') return out.path;
  return JSON.stringify(out);
}
