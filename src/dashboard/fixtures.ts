/**
 * In-memory fixture implementations of the APIs packages B and C provide
 * (grants, roles, feedback, hooks, connectors, skills, customization).
 *
 * Only for UI development and screenshots: enabled with TGMUX_DASHBOARD_FIXTURES=1, and a
 * prefix is skipped when a real implementation already registered it. They double as
 * executable documentation of the shapes in docs/dashboard-api.md.
 */
import crypto from 'node:crypto';
import { ApiError, type RouteRegistry } from './routes.js';

const now = () => Date.now();
const H = 3600_000;

export function registerFixtureRoutes(reg: RouteRegistry): string[] {
  const added: string[] = [];
  const add = (prefix: string, fn: () => Parameters<RouteRegistry['register']>[1]) => {
    if (reg.has(prefix)) return;
    reg.register(prefix, fn());
    added.push(prefix);
  };

  // ---- B: grants
  add('/api/grants', () => {
    const grants = [
      { bot: 'main', chatId: -1001234567890, userId: 7001, name: 'Alice', quota: { messages: 100, used: 12 }, expiresAt: now() + 7 * 24 * H, grantedBy: 1001, at: now() - 2 * 24 * H },
      { bot: 'main', chatId: -1001234567890, userId: 7002, name: 'Bob', at: now() - 5 * H, grantedBy: 1001 },
    ];
    const blocked = [{ bot: 'main', chatId: -1001234567890, userId: 7009, at: now() - H }];
    return [
      { method: 'GET', path: '', handler: (c) => ({ grants: grants.filter((g) => g.chatId === Number(c.url.searchParams.get('chatId')) || !c.url.searchParams.get('chatId')), blocked }) },
      { method: 'POST', path: '', body: true, handler: (c) => ({ results: (c.body.all ? ['*'] : c.body.userIds).map((u: unknown) => ({ userId: u, ok: true })) }) },
      { method: 'POST', path: '/revoke', body: true, handler: () => ({ ok: true }) },
      { method: 'POST', path: '/block', body: true, handler: () => ({ ok: true }) },
    ];
  });

  // ---- B: roles
  add('/api/roles', () => {
    const roles = [
      { id: 'r1', scope: { bot: 'main' }, mode: 'append', text: '你是這個團隊的資深後端工程師，回答先講結論，再列出步驟。', version: 3, updatedAt: now() - 3 * H, updatedBy: 'tg:1001' },
      { id: 'r2', scope: { bot: 'main', chatId: -1001234567890 }, mode: 'replace', text: '你是值班助理：只處理告警，回覆要附上排查指令。', version: 1, updatedAt: now() - 26 * H },
    ];
    return [
      { method: 'GET', path: '', handler: () => ({ roles }) },
      { method: 'GET', path: '/:id/versions', handler: (c) => {
        const r = roles.find((x) => x.id === c.params.id);
        if (!r) throw new ApiError(404, 'not found');
        return { versions: Array.from({ length: r.version }, (_, i) => ({ version: r.version - i, text: i ? `${r.text}（舊版 ${r.version - i}）` : r.text, mode: r.mode, at: r.updatedAt - i * 24 * H })) };
      } },
      { method: 'POST', path: '', body: true, handler: (c) => ({ id: 'r' + crypto.randomBytes(2).toString('hex'), scope: { bot: c.body.bot, chatId: c.body.chatId }, mode: c.body.mode, text: c.body.text, version: 1, updatedAt: now() }) },
      { method: 'POST', path: '/:id', body: true, handler: (c) => ({ id: c.params.id, ...c.body }) },
      { method: 'POST', path: '/:id/rollback', body: true, handler: () => ({ ok: true }) },
      { method: 'POST', path: '/:id/delete', handler: () => ({ ok: true }) },
    ];
  });

  // ---- B: feedback
  add('/api/feedback', () => [
    { method: 'GET', path: '', handler: () => ({
      coverage: { turns: 182, rated: 41, up: 35, down: 6 },
      recent: [
        { at: now() - H, bot: 'main', chatId: -1001234567890, sessionId: '0f0f0f0f-1111-2222-3333-444444444444', rating: 'up' },
        { at: now() - 4 * H, bot: 'main', chatId: 1001, sessionId: '1f1f1f1f-1111-2222-3333-444444444444', rating: 'down', comment: '改錯檔案了' },
      ],
      failures: [{ at: now() - 6 * H, sessionId: '2f2f2f2f-1111-2222-3333-444444444444', error: 'CLI exited with code 1' }],
    }) },
  ]);

  // ---- C: hooks
  add('/api/hooks', () => [
    { method: 'GET', path: '', handler: () => ({
      events: ['session.created', 'session.closed', 'turn.started', 'turn.finished', 'tool.finished', 'message.received'],
      hooks: [
        { id: 'h1', event: 'turn.finished', kind: 'http', target: 'https://hooks.example.com/tgmux', enabled: true, lastRun: { at: now() - 600_000, ok: true, ms: 120 } },
        { id: 'h2', event: 'session.closed', kind: 'command', target: '/usr/local/bin/archive-session.sh', enabled: false, lastRun: { at: now() - 30 * H, ok: false, ms: 2300, error: 'exit 2' } },
      ],
    }) },
    { method: 'POST', path: '', body: true, handler: (c) => ({ id: 'h' + crypto.randomBytes(2).toString('hex'), ...c.body }) },
    { method: 'POST', path: '/:id/update', body: true, handler: () => ({ ok: true }) },
    { method: 'POST', path: '/:id/delete', handler: () => ({ ok: true }) },
    { method: 'POST', path: '/:id/test', handler: () => ({ ok: true, ms: 95 }) },
  ]);

  // ---- C: connectors (webhook / trigger endpoints)
  add('/api/connectors', () => [
    { method: 'GET', path: '', handler: () => ({
      connectors: [
        { id: 'c1', name: 'CI 失敗通知', kind: 'webhook', path: '/hook/c1', target: { bot: 'main', chatId: -1001234567890, threadId: 42 }, enabled: true, createdAt: now() - 9 * 24 * H, secretHint: 'a9f2' },
        { id: 'c2', name: '每日報表', kind: 'trigger', path: '/trigger/c2', target: { bot: 'main', chatId: 1001 }, enabled: true, createdAt: now() - 2 * 24 * H, secretHint: '77c0' },
      ],
    }) },
    { method: 'GET', path: '/:id/logs', handler: () => ({ logs: [{ at: now() - 300_000, status: 200, ms: 41, remote: '203.0.113.9', summary: 'build #812 failed' }, { at: now() - 3 * H, status: 401, ms: 2, remote: '198.51.100.4', summary: 'bad signature' }] }) },
    { method: 'POST', path: '', body: true, handler: (c) => ({ connector: { id: 'c3', ...c.body }, secret: crypto.randomBytes(18).toString('base64url') }) },
    { method: 'POST', path: '/:id/rotate', handler: () => ({ secret: crypto.randomBytes(18).toString('base64url') }) },
    { method: 'POST', path: '/:id/toggle', body: true, handler: () => ({ ok: true }) },
    { method: 'POST', path: '/:id/delete', handler: () => ({ ok: true }) },
  ]);

  // ---- C: skills
  add('/api/skills', () => [
    { method: 'GET', path: '', handler: () => ({
      skills: [
        { name: 'release-notes', description: '從 git log 產生版本說明', source: { kind: 'git', url: 'https://github.com/example/release-notes-skill.git', ref: 'v1.2.0' }, installedAt: now() - 12 * 24 * H, enabled: true, agents: ['claude'] },
        { name: 'oncall-runbook', source: { kind: 'dir', path: '/srv/skills/oncall-runbook' }, installedAt: now() - 3 * 24 * H, enabled: false, agents: [] },
      ],
    }) },
    { method: 'POST', path: '/install', body: true, handler: (c) => ({ name: 'new-skill', source: c.body.source, installedAt: now(), enabled: true, agents: [] }) },
    { method: 'POST', path: '/:name/toggle', body: true, handler: () => ({ ok: true }) },
    { method: 'POST', path: '/:name/update', handler: () => ({ ok: true }) },
    { method: 'POST', path: '/:name/remove', handler: () => ({ ok: true }) },
  ]);

  // ---- C: customization (prompt / skill overrides)
  add('/api/customization', () => [
    { method: 'GET', path: '', handler: () => ({
      items: [
        { key: 'system.telegram', label: 'Telegram 回覆規則', kind: 'prompt', default: 'You are talking to the user through Telegram via Tgmux. …', overridden: false },
        { key: 'system.send', label: 'tgmux send 用法', kind: 'prompt', default: 'To push an extra message or a file …', value: 'To push an extra message …（已加上公司規範）', overridden: true },
        { key: 'skill.schedule', label: '定時任務 Skill', kind: 'skill', default: '# schedule\n…', overridden: false },
      ],
      snapshots: [{ id: 's2', at: now() - 2 * H, by: 'owner', note: '修改 system.send' }, { id: 's1', at: now() - 5 * 24 * H, note: '匯入 bundle 前' }],
    }) },
    { method: 'GET', path: '/export', handler: () => ({ version: 1, items: { 'system.send': 'To push an extra message …' } }) },
    { method: 'POST', path: '/import', body: true, handler: () => ({ ok: true }) },
    { method: 'POST', path: '/reset-all', handler: () => ({ ok: true }) },
    { method: 'POST', path: '/rollback', body: true, handler: () => ({ ok: true }) },
    { method: 'POST', path: '/:key', body: true, handler: () => ({ ok: true }) },
  ]);

  return added;
}
