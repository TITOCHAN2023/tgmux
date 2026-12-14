/**
 * Real-group backend: the user's own Telegram account (MTProto via gramjs, package `telegram`)
 * creates a megagroup, adds this daemon's bots and makes them admins. Opt-in: needs
 * `tgmux group login`. The account session string is stored only encrypted in the secret store
 * (src/secrets.ts) and is never logged or sent anywhere but Telegram.
 *
 * gramjs is an optional dependency and is loaded lazily, so the daemon runs without it.
 */
import type { SecretStore } from '../secrets.js';
import { t } from '../i18n/index.js';
import type { GroupConfig } from './types.js';

export const USER_SESSION_SECRET = 'tg-user-session';

export interface UserSession {
  apiId: number;
  apiHash: string;
  /** gramjs StringSession: full account access. Never print it. */
  session: string;
  userId?: string;
  username?: string;
  savedAt: string;
}

export function loadUserSession(store: SecretStore): UserSession | undefined {
  const raw = store.get(USER_SESSION_SECRET);
  if (!raw) return undefined;
  try {
    const s = JSON.parse(raw) as UserSession;
    return s && typeof s.session === 'string' && Number.isInteger(s.apiId) && typeof s.apiHash === 'string' ? s : undefined;
  } catch {
    return undefined;
  }
}

export function hasUserSession(store: SecretStore): boolean {
  return store.has(USER_SESSION_SECRET);
}

export function saveUserSession(store: SecretStore, s: UserSession): void {
  store.set(USER_SESSION_SECRET, JSON.stringify(s));
}

/** The pieces of gramjs we use (tests pass a fake with the same shape). */
export interface GramModule {
  TelegramClient: new (session: unknown, apiId: number, apiHash: string, opts: Record<string, unknown>) => GramClient;
  StringSession: new (s: string) => unknown;
  Api: any;
  Logger?: new (level: string) => unknown;
  /** teleproto: `useWSS` became `transport: new WebSocketTransport()`. */
  WebSocketTransport?: new () => unknown;
  /** Which package was loaded (teleproto / telegram). */
  name?: string;
}

export interface GramClient {
  connect(): Promise<unknown>;
  disconnect(): Promise<unknown>;
  destroy?(): Promise<unknown>;
  invoke(req: unknown): Promise<any>;
  start(p: Record<string, unknown>): Promise<unknown>;
  checkAuthorization(): Promise<boolean>;
  getMe(): Promise<any>;
  getInputEntity(ref: string): Promise<unknown>;
  session: { save(): unknown };
}

let gramCache: Promise<GramModule> | undefined;

/**
 * Lazily import the MTProto library: `teleproto` (the maintained gramjs fork) first, then gramjs
 * (`telegram`, archived upstream). teleproto keeps the gramjs API we use (TelegramClient, Api,
 * StringSession, Logger, invoke of channels.* / messages.*) and reads gramjs session strings, so an
 * existing `tgmux group login` keeps working after switching. Neither is a dependency: install one.
 */
export function loadGram(): Promise<GramModule> {
  return (gramCache ??= (async () => {
    let lastErr: unknown;
    for (const name of ['teleproto', 'telegram']) {
      try {
        const mod: any = await import(name);
        const m = mod.default?.TelegramClient ? mod.default : mod;
        const StringSession = m.sessions?.StringSession ?? (await import(`${name}/sessions/index.js`)).StringSession;
        if (!m.TelegramClient || !m.Api || !StringSession) throw new Error(`${name}: unexpected module shape`);
        return { TelegramClient: m.TelegramClient, Api: m.Api, Logger: m.Logger, StringSession, WebSocketTransport: m.WebSocketTransport, name };
      } catch (e) {
        lastErr = e;
      }
    }
    gramCache = undefined;
    throw new MtprotoUnavailable(t('automation.group.mt.noGramjs', { error: String((lastErr as Error)?.message ?? lastErr) }));
  })());
}

export class MtprotoUnavailable extends Error {}
export class MtprotoError extends Error {}

function clientOptions(mod: GramModule, cfg?: GroupConfig['mtproto']): Record<string, unknown> {
  return {
    connectionRetries: 3,
    // Longer flood waits surface as errors instead of silently stalling /g.
    floodSleepThreshold: 10,
    ...(cfg?.useWSS ? (mod.WebSocketTransport ? { transport: new mod.WebSocketTransport() } : { useWSS: true }) : {}),
    ...(cfg?.proxy ? { proxy: cfg.proxy } : {}),
    ...(mod.Logger ? { baseLogger: new mod.Logger('error') } : {}),
    deviceModel: 'tgmux',
    appVersion: 'tgmux',
  };
}

