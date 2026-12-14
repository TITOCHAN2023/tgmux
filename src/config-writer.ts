/**
 * Validated, audited, atomic writes to config.json with a live-reload signal (seam 3).
 *
 * Every editor (dashboard Settings / Bot config, a future `/botconfig`) goes through
 * `applyConfigPatch()`:
 *   1. read config.json and check the caller's revision (optimistic concurrency),
 *   2. validate each op against the field schema (type, range, enum, cross-field rules),
 *   3. write atomically (tmp + fsync + rename, 0600),
 *   4. audit the changed paths (never the values),
 *   5. apply "live" fields to the running Config object in place and emit `configEvents`.
 *
 * Fields are described by `ConfigField`s; other packages add theirs with
 * `registerConfigFields()` (e.g. per-bot mention / reply mode defaults).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { accessEvents } from './admin.js';
import { audit } from './audit.js';
import { BUILTIN_AGENTS, ensureHome, paths, type Config } from './config.js';

/** When a change takes effect. */
export type ApplyMode = 'live' | 'new-sessions' | 'restart';

export type FieldType = 'string' | 'int' | 'number' | 'bool' | 'enum' | 'ids' | 'strings' | 'path' | 'url' | 'timezone' | 'json';

export interface ConfigField {
  /** Dotted path; `bots.*.x` is a per-bot field (`bots.<name>.x` in ops). */
  path: string;
  type: FieldType;
  /** Settings page group (UI). */
  group: string;
  /** zh-TW label and help text (UI). */
  label: string;
  help?: string;
  apply: ApplyMode;
  /** enum values; for 'enum' fields whose values are dynamic use `choices`. */
  values?: string[];
  /** Dynamic enum values (e.g. agent ids), computed from the current raw config. */
  choices?: 'agents';
  min?: number;
  max?: number;
  /** Max string length / list length. */
  maxLen?: number;
  /** Absent = inherit / default. Shown as a "使用預設" option in the UI. */
  optional?: boolean;
  /** Extra check on the normalised value; return an error message (zh-TW) or undefined. */
  check?: (value: unknown, raw: Record<string, any>) => string | undefined;
  /** Default shown when unset (UI only). */
  placeholder?: string;
}

export interface PatchOp {
  path: string;
  value?: unknown;
  /** Remove the key (back to the default / inherit the global value). */
  unset?: boolean;
}

export interface PatchRequest {
  ops: PatchOp[];
  /** Revision from GET (sha256 prefix of config.json); a mismatch means someone else wrote it. */
  rev?: string;
}

export interface PatchResult {
  rev: string;
  changed: string[];
  live: string[];
  newSessions: string[];
  restart: string[];
}

export interface ConfigChangeEvent {
  paths: string[];
  /** The bots whose per-bot fields changed. */
  bots: string[];
  by?: string;
}

/** `change` (ConfigChangeEvent): after a successful write; live fields are already applied. */
export const configEvents = new EventEmitter();
configEvents.setMaxListeners(50);

export class ConfigValidationError extends Error {
  constructor(
    message: string,
    readonly field?: string,
    readonly status = 400,
  ) {
    super(message);
  }
}

const BOT_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

const PERMISSION_MODES = ['default', 'acceptEdits', 'plan', 'bypassPermissions', 'dontAsk'];

function budgetCheck(v: unknown): string | undefined {
  const lim = (x: any, where: string): string | undefined => {
    if (x === undefined) return;
    if (!x || typeof x !== 'object' || Array.isArray(x)) return `${where} 要是 { usd?, tokens? }`;
    for (const [k, n] of Object.entries(x)) {
      if (k !== 'usd' && k !== 'tokens') return `${where} 只能有 usd / tokens`;
      if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return `${where}.${k} 要是非負數字`;
    }
  };
  if (!v || typeof v !== 'object' || Array.isArray(v)) return '要是物件';
  const b = v as Record<string, any>;
  for (const k of Object.keys(b)) if (!['chatDaily', 'botDaily', 'chats', 'bots', 'warnAt'].includes(k)) return `不認得的欄位 ${k}`;
  for (const k of ['chatDaily', 'botDaily']) {
    const e = lim(b[k], k);
    if (e) return e;
  }
  for (const k of ['chats', 'bots']) {
    if (b[k] === undefined) continue;
    if (!b[k] || typeof b[k] !== 'object' || Array.isArray(b[k])) return `${k} 要是物件`;
    for (const [id, x] of Object.entries(b[k])) {
      const e = lim(x, `${k}.${id}`);
      if (e) return e;
    }
  }
  if (b.warnAt !== undefined && (typeof b.warnAt !== 'number' || b.warnAt <= 0 || b.warnAt >= 1)) return 'warnAt 要是 0 到 1 之間的小數';
}

