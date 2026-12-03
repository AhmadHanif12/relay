import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
process.env.RELAY_DATA = mkdtempSync(join(tmpdir(), 'relay-awake-'));
const { hold } = await import('./awake.ts');

test('holds while busy and for the grace after, then releases', () => {
  assert.equal(hold(true, 0, 1_000_000), true);              // working now
  assert.equal(hold(false, 0, 1_000_000), false);            // never worked
  assert.equal(hold(false, 1_000_000, 1_060_000), true);     // a minute after the last turn
  assert.equal(hold(false, 1_000_000, 1_120_000), false);    // grace (2 min) over
  assert.equal(hold(false, 1_000_000, 1_010_000, 5_000), false);
});
