import { test } from 'node:test';
import assert from 'node:assert/strict';
process.env.RELAY_SUPERVISED = '1';
const { tick } = await import('./drain.ts');

test('an installed update waits for running work, then restarts after two idle checks', () => {
  assert.equal(tick(0, 0, false), 0);       // no update pending: never restart
  assert.equal(tick(0, 2, true), 0);        // busy: wait
  assert.equal(tick(0, 0, true), 1);        // idle once
  assert.equal(tick(1, 1, true), 0);        // work started again: start over
  assert.equal(tick(1, 0, true), 'exit');   // idle twice in a row: restart
});