/** Turn gramjs errors into a short user-facing message; never includes the session. */
export function describeMtprotoError(e: any): string {
  const msg = String(e?.errorMessage || e?.message || e);
  const secs = Number(e?.seconds);
  if (/FLOOD_WAIT|FloodWait/i.test(msg) || (Number.isFinite(secs) && secs > 0)) return Number.isFinite(secs) ? t('automation.group.mt.floodSecs', { n: secs }) : t('automation.group.mt.flood');
  if (/AUTH_KEY_UNREGISTERED|SESSION_REVOKED|USER_DEACTIVATED|AUTH_KEY_DUPLICATED/i.test(msg)) return t('automation.group.mt.sessionGone');
  if (/CHANNELS_TOO_MUCH/i.test(msg)) return t('automation.group.mt.tooManyChannels');
  if (/USER_RESTRICTED|PEER_FLOOD/i.test(msg)) return t('automation.group.mt.restricted');
  return msg.slice(0, 200);
}

export interface CreatedChat {
  /** Bot API chat id (-100…). */
  chatId: number;
  inviteLink?: string;
  /** Bots that could not be added or promoted, with the reason. */
  failures: { bot: string; error: string }[];
  /** The channel and its access hash, for `/dismiss delete`. */
  channel?: { id: string; accessHash: string };
}

/** Admin rights given to the bots (enough to read every message, rename the chat, manage topics, invite). */
export const BOT_ADMIN_RIGHTS = {
  changeInfo: true,
  deleteMessages: true,
  banUsers: false,
  inviteUsers: true,
  pinMessages: true,
  addAdmins: false,
  anonymous: false,
  manageCall: false,
  other: true,
  manageTopics: true,
};

export interface UserClient {
  createGroup(title: string, about: string, botUsernames: string[]): Promise<CreatedChat>;
  /** Delete a megagroup this account owns (`/dismiss delete`). */
  deleteGroup?(channel: { id: string; accessHash: string }): Promise<void>;
}

/** gramjs-backed user client: one connection per operation, operations serialized. */
export class GramUserClient implements UserClient {
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    private session: UserSession,
    private cfg: GroupConfig['mtproto'] = {},
    private load: () => Promise<GramModule> = loadGram,
  ) {}

  createGroup(title: string, about: string, botUsernames: string[]): Promise<CreatedChat> {
    const run = this.chain.then(() => this.doCreate(title, about, botUsernames));
    this.chain = run.catch(() => {});
    return run;
  }

  deleteGroup(channel: { id: string; accessHash: string }): Promise<void> {
    const run = this.chain.then(() => this.doDelete(channel));
    this.chain = run.catch(() => {});
    return run;
  }

  private async doDelete(channel: { id: string; accessHash: string }): Promise<void> {
    const mod = await this.load();
    const { Api } = mod;
    const client = new mod.TelegramClient(new mod.StringSession(this.session.session), this.session.apiId, this.session.apiHash, clientOptions(mod, this.cfg));
    try {
      await client.connect();
      if (!(await client.checkAuthorization())) throw new MtprotoError(t('automation.group.mt.sessionGone'));
      // Native bigint: gramjs (big-integer) and teleproto both convert it for `long` fields.
      await client.invoke(new Api.channels.DeleteChannel({ channel: new Api.InputChannel({ channelId: BigInt(channel.id), accessHash: BigInt(channel.accessHash) }) }));
    } catch (e) {
      if (e instanceof MtprotoError) throw e;
      throw new MtprotoError(describeMtprotoError(e));
    } finally {
      await client.disconnect().catch(() => {});
      await client.destroy?.().catch(() => {});
    }
  }

  private async doCreate(title: string, about: string, botUsernames: string[]): Promise<CreatedChat> {
    const mod = await this.load();
    const { Api } = mod;
    const client = new mod.TelegramClient(new mod.StringSession(this.session.session), this.session.apiId, this.session.apiHash, clientOptions(mod, this.cfg));
    try {
      await client.connect();
      if (!(await client.checkAuthorization())) throw new MtprotoError(t('automation.group.mt.sessionGone'));
      const upd = await client.invoke(new Api.channels.CreateChannel({ megagroup: true, title: title.slice(0, 128), about: about.slice(0, 255) }));
      const ch = (upd?.chats ?? []).find((c: any) => c?.className === 'Channel' || c?.megagroup);
      if (!ch) throw new MtprotoError(t('automation.group.mt.noChat'));
      const channel = new Api.InputChannel({ channelId: ch.id, accessHash: ch.accessHash });
      const chatId = Number(`-100${String(ch.id)}`);
      const failures: CreatedChat['failures'] = [];
      for (const username of botUsernames) {
        try {
          const user = await client.getInputEntity(username.startsWith('@') ? username : `@${username}`);
          await client.invoke(new Api.channels.InviteToChannel({ channel, users: [user] }));
          await client.invoke(new Api.channels.EditAdmin({ channel, userId: user, adminRights: new Api.ChatAdminRights(BOT_ADMIN_RIGHTS), rank: 'tgmux' }));
        } catch (e) {
          failures.push({ bot: username, error: describeMtprotoError(e) });
        }
      }
      let inviteLink: string | undefined;
      try {
        const inv = await client.invoke(new Api.messages.ExportChatInvite({ peer: channel }));
        inviteLink = inv?.link;
      } catch (e) {
        failures.push({ bot: '(invite link)', error: describeMtprotoError(e) });
      }
      return { chatId, inviteLink, failures, channel: { id: String(ch.id), accessHash: String(ch.accessHash) } };
    } catch (e) {
      if (e instanceof MtprotoError) throw e;
      throw new MtprotoError(describeMtprotoError(e));
    } finally {
      await client.disconnect().catch(() => {});
      await client.destroy?.().catch(() => {});
    }
  }
}

