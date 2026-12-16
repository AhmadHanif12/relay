import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.RELAY_DATA = mkdtempSync(join(tmpdir(), 'relay-db-'));
const { db, sessions, events, slim, removeSession, prune, uploadPath, UPLOADS } = await import('./db.ts');

const mk = (id: string) => sessions.create({ id, cwd: '/tmp', title: id, model: 'haiku', permission_mode: 'default', effort: null, compact_window: null });
const toolImage = (data: string) => ({ message: { content: [{ type: 'tool_result', tool_use_id: 't', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data } }] }] } });
const fileOf = (e: { data: any }) => join(UPLOADS, e.data.message.content[0].content[0].file);

test('deleting a chat removes its rows and the images only it used', () => {
  mk('a'); mk('b');
  mkdirSync(UPLOADS, { recursive: true });
  const pasted = { id: '11111111-2222-3333-4444-555555555555', media_type: 'image/png' };
  writeFileSync(uploadPath(pasted), 'x');
  events.append('a', 'relay_prompt', { text: 'look', from: 'user', images: [pasted] });
  const own = slim(events.append('a', 'user', toolImage('AAAAonlyA')));   // slim() writes the file, as when shown
  const shared = slim(events.append('a', 'user', toolImage('AAAAshared')));
  slim(events.append('b', 'user', toolImage('AAAAshared')));

  assert.equal(removeSession('a'), 2);
  assert.equal(sessions.get('a'), undefined);
  assert.equal(events.after('a', 0).length, 0);
  assert.ok(!existsSync(uploadPath(pasted)));
  assert.ok(!existsSync(fileOf(own)));
  assert.ok(existsSync(fileOf(shared)));          // still shown in chat b
  assert.equal(events.after('b', 0).length, 1);
});

test('prune: history of chats archived here and idle 30 days goes (row kept); desktop-archived, open, recent stay; then a weekly VACUUM', () => {
  const now = Date.now(), DAY = 86_400_000;
  const at = (id: string, archived: number, idle: number) => {
    mk(id); events.append(id, 'relay_prompt', { text: 'hi' });
    db.prepare(`UPDATE sessions SET archived = ?, updated_at = ? WHERE id = ?`).run(archived, now - idle * DAY, id);
  };
  at('p-old', 1, 31); at('p-new', 1, 29); at('p-desktop', 2, 90); at('p-open', 0, 90);
  db.prepare(`INSERT INTO events (session_id, seq, type, json) VALUES ('p-gone', 1, 'relay_prompt', '{}')`).run();

  const r = prune(now);
  assert.equal(r.sessions, 1);
  assert.ok(r.orphans >= 1);
  assert.ok(r.vacuumed);
  assert.equal(events.after('p-old', 0).length, 0);
  assert.equal(sessions.get('p-old')?.title, 'p-old');
  for (const id of ['p-new', 'p-desktop', 'p-open']) assert.equal(events.after(id, 0).length, 1, id);
  assert.equal(events.after('p-gone', 0).length, 0);

  assert.deepEqual(prune(now + DAY), { sessions: 0, orphans: 0, unsent: 0, vacuumed: false }); // nothing left, VACUUM not due
  assert.equal(prune(now + 8 * DAY).vacuumed, true);
});
