import test from 'node:test';
import assert from 'node:assert/strict';
import { startupDialogKeys } from '../src/runners/startup-dialog.js';

test('startup dialogs: move off "No, exit" onto the Yes row before Enter', () => {
  const trust = ` Accessing workspace:\n /home/u/proj\n Quick safety check: Is this a project you created or one you trust?\n ❯ No, exit\n   Yes, I trust this folder\n Enter to confirm · Esc to cancel`;
  assert.deepEqual(startupDialogKeys(trust), ['Down', 'Enter']);
  const bypass = `  WARNING: Claude Code running in Bypass Permissions mode\n  ❯ No, exit\n    Yes, I accept\n  Enter to confirm · Esc to cancel`;
  assert.deepEqual(startupDialogKeys(bypass), ['Down', 'Enter']);
  const numbered = ` ❯ 1. Yes, proceed\n   2. No, exit`;
  assert.deepEqual(startupDialogKeys(numbered), ['Enter']);
  const below = `   1. Yes, I trust this folder\n ❯ 2. No, exit`;
  assert.deepEqual(startupDialogKeys(below), ['Up', 'Enter']);
  assert.deepEqual(startupDialogKeys('Do you trust this folder? (y/n)'), ['Enter']);
});