/** Built-in field schema (global settings + per-bot config). Order = UI order. */
export const BASE_FIELDS: ConfigField[] = [
  // ---- access
  { path: 'allowedUsers', type: 'ids', group: '存取', label: '允許的使用者', help: 'Telegram user id。移除立即生效；新增要重啟 daemon 或改用 /admin pair 配對。', apply: 'restart', maxLen: 500 },
  { path: 'admins', type: 'ids', group: '存取', label: '管理者', help: '可用 /admin、管理後台 Mini App 的管理權限。', apply: 'live', maxLen: 100 },
  // ---- sessions
  { path: 'defaultAgent', type: 'enum', choices: 'agents', group: '會話', label: '預設 Agent', apply: 'live' },
  { path: 'defaultCwd', type: 'path', group: '會話', label: '預設工作目錄', apply: 'live', maxLen: 1024 },
  { path: 'permissionMode', type: 'enum', values: PERMISSION_MODES, group: '會話', label: 'Claude 權限模式', help: '傳給 claude --permission-mode。', apply: 'new-sessions' },
  { path: 'extraArgs', type: 'strings', group: '會話', label: 'Claude 額外參數', apply: 'new-sessions', maxLen: 50 },
  { path: 'idleMinutes', type: 'int', min: 1, max: 7 * 24 * 60, group: '會話', label: '閒置多久停止 CLI（分鐘）', help: '只停行程，會話保留，下次訊息自動恢復。', apply: 'live' },
  // ---- display
  { path: 'streamMode', type: 'enum', values: ['auto', 'edit', 'draft', 'rich'], optional: true, group: '訊息', label: '私聊串流方式', placeholder: 'auto', apply: 'live' },
  { path: 'editIntervalMs', type: 'int', min: 300, max: 60_000, group: '訊息', label: '串流編輯間隔（毫秒）', apply: 'live' },
  { path: 'showUsageInFooter', type: 'bool', optional: true, group: '訊息', label: '回覆頁尾顯示用量', placeholder: 'true', apply: 'live' },
  { path: 'screenshot.intervalMs', type: 'int', min: 2000, max: 600_000, optional: true, group: '訊息', label: '即時截圖間隔（毫秒）', placeholder: '10000', apply: 'new-sessions' },
  // ---- groups
  { path: 'groupContext.enabled', type: 'bool', optional: true, group: '群組', label: '群組近況共享', placeholder: 'true', apply: 'live' },
  { path: 'groupContext.maxMessages', type: 'int', min: 1, max: 500, optional: true, group: '群組', label: '近況最多幾則', apply: 'live' },
  { path: 'groupContext.maxChars', type: 'int', min: 200, max: 100_000, optional: true, group: '群組', label: '近況最多幾字', apply: 'live' },
  // ---- schedules / workflows
  { path: 'timezone', type: 'timezone', optional: true, group: '定時任務', label: '時區', help: 'IANA 時區，例如 Asia/Taipei。', apply: 'restart' },
  { path: 'schedule.permissions.create', type: 'enum', values: ['allowed', 'admins'], optional: true, group: '定時任務', label: '誰能新增', placeholder: 'allowed', apply: 'restart' },
  { path: 'schedule.permissions.manage', type: 'enum', values: ['allowed', 'creator', 'admins'], optional: true, group: '定時任務', label: '誰能管理', placeholder: 'creator', apply: 'restart' },
  { path: 'workflows.enabled', type: 'bool', optional: true, group: '定時任務', label: '啟用 Workflow', placeholder: 'true', apply: 'restart' },
  { path: 'workflows.maxConcurrent', type: 'int', min: 1, max: 50, optional: true, group: '定時任務', label: 'Workflow 同時執行上限', apply: 'restart' },
  // ---- history
  { path: 'history.enabled', type: 'bool', optional: true, group: '紀錄', label: '保存訊息紀錄', placeholder: 'true', apply: 'restart' },
  { path: 'history.retentionDays', type: 'int', min: 1, max: 3650, optional: true, group: '紀錄', label: '保留天數', apply: 'restart' },
  // ---- budgets
  { path: 'budgets', type: 'json', optional: true, group: '預算', label: '每日預算（JSON）', help: '{"chatDaily":{"usd":5},"botDaily":{"tokens":2000000},"warnAt":0.8}', apply: 'live', check: budgetCheck },
  // ---- dashboard
  { path: 'dashboard.publicUrl', type: 'url', optional: true, group: '管理後台', label: '對外網址', help: '反向代理後的 https 網址；Telegram Mini App 需要 https。', apply: 'restart' },
  { path: 'dashboard.termLinkMinutes', type: 'int', min: 1, max: 1440, optional: true, group: '管理後台', label: '可寫終端連結有效分鐘', placeholder: '60', apply: 'live' },
  { path: 'dashboard.miniApp.enabled', type: 'bool', optional: true, group: '管理後台', label: 'Telegram Mini App 登入', placeholder: 'true', help: '需要 https 的對外網址。', apply: 'live' },
  { path: 'dashboard.miniApp.viewers', type: 'bool', optional: true, group: '管理後台', label: '非管理者可唯讀登入', placeholder: 'false', apply: 'live' },
  { path: 'dashboard.miniApp.maxAgeSeconds', type: 'int', min: 60, max: 86400, optional: true, group: '管理後台', label: 'initData 有效秒數', placeholder: '3600', apply: 'live' },
  // ---- monitoring (src/monitor.ts)
  { path: 'monitor.memPercent', type: 'int', min: 50, max: 100, optional: true, group: '監控', label: '記憶體告警門檻（%）', placeholder: '90', apply: 'live' },
  { path: 'monitor.loadPerCpu', type: 'number', min: 0.5, max: 64, optional: true, group: '監控', label: '負載告警門檻（每 CPU）', placeholder: '2', apply: 'live' },
  { path: 'monitor.notifyAdmins', type: 'bool', optional: true, group: '監控', label: '過載時私訊管理者', placeholder: 'false', apply: 'live' },

  // ---- per bot (bots.<name>.x)
  { path: 'bots.*.defaultAgent', type: 'enum', choices: 'agents', optional: true, group: '常用', label: '預設 Agent', apply: 'live' },
  { path: 'bots.*.defaultCwd', type: 'path', optional: true, group: '常用', label: '預設工作目錄', apply: 'live', maxLen: 1024 },
  { path: 'bots.*.description', type: 'string', optional: true, group: '常用', label: '一句話說明', help: '/bots 與 hub 名冊用。', apply: 'live', maxLen: 200 },
  { path: 'bots.*.capabilities', type: 'strings', optional: true, group: '常用', label: '能力標籤', apply: 'live', maxLen: 20 },
  { path: 'bots.*.allowedUsers', type: 'ids', optional: true, group: '權限與安全', label: '允許的使用者（覆蓋全域）', help: '留空 = 沿用全域名單。', apply: 'restart', maxLen: 500 },
  { path: 'bots.*.admins', type: 'ids', optional: true, group: '權限與安全', label: '管理者（覆蓋全域）', apply: 'live', maxLen: 100 },
  { path: 'bots.*.allowedBots', type: 'ids', optional: true, group: '權限與安全', label: '接受哪些外部 bot 的訊息', apply: 'restart', maxLen: 50 },
  { path: 'bots.*.groupCreation.privateReplyMode', type: 'enum', values: ['chat', 'topic', 'group'], optional: true, group: '會話', label: '私聊回覆模式預設', placeholder: 'chat', apply: 'live' },
  { path: 'bots.*.groupCreation.autoStart', type: 'bool', optional: true, group: '會話', label: '/g 直接開始任務', apply: 'live' },
  { path: 'bots.*.groupCreation.dir', type: 'path', optional: true, group: '會話', label: '/g 預設目錄', apply: 'live', maxLen: 1024 },
];