export interface LoginIO {
  ask(q: string): Promise<string>;
  hidden(q: string): Promise<string>;
  log(s: string): void;
}

/**
 * Interactive login (api_id / api_hash from my.telegram.org, phone, code, 2FA password).
 * Returns the session; the caller stores it encrypted.
 */
export async function loginInteractive(io: LoginIO, cfg: GroupConfig['mtproto'] = {}, load: () => Promise<GramModule> = loadGram): Promise<UserSession> {
  const mod = await load();
  io.log(t('automation.group.mt.needApi'));
  const apiId = Number((await io.ask('api_id')).trim());
  if (!Number.isSafeInteger(apiId) || apiId <= 0) throw new MtprotoError(t('automation.group.mt.badApiId'));
  const apiHash = (await io.hidden(t('automation.group.mt.askApiHash'))).trim();
  if (!/^[0-9a-f]{32}$/i.test(apiHash)) throw new MtprotoError(t('automation.group.mt.badApiHash'));
  const client = new mod.TelegramClient(new mod.StringSession(''), apiId, apiHash, clientOptions(mod, cfg));
  let aborted: Error | undefined;
  try {
    await client.start({
      phoneNumber: async () => (await io.ask(t('automation.group.mt.askPhone'))).trim(),
      phoneCode: async () => (await io.ask(t('automation.group.mt.askCode'))).trim(),
      password: async (hint?: string) => io.hidden(hint ? t('automation.group.mt.askPasswordHint', { hint }) : t('automation.group.mt.askPassword')),
      firstAndLastNames: async () => {
        throw new MtprotoError(t('automation.group.mt.noAccount'));
      },
      onError: async (e: Error) => {
        if (e instanceof MtprotoError || /輸入已結束|input closed/i.test(e?.message ?? '')) {
          aborted = e;
          return true;
        }
        io.log(t('automation.group.mt.loginError', { error: describeMtprotoError(e) }));
        return false;
      },
    });
    if (aborted) throw aborted;
    const me = await client.getMe().catch(() => undefined);
    const session = String(client.session.save() ?? '');
    if (!session) throw new MtprotoError(t('automation.group.mt.noSession'));
    return { apiId, apiHash, session, userId: me?.id !== undefined ? String(me.id) : undefined, username: me?.username || undefined, savedAt: new Date().toISOString() };
  } finally {
    await client.disconnect().catch(() => {});
    await client.destroy?.().catch(() => {});
  }
}

/** Revoke the session at Telegram (best effort). */
export async function logoutRemote(s: UserSession, cfg: GroupConfig['mtproto'] = {}, load: () => Promise<GramModule> = loadGram): Promise<boolean> {
  const mod = await load();
  const client = new mod.TelegramClient(new mod.StringSession(s.session), s.apiId, s.apiHash, clientOptions(mod, cfg));
  try {
    await client.connect();
    await client.invoke(new mod.Api.auth.LogOut());
    return true;
  } catch {
    return false;
  } finally {
    await client.disconnect().catch(() => {});
    await client.destroy?.().catch(() => {});
  }
}
