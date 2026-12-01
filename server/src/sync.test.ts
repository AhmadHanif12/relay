import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.RELAY_DATA = mkdtempSync(join(tmpdir(), 'relay-db-'));
const root = mkdtempSync(join(tmpdir(), 'relay-projects-'));
process.env.RELAY_CLAUDE_PROJECTS = root;
const { sessions, events } = await import('./db.ts');
const { syncOutside } = await import('./runner.ts');

const line = (entrypoint: string, type: 'user' | 'assistant', text: string) => JSON.stringify(
  { type, entrypoint, sessionId: 'sss', message: type === 'user' ? { role: 'user', content: text } : { role: 'assistant', content: [{ type: 'text', text }] } }) + '\n';
const texts = () => events.after('r', 0).map((e: any) => e.data.text ?? e.data.message?.content?.[0]?.text);

test('messages added in the desktop app or a terminal show up in the Relay chat', async () => {
  mkdirSync(join(root, 'p'));
  const file = join(root, 'p', 'sss.jsonl');
  writeFileSync(file, line('claude-desktop', 'user', 'old'));
  sessions.create({ id: 'r', cwd: '/tmp', title: 'r', model: 'opus', permission_mode: 'default', effort: null, compact_window: null });
  sessions.update('r', { sdk_session_id: 'sss' });

  await syncOutside('r'); // first look only marks the spot
  assert.deepEqual(texts(), []);

  appendFileSync(file, line('sdk-ts', 'user', 'from relay') + line('claude-desktop', 'user', 'from desktop') + line('cli', 'assistant', 'reply'));
  appendFileSync(file, line('cli', 'user', 'half').slice(0, 20)); // still being written
  await syncOutside('r');
  assert.deepEqual(texts(), ['from desktop', 'reply']); // Relay's own lines skipped, the partial line waits

  appendFileSync(file, line('cli', 'user', 'half').slice(20));
  await syncOutside('r');
  assert.deepEqual(texts(), ['from desktop', 'reply', 'half']);
});