const extraFields: ConfigField[] = [];

/** Other packages add fields (e.g. `bots.*.mentionMode`). Paths must be unique. */
export function registerConfigFields(fields: ConfigField[]): void {
  for (const f of fields) {
    if (allFields().some((x) => x.path === f.path)) throw new Error(`config field ${f.path} is already defined`);
    extraFields.push(f);
  }
}

export function allFields(): ConfigField[] {
  return [...BASE_FIELDS, ...extraFields];
}

/** Find the field of a concrete op path; returns the bot name for per-bot paths. */
export function fieldOf(p: string): { field: ConfigField; bot?: string; rest: string } | undefined {
  const m = /^bots\.([^.]+)\.(.+)$/.exec(p);
  if (m) {
    const field = allFields().find((f) => f.path === `bots.*.${m[2]}`);
    return field ? { field, bot: m[1], rest: m[2] } : undefined;
  }
  const field = allFields().find((f) => f.path === p && !f.path.startsWith('bots.*.'));
  return field ? { field, rest: p } : undefined;
}

function agentIds(raw: Record<string, any>): string[] {
  return [...new Set([...Object.keys(BUILTIN_AGENTS), ...Object.keys(raw.agents && typeof raw.agents === 'object' ? raw.agents : {})])];
}

/** Normalise and validate one value; throws ConfigValidationError (zh-TW). */
export function normalizeValue(field: ConfigField, value: unknown, raw: Record<string, any>, p = field.path): unknown {
  const bad = (msg: string): never => {
    throw new ConfigValidationError(`${field.label}：${msg}`, p);
  };
  let v: unknown;
  switch (field.type) {
    case 'string':
    case 'path': {
      if (typeof value !== 'string') bad('要是文字');
      const s = (value as string).trim();
      if (!s) bad('不能是空的（要沿用預設請清除這個欄位）');
      if (/[\u0000-\u001f\u007f]/.test(s)) bad('不能有控制字元');
      if (field.maxLen && s.length > field.maxLen) bad(`最多 ${field.maxLen} 個字`);
      if (field.type === 'path' && !(s === '~' || s.startsWith('~/') || path.isAbsolute(s))) bad('要是絕對路徑或 ~ 開頭');
      v = s;
      break;
    }
    case 'url': {
      if (typeof value !== 'string') bad('要是網址');
      let u: URL;
      try {
        u = new URL((value as string).trim());
      } catch {
        return bad('不是合法的網址');
      }
      if (u.protocol !== 'https:' && u.protocol !== 'http:') bad('只接受 http / https');
      if (u.username || u.password || u.search || u.hash) bad('不能帶帳密、查詢字串或 #');
      v = u.toString().replace(/\/+$/, '');
      break;
    }
    case 'timezone': {
      if (typeof value !== 'string' || !value.trim()) bad('要是 IANA 時區');
      try {
        new Intl.DateTimeFormat('en-US', { timeZone: (value as string).trim() });
      } catch {
        bad('不認得這個時區');
      }
      v = (value as string).trim();
      break;
    }
    case 'int':
    case 'number': {
      const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
      if (typeof n !== 'number' || !Number.isFinite(n)) bad('要是數字');
      if (field.type === 'int' && !Number.isInteger(n)) bad('要是整數');
      if (field.min !== undefined && (n as number) < field.min) bad(`最小 ${field.min}`);
      if (field.max !== undefined && (n as number) > field.max) bad(`最大 ${field.max}`);
      v = n;
      break;
    }
    case 'bool':
      if (typeof value !== 'boolean') bad('要是 true / false');
      v = value;
      break;
    case 'enum': {
      const allowed = field.choices === 'agents' ? agentIds(raw) : field.values ?? [];
      if (typeof value !== 'string' || !allowed.includes(value)) bad(`只能是 ${allowed.slice(0, 20).join(' / ')}`);
      v = value;
      break;
    }
    case 'ids': {
      const list = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[\s,，]+/).filter(Boolean) : bad('要是 user id 清單');
      const out: number[] = [];
      for (const x of list as unknown[]) {
        const n = typeof x === 'string' ? Number(x.trim()) : x;
        if (typeof n !== 'number' || !Number.isSafeInteger(n) || n <= 0) bad(`「${String(x)}」不是 Telegram user id`);
        if (!out.includes(n as number)) out.push(n as number);
      }
      if (field.maxLen && out.length > field.maxLen) bad(`最多 ${field.maxLen} 個`);
      v = out;
      break;
    }
    case 'strings': {
      const list = Array.isArray(value) ? value : bad('要是文字清單');
      const out: string[] = [];
      for (const x of list as unknown[]) {
        if (typeof x !== 'string' || /[\u0000-\u001f\u007f]/.test(x) || x.length > 500) bad('每一項要是 500 字以內、沒有控制字元的文字');
        out.push(x as string);
      }
      if (field.maxLen && out.length > field.maxLen) bad(`最多 ${field.maxLen} 項`);
      v = out;
      break;
    }
    case 'json':
      if (value === null || typeof value !== 'object') bad('要是 JSON 物件');
      if (JSON.stringify(value).length > 64 * 1024) bad('太大');
      v = JSON.parse(JSON.stringify(value));
      break;
  }
  const extra = field.check?.(v, raw);
  if (extra) bad(extra);
  return v;
}

