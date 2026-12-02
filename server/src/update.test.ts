import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
process.env.RELAY_DATA = mkdtempSync(join(tmpdir(), 'relay-update-'));
const { newer, signed } = await import('./update.ts');

test('newer compares versions numerically', () => {
  assert.ok(newer('0.1.10', '0.1.9'));
  assert.ok(newer('1.0.0', '0.9.99'));
  assert.ok(!newer('0.1.9', '0.1.9'));
  assert.ok(!newer('0.1.8', '0.1.9'));
});

test('a signature from another key is refused', async () => {
  const { generateKeyPairSync, sign } = await import('node:crypto');
  const data = Buffer.from('relay');
  const sig = sign(null, data, generateKeyPairSync('ed25519').privateKey);
  assert.equal(signed(data, sig), false);
  assert.equal(signed(data, Buffer.alloc(3)), false);
});
