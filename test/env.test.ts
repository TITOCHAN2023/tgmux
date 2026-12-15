import assert from 'node:assert/strict';
import { test } from 'node:test';
import { scrubEnv } from '../src/manager.ts';

test('child env never inherits the bot token or parent bridge credentials', () => {
  const out = scrubEnv({ PATH: '/bin', TGMUX_BOT_TOKEN: 'secret', BOTMUX_X: '1', CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli', HOME: '/h' });
  assert.deepEqual(out, { PATH: '/bin', HOME: '/h' });
});

test('CLI login variables reach the CLI; only Claude session markers are stripped (botmux parity)', async () => {
  const { tmuxEnvFlags } = await import('../src/env.ts');
  const out = scrubEnv({ CLAUDE_CODE_OAUTH_TOKEN: 'tok', CLAUDE_CODE_CHILD_SESSION: '1', CLAUDE_PID: '9', CLAUDE_CODE_SESSION_ID: 's', CLAUDE_EFFORT: 'high' });
  assert.deepEqual(out, { CLAUDE_CODE_OAUTH_TOKEN: 'tok', CLAUDE_EFFORT: 'high' });
  const flags = tmuxEnvFlags({ CLAUDE_CODE_OAUTH_TOKEN: 'tok', PATH: '/bin' });
  assert.ok(flags.includes('CLAUDE_CODE_OAUTH_TOKEN=tok'));
});
