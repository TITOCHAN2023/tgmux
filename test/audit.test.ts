import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { audit, sanitize, setAuditDir } from '../src/audit.ts';

test('audit log is append-only JSONL, 0600, secrets redacted', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tgmux-audit-'));
  setAuditDir(dir);
  audit('user.refused', { userId: 42 });
  audit('dashboard.login', { ip: '127.0.0.1', token: 'hunter2', nested: { password: 'p' } });
  const [file] = fs.readdirSync(dir);
  assert.equal(fs.statSync(path.join(dir, file)).mode & 0o777, 0o600);
  const lines = fs.readFileSync(path.join(dir, file), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(lines.length, 2);
  assert.equal(lines[0].event, 'user.refused');
  assert.equal(lines[1].token, '[redacted]');
  assert.equal(lines[1].nested.password, '[redacted]');
  assert.ok(!fs.readFileSync(path.join(dir, file), 'utf8').includes('hunter2'));
  assert.equal((sanitize('x'.repeat(600)) as string).length, 501);
});
