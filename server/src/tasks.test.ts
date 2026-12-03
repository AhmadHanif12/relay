import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

process.env.RELAY_DATA = mkdtempSync(join(tmpdir(), 'relay-tasks-'));
const { sessions, events } = await import('./db.ts');
const { tasksOf } = await import('./tasks.ts');

test('a computer\'s background command stopped without a notification ends as its output file says', () => {
  const id = randomUUID(), dir = mkdtempSync(join(tmpdir(), 'relay-out-'));
  sessions.create({ id, cwd: tmpdir(), title: 't', model: 'opus', permission_mode: 'default', effort: null, compact_window: null });
  const cmd = (task: string, tail: string) => {
    const f = join(dir, `${task}.output`);
    writeFileSync(f, tail);
    events.append(id, 'system', { type: 'system', subtype: 'task_started', task_id: task, task_type: 'local_bash', description: task, is_backgrounded: true, output_file: f });
  };
  cmd('k', 'x\n\n[killed]\n');
  cmd('ok', '10\n\n[exited with code 0]\n');
  cmd('bad', '\n[exited with code 2]\n');
  cmd('run', 'still going\n');
  assert.deepEqual(Object.fromEntries(tasksOf(id).map((t) => [t.id, t.status])), { k: 'killed', ok: 'completed', bad: 'failed', run: 'running' });
});
