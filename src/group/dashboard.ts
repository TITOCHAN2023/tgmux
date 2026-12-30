/**
 * Dashboard "create group" page (web/dashboard/tabs/group-create.js): `/api/group-create`.
 * The form goes through the same GroupService.create() as `/g`, as if the user had sent `/g` in
 * their private chat with the bot (receipts, request_chat keyboards and private topics land there).
 */
import { adminsFor } from '../admin.js';
import { audit } from '../audit.js';
import type { Config } from '../config.js';
import { ApiError, registerRoutes, sees } from '../dashboard/routes.js';
import { t } from '../i18n/index.js';
import { TOPIC_COLORS } from './args.js';
import { GroupUserError } from './backends.js';
import type { GroupForm, GroupService } from './service.js';
import type { GroupBackendKind } from './types.js';
import { WorktreeError } from './worktree.js';

const BACKENDS: GroupBackendKind[] = ['topic', 'request_chat', 'mtproto'];

function str(v: unknown, max: number, field: string): string | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  if (typeof v !== 'string' || v.length > max) throw new ApiError(400, t('automation.group.form.bad', { field }), { field });
  return v;
}

/** Validate the POST body into a GroupForm. */
export function parseGroupForm(b: any): GroupForm {
  if (!b || typeof b !== 'object') throw new ApiError(400, t('automation.group.form.bad', { field: 'body' }));
  const agents = b.agents === undefined ? undefined : Array.isArray(b.agents) && b.agents.every((x: unknown) => typeof x === 'string' && x.length <= 64) && b.agents.length <= 20 ? (b.agents as string[]) : undefined;
  if (b.agents !== undefined && !agents) throw new ApiError(400, t('automation.group.form.bad', { field: 'agents' }), { field: 'agents' });
  if (b.backend !== undefined && b.backend !== '' && !BACKENDS.includes(b.backend)) throw new ApiError(400, t('automation.group.form.bad', { field: 'backend' }), { field: 'backend' });
  return {
    bot: str(b.bot, 32, 'bot'),
    name: str(b.name, 128, 'name'),
    task: str(b.task, 8000, 'task'),
    start: b.start === true,
    agents,
    dir: str(b.dir, 1024, 'dir'),
    branch: str(b.branch, 200, 'branch'),
    ...(b.backend ? { backend: b.backend as GroupBackendKind } : {}),
    tag: str(b.tag, 60, 'tag'),
    avatar: str(b.avatar, 1024, 'avatar'),
    card: b.card === true,
    roleProfile: str(b.roleProfile, 64, 'roleProfile'),
  };
}

export function registerGroupRoutes(svc: GroupService, cfg: Config, profiles: () => string[]): void {
  registerRoutes('/api/group-create', [
    {
      method: 'GET',
      path: '',
      handler: (c) => {
        const info = svc.formInfo();
        return { ...info, bots: info.bots.filter((b) => sees(c, b.name)), backends: BACKENDS, colors: Object.keys(TOPIC_COLORS), profiles: profiles() };
      },
    },
    {
      method: 'POST',
      path: '',
      body: true,
      handler: async (c) => {
        const form = parseGroupForm(c.body);
        // The receipt, keyboard or private topic goes to a Telegram user: the Mini App user, or (token login) the first admin.
        const userId = c.who.userId ?? adminsFor(cfg, form.bot)[0] ?? cfg.admins[0];
        if (!userId) throw new ApiError(400, t('automation.group.form.noUser'));
        try {
          const r = await svc.createFromForm(form, userId);
          audit('dashboard.group_create', { by: c.who.userId ? `tg:${c.who.userId}` : `owner@${c.remote}`, bot: form.bot, backend: form.backend ?? 'default' });
          return { ...r, userId };
        } catch (e: any) {
          if (e instanceof ApiError) throw e;
          if (e instanceof GroupUserError || e instanceof WorktreeError) throw new ApiError(400, e.message);
          throw new ApiError(400, t('automation.group.g.createFailed', { error: e?.message || e }));
        }
      },
    },
  ]);
}
