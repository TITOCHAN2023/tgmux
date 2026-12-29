/** Dashboard API for whiteboards: GET /api/whiteboards, GET /api/whiteboards/:id, POST /api/whiteboards/enabled, POST /api/whiteboards/:id/delete. */
import { audit } from '../audit.js';
import { ApiError, registerRoutes } from '../dashboard/routes.js';
import { t } from '../i18n/index.js';
import type { WhiteboardStore } from './store.js';

export function registerWhiteboardRoutes(store: WhiteboardStore): void {
  registerRoutes('/api/whiteboards', [
    { method: 'GET', path: '', handler: () => ({ enabled: store.enabled(), boards: store.list() }) },
    {
      method: 'POST',
      path: '/enabled',
      body: true,
      handler: (c) => {
        store.setEnabled(c.body.on === true);
        audit('whiteboard.enabled', { on: c.body.on === true, by: c.who.userId ? `tg:${c.who.userId}` : 'dashboard' });
        return { enabled: store.enabled() };
      },
    },
    {
      method: 'GET',
      path: '/:id',
      handler: (c) => {
        try {
          return { ...store.meta(c.params.id), ...store.read(c.params.id) };
        } catch (e: any) {
          throw new ApiError(404, e?.message || t('chat.whiteboard.notFound'));
        }
      },
    },
    {
      method: 'POST',
      path: '/:id/delete',
      handler: (c) => {
        let ok = false;
        try {
          ok = store.remove(c.params.id);
        } catch {}
        if (!ok) throw new ApiError(404, t('chat.whiteboard.notFound'));
        audit('whiteboard.delete', { id: c.params.id, by: c.who.userId ? `tg:${c.who.userId}` : 'dashboard' });
        return { ok: true };
      },
    },
  ]);
}
