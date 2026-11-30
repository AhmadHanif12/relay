import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.RELAY_DATA = mkdtempSync(join(tmpdir(), 'relay-search-'));
const { sessions, events, search } = await import('./db.ts');

const mk = (id: string, title: string) => sessions.create({ id, cwd: '/tmp', title, model: 'haiku', permission_mode: 'default', effort: null, compact_window: null });
const said = (text: string, extra: object[] = []) => ({ message: { content: [...extra, { type: 'text', text }] } });

test('search matches titles and chat text, not tool inputs', () => {
  mk('a', 'Payroll fixes'); mk('b', 'Other'); mk('c', 'Third');
  events.append('b', 'relay_prompt', { text: 'Why is the PAYROLL job stuck?', from: 'user' });
  events.append('c', 'assistant', said('nothing here', [{ type: 'tool_use', name: 'Bash', input: { command: 'grep payroll' } }]));

  const hits = search('payroll');
  assert.deepEqual(hits.map((h) => h.id).sort(), ['a', 'b']);
  assert.equal(hits.find((h) => h.id === 'a')!.snippet, null);
  assert.match(hits.find((h) => h.id === 'b')!.snippet!, /PAYROLL job/);
  assert.deepEqual(search('   '), []);
});
