import assert from 'node:assert/strict';
import { test } from 'node:test';
import { scrubEnv } from '../src/manager.ts';

test('child env never inherits the bot token or parent bridge credentials', () => {
  const out = scrubEnv({ PATH: '/bin', TGMUX_BOT_TOKEN: 'secret', BOTMUX_X: '1', CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli', HOME: '/h' });
  assert.deepEqual(out, { PATH: '/bin', HOME: '/h' });
});
