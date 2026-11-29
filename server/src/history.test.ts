import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.RELAY_DATA = mkdtempSync(join(tmpdir(), 'relay-db-'));
const { events, slim } = await import('./db.ts');

test('history pages walk back over drawable events only, slimmed', () => {
  const s = 's1';
  for (let i = 1; i <= 7; i++) {
    events.append(s, 'assistant', { message: { content: [{ type: 'text', text: `a${i}` }] } });
    events.append(s, 'system', { subtype: 'status' });
    events.append(s, 'assistant', { parent_tool_use_id: 't', message: { content: [] } }); // subagent: hidden
  }
  events.append(s, 'user', { tool_use_result: 'dup', message: { content: [{ type: 'tool_result', tool_use_id: 'x', content: [{ type: 'text', text: 'ok' }, { type: 'image', source: { data: 'AAAA' } }] }] } });

  const texts = (p: { events: { data: any }[] }) => p.events.map((e) => e.data.message.content[0]?.text ?? 'user');
  const p1 = events.page(s, Number.MAX_SAFE_INTEGER, 3);
  assert.deepEqual(texts(p1), ['a6', 'a7', 'user']);
  assert.deepEqual(p1.events[2].data, { message: { content: [{ type: 'tool_result', tool_use_id: 'x', content: [{ type: 'text', text: 'ok' }, { type: 'image' }] }] } });
  const p2 = events.page(s, p1.before, 3);
  assert.deepEqual(texts(p2), ['a3', 'a4', 'a5']);
  const p3 = events.page(s, p2.before, 3);
  assert.deepEqual(texts(p3), ['a1', 'a2']);
  assert.equal(p3.before, 0); // start reached
  assert.equal(events.page(s, Number.MAX_SAFE_INTEGER, 8).before, 0); // exactly all fits: no extra empty page
  assert.equal(events.shownAfter(s, p1.events[0].seq).length, 2);
  // Live events go through slim too; the shared object other listeners see must not change.
  const live = { seq: 1, type: 'user', data: { tool_use_result: 'x', message: { content: 'hi' } } };
  assert.deepEqual(slim(live).data, { message: { content: 'hi' } });
  assert.equal(live.data.tool_use_result, 'x');
  const thought = { seq: 2, type: 'assistant', data: { message: { content: [{ type: 'thinking', signature: 'x' }, { type: 'text', text: 'hi' }] } } };
  assert.deepEqual(slim(thought).data, { message: { content: [{ type: 'text', text: 'hi' }] } });
  assert.equal(thought.data.message.content.length, 2);
});
