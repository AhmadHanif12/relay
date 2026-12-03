import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
process.env.RELAY_SUPERVISED = '1';
process.env.RELAY_DATA = mkdtempSync(join(tmpdir(), 'relay-drain-'));
const { tick, busySessions } = await import('./drain.ts');
const { sessions } = await import('./db.ts');

test('an installed update waits for running work, then restarts after two idle checks', () => {
  assert.equal(tick(0, 0, false), 0);       // no update pending: never restart
  assert.equal(tick(0, 2, true), 0);        // busy: wait
  assert.equal(tick(0, 0, true), 1);        // idle once
  assert.equal(tick(1, 1, true), 0);        // work started again: start over
  assert.equal(tick(1, 0, true), 'exit');   // idle twice in a row: restart
});

test('a session running in a terminal (not our process) does not hold back an update', () => {
  sessions.create({ id: 't1', cwd: '/tmp', agent: 'claude', model: 'opus', permission_mode: 'default', effort: null, compact_window: null, title: 't' });
  sessions.update('t1', { status: 'running' });
  assert.deepEqual(busySessions(), []);
});
