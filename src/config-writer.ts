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
import { hasKey, SUPPORTED_LOCALES, t, tDyn } from './i18n/index.js';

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
  /**
   * Decides who has power over the bots or the host. Only the token login may change it: with a
   * Telegram login the admin of a single bot could make themselves an admin of everything.
   */
  owner?: boolean;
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
    if (!x || typeof x !== 'object' || Array.isArray(x)) return t('dashboard.config.err.budgetShape', { where });
    for (const [k, n] of Object.entries(x)) {
      if (k !== 'usd' && k !== 'tokens') return t('dashboard.config.err.budgetKeys', { where });
      if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return t('dashboard.config.err.budgetNumber', { where: `${where}.${k}` });
    }
  };
  if (!v || typeof v !== 'object' || Array.isArray(v)) return t('dashboard.config.err.object');
  const b = v as Record<string, any>;
  for (const k of Object.keys(b)) if (!['chatDaily', 'botDaily', 'chats', 'bots', 'warnAt'].includes(k)) return t('dashboard.config.err.unknownKey', { key: k });
  for (const k of ['chatDaily', 'botDaily']) {
    const e = lim(b[k], k);
    if (e) return e;
  }
  for (const k of ['chats', 'bots']) {
    if (b[k] === undefined) continue;
    if (!b[k] || typeof b[k] !== 'object' || Array.isArray(b[k])) return t('dashboard.config.err.keyObject', { key: k });
    for (const [id, x] of Object.entries(b[k])) {
      const e = lim(x, `${k}.${id}`);
      if (e) return e;
    }
  }
  if (b.warnAt !== undefined && (typeof b.warnAt !== 'number' || b.warnAt <= 0 || b.warnAt >= 1)) return t('dashboard.config.err.warnAt');
}

const LOCALE_SETTINGS: string[] = [...SUPPORTED_LOCALES, 'auto'];

/** Settings page groups; the id is stable, the name follows the request's locale. */
export type ConfigGroupId = 'access' | 'sessions' | 'messages' | 'groups' | 'schedules' | 'history' | 'budgets' | 'dashboard' | 'monitoring' | 'features' | 'common' | 'security';

export function configGroupName(id: ConfigGroupId): string {
  return tDyn(`dashboard.config.group.${id}`);
}

/** A field whose group / label / help come from the dashboard catalog (`dashboard.config.{group,label,help}.*`). */
export type FieldDef = Omit<ConfigField, 'group' | 'label' | 'help'> & { group: ConfigGroupId };

/**
 * Turn a FieldDef into a ConfigField whose group, label and help are getters, so they are read
 * in the locale of whoever reads them (a dashboard request, an error message), not at import time.
 */
export function localizedField(def: FieldDef): ConfigField {
  const { group, ...rest } = def;
  const helpKey = `dashboard.config.help.${def.path}`;
  return Object.defineProperties({ ...rest } as ConfigField, {
    group: { get: () => configGroupName(group), enumerable: true, configurable: true },
    label: { get: () => tDyn(`dashboard.config.label.${def.path}`, undefined, def.path), enumerable: true, configurable: true },
    ...(hasKey(helpKey) ? { help: { get: () => t(helpKey), enumerable: true, configurable: true } } : {}),
  });
}

