import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.RELAY_DATA = mkdtempSync(join(tmpdir(), 'relay-db-'));
const { patchInput } = await import('./codex.ts');

test('a Codex unified diff becomes the old/new pair the Edit view draws', () => {
  const diff = '--- a/x.ts\n+++ b/x.ts\n@@ -1,2 +1,2 @@\n keep\n-const a = 1;\n+const a = 2;\n+const b = 3;';
  assert.deepEqual(patchInput([{ path: '/w/x.ts', diff }]), { file_path: '/w/x.ts', old_string: 'const a = 1;', new_string: 'const a = 2;\nconst b = 3;' });
  assert.equal(patchInput([{ path: '/a', diff: '+x' }, { path: '/b', diff: '+y' }]).file_path, '/a, /b');
});
