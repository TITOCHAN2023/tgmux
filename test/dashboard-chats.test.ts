// Chats the dashboard offers: one that only a schedule names is marked, so admins of single bots do not get it.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

process.env.TGMUX_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-chats-'));
const { makeDashboardWiring } = await import('../src/dashboard/wiring.ts');

test('a chat counts as seen through a session, not through a schedule', async () => {
  const at = (bot: string, chatId: number) => ({ chatId, bot });
  const w = makeDashboardWiring({
    cfg: { agents: {}, admins: [], allowedUsers: [] } as any,
    specs: [{ name: 'main', primary: true }, { name: 'side' }] as any,
    tokens: new Map(),
    manager: { listSessions: () => [{ id: 's', agent: 'a', target: at('side', 5), updatedAt: 1 }], listClosed: () => [{ id: 'c', target: at('main', 6), closedAt: 1 }] } as any,
    store: {} as any,
    router: {} as any,
    historyBot: (n) => `id-${n}`,
    scheduleTargets: () => [at('side', 5), at('side', 9), at('main', 6)],
  });
  try {
    const seen = Object.fromEntries((await w.backend.chats!()).map((c) => [`${c.bot}/${c.chatId}`, !c.scheduleOnly]));
    assert.deepEqual(seen, { 'side/5': true, 'main/6': true, 'side/9': false });
    assert.equal(w.backend.usageBot!('side'), 'id-side');
  } finally {
    w.stop();
  }
});
