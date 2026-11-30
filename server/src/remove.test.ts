import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.RELAY_DATA = mkdtempSync(join(tmpdir(), 'relay-db-'));
const { sessions, events, slim, removeSession, uploadPath, UPLOADS } = await import('./db.ts');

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