/** Built-in field schema (global settings + per-bot config). Order = UI order. */
export const BASE_FIELDS: ConfigField[] = (
  [
  // ---- access
  { path: 'allowedUsers', owner: true, type: 'ids', group: 'access', apply: 'restart', maxLen: 500 },
  { path: 'admins', owner: true, type: 'ids', group: 'access', apply: 'live', maxLen: 100 },
  // ---- sessions
  { path: 'defaultAgent', type: 'enum', choices: 'agents', group: 'sessions', apply: 'live' },
  { path: 'defaultCwd', type: 'path', group: 'sessions', apply: 'live', maxLen: 1024 },
  { path: 'permissionMode', owner: true, type: 'enum', values: PERMISSION_MODES, group: 'sessions', apply: 'new-sessions' },
  { path: 'extraArgs', owner: true, type: 'strings', group: 'sessions', apply: 'new-sessions', maxLen: 50 },
  { path: 'idleMinutes', type: 'int', min: 1, max: 7 * 24 * 60, group: 'sessions', apply: 'live' },
  // ---- display
  { path: 'streamMode', type: 'enum', values: ['auto', 'edit', 'draft', 'rich'], optional: true, group: 'messages', placeholder: 'auto', apply: 'live' },
  { path: 'editIntervalMs', type: 'int', min: 300, max: 60_000, group: 'messages', apply: 'live' },
  { path: 'showUsageInFooter', type: 'bool', optional: true, group: 'messages', placeholder: 'true', apply: 'live' },
  { path: 'cotEnabled', type: 'bool', optional: true, group: 'messages', placeholder: 'true', apply: 'new-sessions' },
  { path: 'turnReminder', type: 'bool', optional: true, group: 'messages', placeholder: 'false', apply: 'live' },
  { path: 'screenshot.intervalMs', type: 'int', min: 2000, max: 600_000, optional: true, group: 'messages', placeholder: '10000', apply: 'new-sessions' },
  // ---- groups
  { path: 'groupContext.enabled', type: 'bool', optional: true, group: 'groups', placeholder: 'true', apply: 'live' },
  { path: 'groupContext.maxMessages', type: 'int', min: 1, max: 500, optional: true, group: 'groups', apply: 'live' },
  { path: 'groupContext.maxChars', type: 'int', min: 200, max: 100_000, optional: true, group: 'groups', apply: 'live' },
  // ---- schedules / workflows
  { path: 'timezone', type: 'timezone', optional: true, group: 'schedules', apply: 'restart' },
  { path: 'schedule.permissions.create', owner: true, type: 'enum', values: ['allowed', 'admins'], optional: true, group: 'schedules', placeholder: 'allowed', apply: 'restart' },
  { path: 'schedule.permissions.manage', owner: true, type: 'enum', values: ['allowed', 'creator', 'admins'], optional: true, group: 'schedules', placeholder: 'creator', apply: 'restart' },
  { path: 'workflows.enabled', type: 'bool', optional: true, group: 'schedules', placeholder: 'true', apply: 'restart' },
  { path: 'workflows.maxConcurrent', type: 'int', min: 1, max: 50, optional: true, group: 'schedules', apply: 'restart' },
  // ---- history
  { path: 'history.enabled', type: 'bool', optional: true, group: 'history', placeholder: 'true', apply: 'restart' },
  { path: 'history.retentionDays', type: 'int', min: 1, max: 3650, optional: true, group: 'history', apply: 'restart' },
  // ---- budgets
  { path: 'budgets', type: 'json', optional: true, group: 'budgets', apply: 'live', check: budgetCheck },
  // ---- dashboard
  { path: 'dashboard.publicUrl', owner: true, type: 'url', optional: true, group: 'dashboard', apply: 'live' },
  { path: 'dashboard.termLinkMinutes', owner: true, type: 'int', min: 1, max: 1440, optional: true, group: 'dashboard', placeholder: '60', apply: 'live' },
  { path: 'dashboard.miniApp.enabled', owner: true, type: 'bool', optional: true, group: 'dashboard', placeholder: 'true', apply: 'live' },
  { path: 'dashboard.miniApp.viewers', owner: true, type: 'bool', optional: true, group: 'dashboard', placeholder: 'false', apply: 'live' },
  { path: 'dashboard.miniApp.maxAgeSeconds', owner: true, type: 'int', min: 60, max: 86400, optional: true, group: 'dashboard', placeholder: '3600', apply: 'live' },
  // ---- monitoring (src/monitor.ts)
  { path: 'steward.enabled', owner: true, type: 'bool', optional: true, group: 'features', placeholder: 'false', apply: 'live' },
  { path: 'steward.chatId', owner: true, type: 'int', optional: true, group: 'features', apply: 'live' },
  { path: 'steward.bot', owner: true, type: 'string', optional: true, group: 'features', apply: 'live', maxLen: 32 },

  { path: 'monitor.memPercent', type: 'int', min: 50, max: 100, optional: true, group: 'monitoring', placeholder: '90', apply: 'live' },
  { path: 'monitor.loadPerCpu', type: 'number', min: 0.5, max: 64, optional: true, group: 'monitoring', placeholder: '2', apply: 'live' },
  { path: 'monitor.notifyAdmins', type: 'bool', optional: true, group: 'monitoring', placeholder: 'false', apply: 'live' },
  // ---- language (src/i18n/)
  { path: 'locale', type: 'enum', values: LOCALE_SETTINGS, optional: true, group: 'messages', apply: 'live' },

  // ---- per bot (bots.<name>.x)
  { path: 'bots.*.defaultAgent', type: 'enum', choices: 'agents', optional: true, group: 'common', apply: 'live' },
  { path: 'bots.*.defaultCwd', type: 'path', optional: true, group: 'common', apply: 'live', maxLen: 1024 },
  { path: 'bots.*.description', type: 'string', optional: true, group: 'common', apply: 'live', maxLen: 200 },
  { path: 'bots.*.capabilities', type: 'strings', optional: true, group: 'common', apply: 'live', maxLen: 20 },
  { path: 'bots.*.allowedUsers', owner: true, type: 'ids', optional: true, group: 'security', apply: 'restart', maxLen: 500 },
  { path: 'bots.*.admins', owner: true, type: 'ids', optional: true, group: 'security', apply: 'live', maxLen: 100 },
  { path: 'bots.*.allowedBots', owner: true, type: 'ids', optional: true, group: 'security', apply: 'restart', maxLen: 50 },
  { path: 'bots.*.groupCreation.privateReplyMode', type: 'enum', values: ['chat', 'topic', 'group'], optional: true, group: 'sessions', placeholder: 'chat', apply: 'live' },
  { path: 'bots.*.groupCreation.autoStart', type: 'bool', optional: true, group: 'sessions', apply: 'live' },
  { path: 'bots.*.groupCreation.dir', type: 'path', optional: true, group: 'sessions', apply: 'live', maxLen: 1024 },
  { path: 'bots.*.locale', type: 'enum', values: LOCALE_SETTINGS, optional: true, group: 'common', apply: 'live' },
] satisfies FieldDef[]
).map(localizedField);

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
    throw new ConfigValidationError(t('dashboard.config.err.field', { label: field.label, msg }), p);
  };
  let v: unknown;
  switch (field.type) {
    case 'string':
    case 'path': {
      if (typeof value !== 'string') bad(t('dashboard.config.err.text'));
      const s = (value as string).trim();
      if (!s) bad(t('dashboard.config.err.empty'));
      if (/[\u0000-\u001f\u007f]/.test(s)) bad(t('dashboard.config.err.control'));
      if (field.maxLen && s.length > field.maxLen) bad(t('dashboard.config.err.maxChars', { n: field.maxLen }));
      if (field.type === 'path' && !(s === '~' || s.startsWith('~/') || path.isAbsolute(s))) bad(t('dashboard.config.err.path'));
      v = s;
      break;
    }
    case 'url': {
      if (typeof value !== 'string') bad(t('dashboard.config.err.url'));
      let u: URL;
      try {
        u = new URL((value as string).trim());
      } catch {
        return bad(t('dashboard.config.err.badUrl'));
      }
      if (u.protocol !== 'https:' && u.protocol !== 'http:') bad(t('dashboard.config.err.httpOnly'));
      if (u.username || u.password || u.search || u.hash) bad(t('dashboard.config.err.urlParts'));
      v = u.toString().replace(/\/+$/, '');
      break;
    }
    case 'timezone': {
      if (typeof value !== 'string' || !value.trim()) bad(t('dashboard.config.err.tz'));
      try {
        new Intl.DateTimeFormat('en-US', { timeZone: (value as string).trim() });
      } catch {
        bad(t('dashboard.config.err.badTz'));
      }
      v = (value as string).trim();
      break;
    }
    case 'int':
    case 'number': {
      const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
      if (typeof n !== 'number' || !Number.isFinite(n)) bad(t('dashboard.config.err.number'));
      if (field.type === 'int' && !Number.isInteger(n)) bad(t('dashboard.config.err.int'));
      if (field.min !== undefined && (n as number) < field.min) bad(t('dashboard.config.err.min', { n: field.min }));
      if (field.max !== undefined && (n as number) > field.max) bad(t('dashboard.config.err.max', { n: field.max }));
      v = n;
      break;
    }
    case 'bool':
      if (typeof value !== 'boolean') bad(t('dashboard.config.err.bool'));
      v = value;
      break;
    case 'enum': {
      const allowed = field.choices === 'agents' ? agentIds(raw) : field.values ?? [];
      if (typeof value !== 'string' || !allowed.includes(value)) bad(t('dashboard.config.err.enum', { values: allowed.slice(0, 20).join(' / ') }));
      v = value;
      break;
    }
    case 'ids': {
      const list = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/[\s,，]+/).filter(Boolean) : bad(t('dashboard.config.err.ids'));
      const out: number[] = [];
      for (const x of list as unknown[]) {
        const n = typeof x === 'string' ? Number(x.trim()) : x;
        if (typeof n !== 'number' || !Number.isSafeInteger(n) || n <= 0) bad(t('dashboard.config.err.badId', { value: String(x) }));
        if (!out.includes(n as number)) out.push(n as number);
      }
      if (field.maxLen && out.length > field.maxLen) bad(t('dashboard.config.err.maxIds', { n: field.maxLen }));
      v = out;
      break;
    }
    case 'strings': {
      const list = Array.isArray(value) ? value : bad(t('dashboard.config.err.strings'));
      const out: string[] = [];
      for (const x of list as unknown[]) {
        if (typeof x !== 'string' || /[\u0000-\u001f\u007f]/.test(x) || x.length > 500) bad(t('dashboard.config.err.stringItem'));
        out.push(x as string);
      }
      if (field.maxLen && out.length > field.maxLen) bad(t('dashboard.config.err.maxItems', { n: field.maxLen }));
      v = out;
      break;
    }
    case 'json':
      if (value === null || typeof value !== 'object') bad(t('dashboard.config.err.json'));
      if (JSON.stringify(value).length > 64 * 1024) bad(t('dashboard.config.err.tooLarge'));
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
  if (!BOT_NAME_RE.test(name)) throw new ConfigValidationError(t('dashboard.config.err.botName', { name }));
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
  if (!Array.isArray(ops) || !ops.length) throw new ConfigValidationError(t('dashboard.config.err.noOps'));
  if (ops.length > 100) throw new ConfigValidationError(t('dashboard.config.err.tooManyOps'));
  const changed: string[] = [];
  const fields: ConfigField[] = [];
  const bots = new Set<string>();
  for (const op of ops) {
    if (!op || typeof op.path !== 'string') throw new ConfigValidationError(t('dashboard.config.err.opPath'));
    const hit = fieldOf(op.path);
    if (!hit) throw new ConfigValidationError(t('dashboard.config.err.notEditable', { path: op.path }), op.path);
    const keys = hit.rest.split('.');
    let target: Record<string, any> = raw;
    if (hit.bot !== undefined) {
      const b = rawBot(raw, hit.bot, !op.unset);
      if (!b) {
        if (op.unset) continue;
        throw new ConfigValidationError(t('dashboard.config.err.noBot', { bot: hit.bot }), op.path);
      }
      target = b;
      bots.add(hit.bot);
    }
    if (op.unset) {
      if (!hit.field.optional) throw new ConfigValidationError(t('dashboard.config.err.field', { label: hit.field.label, msg: t('dashboard.config.err.notClearable') }), op.path);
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
  if (raw.defaultAgent !== undefined && !agents.includes(raw.defaultAgent)) throw new ConfigValidationError(t('dashboard.config.err.noAgent', { agent: raw.defaultAgent }), 'defaultAgent');
  if (raw.bots !== undefined) {
    if (!Array.isArray(raw.bots)) throw new ConfigValidationError(t('dashboard.config.err.botsArray'), 'bots');
    const seen = new Set<string>();
    for (const b of raw.bots) {
      const n = String(b?.name ?? '').toLowerCase();
      if (!BOT_NAME_RE.test(n)) throw new ConfigValidationError(t('dashboard.config.err.botName', { name: b?.name }), 'bots');
      if (seen.has(n)) throw new ConfigValidationError(t('dashboard.config.err.botDup', { name: n }), 'bots');
      seen.add(n);
    }
  }
  // Never lock everyone out: a non-empty allow-list needs at least one admin.
  const admins = Array.isArray(raw.admins) ? raw.admins : [];
  const allowed = Array.isArray(raw.allowedUsers) ? raw.allowedUsers : [];
  if (allowed.length && !admins.length) throw new ConfigValidationError(t('dashboard.config.err.needAdmin'), 'admins');
  const pub = raw.dashboard?.publicUrl;
  if (raw.dashboard?.miniApp?.enabled === true && pub && !String(pub).startsWith('https://')) {
    throw new ConfigValidationError(t('dashboard.config.err.miniAppHttps'), 'dashboard.miniApp.enabled');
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
      throw new ConfigValidationError(t('dashboard.config.err.badJson', { error: e?.message || e }), undefined, 409);
    }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new ConfigValidationError(t('dashboard.config.err.topLevel'), undefined, 409);
  return { raw, rev: configRev(text) };
}

/** Change config.json outside the field schema (agents): read, `edit`, check the whole, write atomically. `dry` only reads. */
export function updateRawConfig(edit: (raw: Record<string, any>) => void, file = paths.config, dry = false): void {
  const { raw } = readRawConfig(file);
  edit(raw);
  if (dry) return;
  crossCheck(raw);
  writeAtomic(file, JSON.stringify(raw, null, 2) + '\n');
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
  if (req.rev !== undefined && req.rev !== rev) throw new ConfigValidationError(t('dashboard.config.err.conflict'), undefined, 409);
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
      // The whole new list, in place: only taking people out could leave it empty, and an empty list means the global one.
      const live = hit.bot ? (opts.live?.bots as any[] | undefined)?.find((b) => String(b?.name).toLowerCase() === hit.bot)?.allowedUsers : opts.live?.allowedUsers;
      live?.splice(0, live.length, ...next.map(Number));
      for (const uid of prev) {
        if (!next.includes(uid)) accessEvents.emit('revoke', uid);
      }
    }
    if (hit.rest === 'admins') accessEvents.emit('admins');
  }
  configEvents.emit('change', { paths: changed, bots, by: opts.by } satisfies ConfigChangeEvent);
  // Listeners may have written the file as well (a removed admin loses the host terminal).
  return { rev: readRawConfig(file).rev, changed, live: byMode('live'), newSessions: byMode('new-sessions'), restart: byMode('restart') };
}

/** Paths of `ops` that need the token login. */
export function ownerPaths(ops: unknown): string[] {
  return (Array.isArray(ops) ? ops : []).map((o) => String(o?.path)).filter((p) => fieldOf(p)?.field.owner);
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
