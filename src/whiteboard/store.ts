/**
 * Local whiteboard (botmux docs/zh/whiteboard.md): a Markdown snapshot of "where the project is
 * now", one per chat (shared by every bot and session in it), or per working directory outside
 * a chat. Whole-board rewrites with an optimistic version check and a write lock.
 *
 *   $TGMUX_HOME/whiteboards/settings.json      { enabled }
 *   $TGMUX_HOME/whiteboards/index.json         { chats: { <chatId>: id }, dirs: { <dir>: id } }
 *   $TGMUX_HOME/whiteboards/<id>/board.md
 *   $TGMUX_HOME/whiteboards/<id>/meta.json     { id, title?, chatId?, dir?, createdAt, updatedAt }
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const BOARD_MAX = 256 * 1024;

export const BOARD_TEMPLATE = `# 當前狀態
## 專案目標
## 組織方式
## 核心方案
## 關鍵進展
## 下一步
`;

export class WhiteboardError extends Error {
  constructor(
    message: string,
    readonly code: 'disabled' | 'not_found' | 'cas_mismatch' | 'empty' | 'too_large' | 'locked' | 'bad_id' = 'not_found',
  ) {
    super(message);
  }
}

export interface BoardMeta {
  id: string;
  title?: string;
  chatId?: number;
  bot?: string;
  dir?: string;
  createdAt: string;
  updatedAt: string;
}

const ID_RE = /^wb_[a-z0-9]{6,24}$/;

function atomicWrite(file: string, body: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, body, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e?.code === 'EPERM';
  }
}

/** Monotonic ISO timestamp (two writes in the same ms still differ). */
let lastStamp = 0;
function stamp(): string {
  const now = Math.max(Date.now(), lastStamp + 1);
  lastStamp = now;
  return new Date(now).toISOString();
}

export class WhiteboardStore {
  constructor(readonly dir: string) {}

  enabled(): boolean {
    return readJson<{ enabled?: boolean }>(path.join(this.dir, 'settings.json'), {}).enabled === true;
  }

  setEnabled(on: boolean): void {
    atomicWrite(path.join(this.dir, 'settings.json'), JSON.stringify({ enabled: on }) + '\n');
  }

  private index(): { chats: Record<string, string>; dirs: Record<string, string> } {
    const i = readJson<any>(path.join(this.dir, 'index.json'), {});
    return { chats: i.chats ?? {}, dirs: i.dirs ?? {} };
  }

  private saveIndex(i: { chats: Record<string, string>; dirs: Record<string, string> }): void {
    atomicWrite(path.join(this.dir, 'index.json'), JSON.stringify(i, null, 1) + '\n');
  }

  private boardDir(id: string): string {
    if (!ID_RE.test(id)) throw new WhiteboardError(`白板 id 格式錯誤：${id}`, 'bad_id');
    return path.join(this.dir, id);
  }

  meta(id: string): BoardMeta | undefined {
    const m = readJson<BoardMeta | undefined>(path.join(this.boardDir(id), 'meta.json'), undefined);
    return m && fs.existsSync(path.join(this.boardDir(id), 'board.md')) ? m : undefined;
  }