function getIn(obj: Record<string, any>, keys: string[]): unknown {
  let o: any = obj;
  for (const k of keys) {
    if (!o || typeof o !== 'object') return undefined;
    o = o[k];
  }
  return o;
}

function setIn(obj: Record<string, any>, keys: string[], value: unknown): void {
  let o = obj;
  for (const k of keys.slice(0, -1)) {
    if (!o[k] || typeof o[k] !== 'object' || Array.isArray(o[k])) o[k] = {};
    o = o[k];
  }
  o[keys[keys.length - 1]] = value;
}

function unsetIn(obj: Record<string, any>, keys: string[]): void {
  const parents: Record<string, any>[] = [];
  let o: any = obj;
  for (const k of keys.slice(0, -1)) {
    if (!o || typeof o !== 'object') return;
    parents.push(o);
    o = o[k];
  }
  if (!o || typeof o !== 'object') return;
  delete o[keys[keys.length - 1]];
  // Drop objects left empty (keeps config.json tidy).
  for (let i = parents.length - 1; i >= 0; i--) {
    const child = parents[i][keys[i]];
    if (child && typeof child === 'object' && !Array.isArray(child) && !Object.keys(child).length) delete parents[i][keys[i]];
  }
}

/** The bots array as written, creating the implicit single bot ("main") when a per-bot field is set. */
function rawBot(raw: Record<string, any>, name: string, create: boolean): Record<string, any> | undefined {
  if (!BOT_NAME_RE.test(name)) throw new ConfigValidationError(`bot 名稱「${name}」不合法`);
  if (!Array.isArray(raw.bots) || !raw.bots.length) {
    if (!create || name !== 'main') return undefined;
    raw.bots = [{ name: 'main' }];
  }
  return raw.bots.find((b: any) => b && String(b.name ?? '').toLowerCase() === name);
}

