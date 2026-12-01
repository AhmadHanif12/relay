import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, symlinkSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { insideRoot, listDirs, roots, HOME } from './fsguard.ts';

test('insideRoot blocks escapes', () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'relay-')));
  const root = join(base, 'home');
  mkdirSync(join(root, 'a'), { recursive: true });
  mkdirSync(join(base, 'outside'));
  symlinkSync(join(base, 'outside'), join(root, 'esc'));
  symlinkSync(join(root, 'a'), join(root, 'ok'));

  assert.equal(insideRoot(root, root), root);
  assert.equal(insideRoot(join(root, 'a'), root), join(root, 'a'));
  assert.equal(insideRoot(join(root, 'ok'), root), join(root, 'a'));
  assert.equal(insideRoot(join(root, '..'), root), null);
  assert.equal(insideRoot(join(root, 'a/../../outside'), root), null);
  assert.equal(insideRoot(join(root, 'esc'), root), null);
  assert.equal(insideRoot(root + '-sibling', root), null);
  assert.equal(insideRoot(join(root, 'missing'), root), null);
});

test('roots: home only off Windows; listing has no roots field there', () => {
  assert.deepEqual(roots('linux'), [HOME]);
  const r = listDirs(HOME)!;
  assert.equal(r.parent, null);
  assert.equal('roots' in r, false);
});
