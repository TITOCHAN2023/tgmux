/** The model on the card of a CLI whose transcript does not name it (e.g. Antigravity): taken from the status line. */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { E2E, waitFor } from './fixtures/e2e.ts';

const e = new E2E('rtl');
before(() => e.start());
after(() => e.close());

test('the first card already shows the model of the status line, and the folder is marked as one', async () => {
  e.say('slow 8 working');
  await waitFor(() => e.fakeLines().some((l) => l.startsWith('msg slow 8')), 20000, 'the turn runs');
  const state = JSON.parse(fs.readFileSync(path.join(e.home, 'state.json'), 'utf8'));
  const id = (Object.values(state.sessions) as any[])[0].id;
  const dir = path.join(e.home, 'statusline', id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'latest.json'), JSON.stringify({ ts: Date.now(), model: 'gemini-4-neon-high', contextUsedTokens: 10486, contextWindowTokens: 1048576 }));
  const live = await e.waitMsg(/gemini-4-neon-high/, { timeout: 15000 });
  assert.match(live.text, /📁 /);
  const done = await e.waitMsg(/🟢/, { timeout: 30000 });
  assert.match(done.text, /gemini-4-neon-high[^\n]*📁 /);
});