export function configRev(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);
}

/** Pure: apply ops to a raw config object (mutated). Returns the concrete paths changed. */
export function applyOps(raw: Record<string, any>, ops: PatchOp[]): { changed: string[]; fields: ConfigField[]; bots: string[] } {
  if (!Array.isArray(ops) || !ops.length) throw new ConfigValidationError('沒有要修改的欄位');
  if (ops.length > 100) throw new ConfigValidationError('一次最多改 100 個欄位');
  const changed: string[] = [];
  const fields: ConfigField[] = [];
  const bots = new Set<string>();
  for (const op of ops) {
    if (!op || typeof op.path !== 'string') throw new ConfigValidationError('每個修改都要有 path');
    const hit = fieldOf(op.path);
    if (!hit) throw new ConfigValidationError(`不能從這裡修改「${op.path}」`, op.path);
    const keys = hit.rest.split('.');
    let target: Record<string, any> = raw;
    if (hit.bot !== undefined) {
      const b = rawBot(raw, hit.bot, !op.unset);
      if (!b) {
        if (op.unset) continue;
        throw new ConfigValidationError(`config.json 沒有 bot「${hit.bot}」`, op.path);
      }
      target = b;
      bots.add(hit.bot);
    }
    if (op.unset) {
      if (!hit.field.optional) throw new ConfigValidationError(`${hit.field.label}：這個欄位不能清除`, op.path);
      if (getIn(target, keys) === undefined) continue;
      unsetIn(target, keys);
    } else {
      const v = normalizeValue(hit.field, op.value, raw, op.path);
      if (JSON.stringify(getIn(target, keys)) === JSON.stringify(v)) continue;
      setIn(target, keys, v);
    }
    changed.push(op.path);
    fields.push(hit.field);
  }
  return { changed, fields, bots: [...bots] };
}

