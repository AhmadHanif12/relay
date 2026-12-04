import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const home = mkdtempSync(join(tmpdir(), 'relay-family-'));
process.env.HOME = home;
process.env.RELAY_DATA = join(home, 'data');
process.env.RELAY_CLAUDE_PROJECTS = join(home, 'projects');
process.env.RELAY_CLAUDE_SESSIONS = join(home, 'sessions');
process.env.CLAUDE_BIN = '/bin/false';
const { sessions } = await import('./db.ts');
const { desktopFamily } = await import('./terminal.ts');

test('a desktop sub-session lists under the session that started it; Relay\'s own parent_id stays untouched', async () => {
  mkdirSync(join(home, 'projects', 'p'), { recursive: true });
  mkdirSync(join(home, 'sessions'), { recursive: true });
  const parentHost = `local_${randomUUID()}`, childHost = `local_${randomUUID()}`, kid = randomUUID();
  writeFileSync(join(home, 'sessions', '1.json'), JSON.stringify({ pid: 1, sessionId: kid, hostSessionId: childHost }));
  writeFileSync(join(home, 'projects', 'p', `${kid}.jsonl`), [
    JSON.stringify({ type: 'user', message: { content: `see ${`local_${randomUUID()}`}` } }), // a mention in a prompt: not the starter
    JSON.stringify({ type: 'attachment', attachment: { type: 'prompt_snapshot', system: `Send ONE short question with \`SendMessage\` (\`to\`: \`${parentHost}\`) and end your turn` } }),
  ].join('\n') + '\n');
  assert.deepEqual(await desktopFamily(kid), { host: childHost, parentHost });
  assert.equal(await desktopFamily(randomUUID()), null);
  const shut = randomUUID(); // closed in the desktop app: no registry entry, its transcript still names the starter
  writeFileSync(join(home, 'projects', 'p', `${shut}.jsonl`), JSON.stringify({ type: 'attachment', attachment: { type: 'prompt_snapshot', system: `(\`to\`: \`${parentHost}\`)` } }) + '\n');
  assert.deepEqual(await desktopFamily(shut), { host: null, parentHost });

  const mk = (title: string) => { const id = randomUUID(); sessions.create({ id, cwd: home, title, model: 'opus', permission_mode: 'default', effort: null, compact_window: null }); return id; };
  const p = mk('parent'), c = mk('child');
  sessions.setFamily(c, childHost, parentHost);
  assert.equal(sessions.hostParents().get(c), undefined); // parent's host not known yet
  sessions.setFamily(p, parentHost, null);
  assert.equal(sessions.hostParents().get(c), p);
  sessions.setFamily(c, null, null); // a later look that learns nothing keeps what was known
  assert.equal(sessions.hostParents().get(c), p);
  assert.equal(sessions.get(c)!.parent_id, null);
});
