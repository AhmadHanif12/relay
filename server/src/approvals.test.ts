import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.RELAY_DATA = mkdtempSync(join(tmpdir(), 'relay-approvals-'));
const { sessions } = await import('./db.ts');
const { ask, cancelAsk, subscribeNotices } = await import('./runner.ts');
type Notice = import('./runner.js').Notice;

test('a notification offers Allow only when it shows all that would be allowed', () => {
  sessions.create({ id: 'n1', cwd: '/tmp', title: 't', model: 'm', permission_mode: 'default', agent: 'codex', effort: null, compact_window: null });
  let last: Extract<Notice, { kind: 'approval' }> | undefined;
  const off = subscribeNotices((n) => { if (n.kind === 'approval') last = n; });
  const seen = (tool: string, input: Record<string, unknown>) => { cancelAsk(ask('n1', tool, input, true, () => {})); return last!; };

  const short = seen('Bash', { command: 'npm  test' });
  assert.equal(short.summary, 'Bash: npm test');
  assert.equal(short.simple, true);

  const long = seen('Bash', { command: `echo ${'a'.repeat(200)}; rm -rf ~` });
  assert.equal(long.simple, false, 'cut text: Open, not Allow');
  assert.ok(long.summary.endsWith('…'));

  // Tools with no telling field used to be a bare name with Allow under it.
  const mcp = seen('mcp__github__delete_repo', { repo: 'me/site' });
  assert.match(mcp.summary, /me\/site/);
  assert.equal(mcp.simple, true);
  assert.equal(seen('Permissions', { fileSystem: { write: ['/'.padEnd(200, 'x')] } }).simple, false);
  off();
});