/** Whole-config rules that single fields cannot check. */
export function crossCheck(raw: Record<string, any>): void {
  const agents = agentIds(raw);
  if (raw.defaultAgent !== undefined && !agents.includes(raw.defaultAgent)) throw new ConfigValidationError(`預設 Agent「${raw.defaultAgent}」不存在`, 'defaultAgent');
  if (raw.bots !== undefined) {
    if (!Array.isArray(raw.bots)) throw new ConfigValidationError('bots 要是陣列', 'bots');
    const seen = new Set<string>();
    for (const b of raw.bots) {
      const n = String(b?.name ?? '').toLowerCase();
      if (!BOT_NAME_RE.test(n)) throw new ConfigValidationError(`bot 名稱「${b?.name}」不合法`, 'bots');
      if (seen.has(n)) throw new ConfigValidationError(`bot 名稱「${n}」重複`, 'bots');
      seen.add(n);
    }
  }
  // Never lock everyone out: a non-empty allow-list needs at least one admin.
  const admins = Array.isArray(raw.admins) ? raw.admins : [];
  const allowed = Array.isArray(raw.allowedUsers) ? raw.allowedUsers : [];
  if (allowed.length && !admins.length) throw new ConfigValidationError('至少要保留一位管理者', 'admins');
  const pub = raw.dashboard?.publicUrl;
  if (raw.dashboard?.miniApp?.enabled === true && pub && !String(pub).startsWith('https://')) {
    throw new ConfigValidationError('Telegram Mini App 需要 https 的對外網址', 'dashboard.miniApp.enabled');
  }
}