  list(): (BoardMeta & { size: number })[] {
    let ids: string[] = [];
    try {
      ids = fs.readdirSync(this.dir).filter((f) => ID_RE.test(f));
    } catch {
      return [];
    }
    const out: (BoardMeta & { size: number })[] = [];
    for (const id of ids) {
      const m = this.meta(id);
      if (!m) continue;
      let size = 0;
      try {
        size = fs.statSync(path.join(this.boardDir(id), 'board.md')).size;
      } catch {}
      out.push({ ...m, size });
    }
    return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  /** Board of a chat (or a directory outside chats); `create` makes one when missing. */
  current(scope: { chatId?: number; dir?: string; bot?: string }, create: boolean): BoardMeta | undefined {
    const idx = this.index();
    const key = scope.chatId !== undefined ? String(scope.chatId) : scope.dir ? path.resolve(scope.dir) : undefined;
    if (!key) throw new WhiteboardError('沒有可用的聊天或目錄', 'not_found');
    const id = scope.chatId !== undefined ? idx.chats[key] : idx.dirs[key];
    const m = id ? this.meta(id) : undefined;
    if (m) return m;
    if (!create) return undefined;
    return this.create({ chatId: scope.chatId, dir: scope.chatId === undefined ? key : scope.dir, bot: scope.bot });
  }

  create(o: { id?: string; title?: string; chatId?: number; dir?: string; bot?: string } = {}): BoardMeta {
    const id = o.id ?? `wb_${crypto.randomBytes(6).toString('hex')}`;
    if (this.meta(id)) throw new WhiteboardError(`白板 ${id} 已經存在`, 'bad_id');
    const now = stamp();
    const meta: BoardMeta = {
      id,
      ...(o.title ? { title: o.title.slice(0, 120) } : {}),
      ...(o.chatId !== undefined ? { chatId: o.chatId } : {}),
      ...(o.bot ? { bot: o.bot } : {}),
      ...(o.dir ? { dir: path.resolve(o.dir) } : {}),
      createdAt: now,
      updatedAt: now,
    };
    atomicWrite(path.join(this.boardDir(id), 'board.md'), BOARD_TEMPLATE);
    atomicWrite(path.join(this.boardDir(id), 'meta.json'), JSON.stringify(meta, null, 1) + '\n');
    const idx = this.index();
    if (o.chatId !== undefined) idx.chats[String(o.chatId)] = id;
    else if (o.dir) idx.dirs[path.resolve(o.dir)] = id;
    this.saveIndex(idx);
    return meta;
  }

  read(id: string): { id: string; updatedAt: string; content: string } {
    const m = this.meta(id);
    if (!m) throw new WhiteboardError(`找不到白板 ${id}`, 'not_found');
    return { id, updatedAt: m.updatedAt, content: fs.readFileSync(path.join(this.boardDir(id), 'board.md'), 'utf8') };
  }

  /** Replace the whole board. `expectedUpdatedAt`: refuse when someone wrote it since (whiteboard_cas_mismatch). */
  write(id: string, content: string, expectedUpdatedAt?: string): { id: string; updatedAt: string } {
    if (!content.trim()) throw new WhiteboardError('內容是空的，拒絕寫入（避免清空共用白板）', 'empty');
    if (Buffer.byteLength(content) > BOARD_MAX) throw new WhiteboardError(`白板內容超過 ${BOARD_MAX / 1024} KiB`, 'too_large');
    const dir = this.boardDir(id);
    return this.locked(dir, () => {
      const m = this.meta(id);
      if (!m) throw new WhiteboardError(`找不到白板 ${id}`, 'not_found');
      if (expectedUpdatedAt && expectedUpdatedAt !== m.updatedAt) {
        throw new WhiteboardError(`whiteboard_cas_mismatch：白板在 ${m.updatedAt} 被改過；請重新讀取、融合後再寫回`, 'cas_mismatch');
      }
      atomicWrite(path.join(dir, 'board.md'), content.endsWith('\n') ? content : content + '\n');
      const next = { ...m, updatedAt: stamp() };
      atomicWrite(path.join(dir, 'meta.json'), JSON.stringify(next, null, 1) + '\n');
      return { id, updatedAt: next.updatedAt };
    });
  }

  remove(id: string): boolean {
    const m = this.meta(id);
    if (!m) return false;
    fs.rmSync(this.boardDir(id), { recursive: true, force: true });
    const idx = this.index();
    for (const map of [idx.chats, idx.dirs]) for (const [k, v] of Object.entries(map)) if (v === id) delete map[k];
    this.saveIndex(idx);
    return true;
  }

  path(id: string): string {
    return path.join(this.boardDir(id), 'board.md');
  }

  /** Exclusive lock file; a holder that died (or held it > 30 s) is taken over. */
  private locked<T>(dir: string, fn: () => T): T {
    const lock = path.join(dir, '.lock');
    const t0 = Date.now();
    for (;;) {
      try {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        const fd = fs.openSync(lock, 'wx', 0o600);
        fs.writeSync(fd, String(process.pid));
        fs.closeSync(fd);
        break;
      } catch (e: any) {
        if (e?.code !== 'EEXIST') throw e;
        let stale = false;
        try {
          const pid = Number(fs.readFileSync(lock, 'utf8'));
          stale = !pid || !alive(pid) || Date.now() - fs.statSync(lock).mtimeMs > 30_000;
        } catch {
          stale = true;
        }
        if (stale) {
          fs.rmSync(lock, { force: true });
          continue;
        }
        if (Date.now() - t0 > 5000) throw new WhiteboardError('白板正被另一個寫入佔用，請稍後再試', 'locked');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
      }
    }
    try {
      return fn();
    } finally {
      fs.rmSync(lock, { force: true });
    }
  }
}

/** The per-turn hint (id and commands only, never the content or the file path). */
export function whiteboardHint(id: string): string {
  return `<whiteboard id="${id}">本群共用白板（專案目前狀態的快照）。接手或需要上下文時先讀：tgmux whiteboard read --json；更新時先讀、融合，再整篇寫回：tgmux whiteboard update --expected-updated-at <updatedAt> --content-file <檔>（衝突時重讀再融合）。不要寫入密鑰或個人隱私。</whiteboard>`;
}