function writeAtomic(file: string, data: string): void {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
  try {
    fs.writeSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

export function readRawConfig(file = paths.config): { raw: Record<string, any>; rev: string } {
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e: any) {
    if (e?.code !== 'ENOENT') throw e;
  }
  let raw: Record<string, any> = {};
  if (text.trim()) {
    try {
      raw = JSON.parse(text);
    } catch (e: any) {
      throw new ConfigValidationError(`config.json 不是合法的 JSON：${e?.message || e}`, undefined, 409);
    }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ConfigValidationError('config.json 最外層要是物件', undefined, 409);
  return { raw, rev: configRev(text) };
}

/** Replace array contents in place, so code holding the array sees the change. */
function replaceArray(target: unknown[], next: unknown[]): void {
  target.splice(0, target.length, ...next);
}

/** Apply the changed live fields from the written raw config to the running Config (in place). */
export function applyLive(live: Partial<Config> & Record<string, any>, raw: Record<string, any>, changed: string[]): void {
  for (const p of changed) {
    const hit = fieldOf(p);
    if (!hit || hit.field.apply === 'restart') continue;
    const keys = hit.rest.split('.');
    let src: Record<string, any> = raw;
    let dst: Record<string, any> = live;
    if (hit.bot !== undefined) {
      src = (raw.bots ?? []).find((b: any) => String(b?.name ?? '').toLowerCase() === hit.bot) ?? {};
      if (!Array.isArray(live.bots)) live.bots = [];
      let d = live.bots.find((b: any) => String(b?.name ?? '').toLowerCase() === hit.bot);
      if (!d) live.bots.push((d = { name: hit.bot }));
      dst = d as Record<string, any>;
    }
    const v = getIn(src, keys);
    const cur = getIn(dst, keys);
    if (Array.isArray(cur) && Array.isArray(v)) replaceArray(cur, v);
    else if (v === undefined) unsetIn(dst, keys);
    else setIn(dst, keys, JSON.parse(JSON.stringify(v)));
  }
}

export interface ApplyPatchOptions {
  /** Running config to update in place (live fields). */
  live?: Partial<Config> & Record<string, any>;
  /** Who did it (audit). */
  by?: string;
  file?: string;
}

/** Validate, write atomically, audit, apply live and signal. Throws ConfigValidationError. */
export function applyConfigPatch(req: PatchRequest, opts: ApplyPatchOptions = {}): PatchResult {
  const file = opts.file ?? paths.config;
  if (!opts.file) ensureHome();
  const { raw, rev } = readRawConfig(file);
  if (req.rev !== undefined && req.rev !== rev) throw new ConfigValidationError('config.json 已被其他地方修改，請重新載入後再存', undefined, 409);
  const before = JSON.parse(JSON.stringify(raw));
  const { changed, fields, bots } = applyOps(raw, req.ops);
  if (!changed.length) return { rev, changed: [], live: [], newSessions: [], restart: [] };
  crossCheck(raw);
  const text = JSON.stringify(raw, null, 2) + '\n';
  writeAtomic(file, text);
  audit('config.patch', { paths: changed.join(','), by: opts.by });
  const byMode = (m: ApplyMode) => changed.filter((_, i) => fields[i].apply === m);
  if (opts.live) applyLive(opts.live, raw, changed.filter((_, i) => fields[i].apply !== 'restart'));
  // Removed users lose access now (tg.ts listens); admin lists refresh the bots' command menus.
  for (const p of changed) {
    const hit = fieldOf(p)!;
    if (hit.rest === 'allowedUsers') {
      const prev: number[] = (hit.bot ? (before.bots ?? []).find((b: any) => String(b?.name).toLowerCase() === hit.bot)?.allowedUsers : before.allowedUsers) ?? [];
      const next: number[] = (hit.bot ? (raw.bots ?? []).find((b: any) => String(b?.name).toLowerCase() === hit.bot)?.allowedUsers : raw.allowedUsers) ?? [];
      for (const uid of prev) if (!next.includes(uid)) accessEvents.emit('revoke', uid);
    }
    if (hit.rest === 'admins') accessEvents.emit('admins');
  }
  configEvents.emit('change', { paths: changed, bots, by: opts.by } satisfies ConfigChangeEvent);
  return { rev: configRev(text), changed, live: byMode('live'), newSessions: byMode('new-sessions'), restart: byMode('restart') };
}

/** Schema for the UI: fields plus dynamic enum choices. */
export function configSchema(raw: Record<string, any>): { fields: (Omit<ConfigField, 'check' | 'choices'> & { values?: string[] })[] } {
  return {
    fields: allFields().map(({ check: _c, choices, ...f }) => ({ ...f, ...(choices === 'agents' ? { values: agentIds(raw) } : {}) })),
  };
}

/** Current values of every schema field (global and per bot) from a raw config. Values are not secrets. */
export function configValues(raw: Record<string, any>): { global: Record<string, unknown>; bots: Record<string, Record<string, unknown>> } {
  const global: Record<string, unknown> = {};
  const bots: Record<string, Record<string, unknown>> = {};
  const list: any[] = Array.isArray(raw.bots) && raw.bots.length ? raw.bots : [{ name: 'main' }];
  for (const b of list) bots[String(b?.name ?? '').toLowerCase()] = {};
  for (const f of allFields()) {
    if (f.path.startsWith('bots.*.')) {
      const rest = f.path.slice('bots.*.'.length).split('.');
      for (const b of list) {
        const v = getIn(b, rest);
        if (v !== undefined) bots[String(b?.name ?? '').toLowerCase()][f.path.slice('bots.*.'.length)] = v;
      }
    } else {
      const v = getIn(raw, f.path.split('.'));
      if (v !== undefined) global[f.path] = v;
    }
  }
  return { global, bots };
}
