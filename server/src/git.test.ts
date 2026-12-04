import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, renameSync, realpathSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// A home of our own: repos must live under it, and git reads its config from here (not the user's).
const HOME = realpathSync(mkdtempSync(join(tmpdir(), 'relay-home-')));
process.env.HOME = HOME;
delete process.env.XDG_CONFIG_HOME;
process.env.GIT_CONFIG_NOSYSTEM = '1';
writeFileSync(join(HOME, '.gitconfig'), '[user]\n\tname = Test\n\temail = t@example.com\n[init]\n\tdefaultBranch = main\n[commit]\n\tgpgsign = false\n');
const g = await import('./git.ts');

const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' });
let n = 0;
function repo(files: Record<string, string | Buffer> = { 'a.txt': 'one\ntwo\nthree\n', 'b.txt': 'bee\n', 'gone.txt': 'bye\n' }) {
  const dir = join(HOME, `repo${n++}`);
  mkdirSync(dir);
  sh(dir, 'init', '-q');
  for (const [f, c] of Object.entries(files)) { mkdirSync(join(dir, f, '..'), { recursive: true }); writeFileSync(join(dir, f), c); }
  if (Object.keys(files).length) { sh(dir, 'add', '-A'); sh(dir, 'commit', '-qm', 'init'); }
  return dir;
}
const indexState = (dir: string) => sh(dir, 'ls-files', '-s') + '\n---\n' + sh(dir, 'diff', '--cached', '--name-status');
const byPath = (files: g.FileChange[]) => Object.fromEntries(files.map((f) => [f.path, f]));

test('status: modified, new, deleted, renamed, binary; ignored left out; the real index untouched', async () => {
  const dir = repo({ 'a.txt': 'one\ntwo\nthree\n', 'gone.txt': 'bye\n', 'old-name.txt': 'same content here\nline 2\nline 3\n', '.gitignore': 'build/\n', 'staged.txt': 's\n' });
  writeFileSync(join(dir, 'a.txt'), 'one\nTWO\nthree\nfour\n');
  writeFileSync(join(dir, 'new.txt'), 'x\ny\n');
  rmSync(join(dir, 'gone.txt'));
  renameSync(join(dir, 'old-name.txt'), join(dir, 'new-name.txt'));
  writeFileSync(join(dir, 'pic.bin'), Buffer.from([0, 1, 2, 0, 255, 0]));
  mkdirSync(join(dir, 'build'));
  writeFileSync(join(dir, 'build', 'out.js'), 'ignored');
  writeFileSync(join(dir, 'staged.txt'), 's2\n');
  sh(dir, 'add', 'staged.txt');
  const before = indexState(dir);

  const s = await g.status(dir);
  assert.equal(s.root, dir);
  assert.equal(s.branch, 'main');
  assert.match(s.head!, /^[0-9a-f]{40}$/);
  const f = byPath(s.files);
  assert.deepEqual(f['a.txt'], { path: 'a.txt', status: 'M', add: 2, del: 1 });
  assert.deepEqual(f['new.txt'], { path: 'new.txt', status: 'A', add: 2, del: 0 });
  assert.deepEqual(f['gone.txt'], { path: 'gone.txt', status: 'D', add: 0, del: 1 });
  assert.deepEqual(f['new-name.txt'], { path: 'new-name.txt', status: 'R', add: 0, del: 0, old: 'old-name.txt' });
  assert.deepEqual(f['pic.bin'], { path: 'pic.bin', status: 'A', add: null, del: null });
  assert.equal(f['staged.txt'].status, 'M');
  assert.ok(!Object.keys(f).some((p) => p.startsWith('build')));
  assert.equal(s.files.length, 6);
  assert.equal(indexState(dir), before);              // staged state exactly as the user left it
  assert.equal(sh(dir, 'status', '--porcelain', 'new.txt'), '?? new.txt\n'); // untracked stays untracked

  const d = await g.fileDiff(dir, 'new.txt');
  assert.match(d, /\+x\n\+y\n/);
  assert.match(await g.fileDiff(dir, 'a.txt'), /-two\n\+TWO/);
});

test('status: empty repo (no HEAD), a folder that is not a repo, a folder outside home', async () => {
  const dir = repo({});
  writeFileSync(join(dir, 'first.txt'), 'hi\n');
  const s = await g.status(dir);
  assert.equal(s.head, null);
  assert.equal(s.branch, 'main');
  assert.deepEqual(s.files, [{ path: 'first.txt', status: 'A', add: 1, del: 0 }]);
  assert.match(await g.fileDiff(dir, 'first.txt'), /\+hi/);
  const plain = join(HOME, 'plain');
  mkdirSync(plain);
  assert.equal((await g.status(plain)).root, null);
  const outside = mkdtempSync(join(tmpdir(), 'relay-outside-'));
  sh(outside, 'init', '-q');
  assert.equal(await g.repoRoot(outside), null);       // a repo, but not under home
});

test('paths must stay inside the repo', () => {
  const root = join(HOME, 'r');
  assert.equal(g.safePath(root, 'src/a.ts'), 'src/a.ts');
  assert.equal(g.safePath(root, '../x'), null);
  assert.equal(g.safePath(root, 'src/../../x'), null);
  assert.equal(g.safePath(root, '/etc/passwd'), null);
  assert.equal(g.safePath(root, '.git/config'), null);
  assert.equal(g.safePath(root, ''), null);
  assert.ok(!g.SHA.test('HEAD') && !g.SHA.test('abc') && !g.SHA.test('--output=x') && g.SHA.test('4b825dc'));
});

test('a turn: diff numbers, revert puts files back and removes added ones', async () => {
  const dir = repo();
  writeFileSync(join(dir, 'b.txt'), 'bee (edited before the turn)\n'); // uncommitted work from before
  const from = await g.snapshot(dir);
  writeFileSync(join(dir, 'a.txt'), 'one\n2\n3\nthree\n');
  mkdirSync(join(dir, 'src', 'deep'), { recursive: true });
  writeFileSync(join(dir, 'src', 'deep', 'added.ts'), 'export {};\n');
  rmSync(join(dir, 'gone.txt'));
  const to = await g.snapshot(dir);
  const c = await g.treeDiff(dir, from, to);
  assert.deepEqual(byPath(c.files), {
    'a.txt': { path: 'a.txt', status: 'M', add: 2, del: 1 },
    'src/deep/added.ts': { path: 'src/deep/added.ts', status: 'A', add: 1, del: 0 },
    'gone.txt': { path: 'gone.txt', status: 'D', add: 0, del: 1 },
  });
  const before = indexState(dir);
  const reverted = await g.revert(dir, from, to, c.files);
  assert.deepEqual(reverted.sort(), ['a.txt', 'gone.txt', 'src/deep/added.ts']);
  assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'one\ntwo\nthree\n');
  assert.equal(readFileSync(join(dir, 'gone.txt'), 'utf8'), 'bye\n');
  assert.ok(!existsSync(join(dir, 'src')));                                  // added file and its new folders gone
  assert.equal(readFileSync(join(dir, 'b.txt'), 'utf8'), 'bee (edited before the turn)\n'); // not the turn's: kept
  assert.equal(await g.snapshot(dir), from);
  assert.equal(indexState(dir), before);
});

test('revert refuses when a file changed after the turn', async () => {
  const dir = repo();
  const from = await g.snapshot(dir);
  writeFileSync(join(dir, 'a.txt'), 'turn\n');
  writeFileSync(join(dir, 'b.txt'), 'turn\n');
  const to = await g.snapshot(dir);
  const { files } = await g.treeDiff(dir, from, to);
  writeFileSync(join(dir, 'b.txt'), 'user edited later\n');
  await assert.rejects(g.revert(dir, from, to, files), (e: any) => e.statusCode === 409 && e.conflicts.join() === 'b.txt');
  assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'turn\n'); // nothing touched
});

test('revert a rename', async () => {
  const dir = repo();
  const from = await g.snapshot(dir);
  renameSync(join(dir, 'a.txt'), join(dir, 'renamed.txt'));
  const to = await g.snapshot(dir);
  const { files } = await g.treeDiff(dir, from, to);
  assert.deepEqual(files, [{ path: 'renamed.txt', status: 'R', add: 0, del: 0, old: 'a.txt' }]);
  await g.revert(dir, from, to, files);
  assert.ok(existsSync(join(dir, 'a.txt')) && !existsSync(join(dir, 'renamed.txt')));
});

test('commit a turn: only its paths, as the turn left them; other staged work stays staged', async () => {
  const dir = repo();
  writeFileSync(join(dir, 'b.txt'), 'user staged this\n');
  sh(dir, 'add', 'b.txt');
  const from = await g.snapshot(dir);
  writeFileSync(join(dir, 'a.txt'), 'turn\n');
  writeFileSync(join(dir, 'made.txt'), 'new\n');
  rmSync(join(dir, 'gone.txt'));
  const to = await g.snapshot(dir);
  const { files } = await g.treeDiff(dir, from, to);
  writeFileSync(join(dir, 'a.txt'), 'turn\nand a later edit\n');
  const sha = await g.commitTurn(dir, to, files, 'Turn work');
  assert.match(sha, /^[0-9a-f]{7,}$/);
  assert.equal(sh(dir, 'log', '-1', '--format=%s'), 'Turn work\n');
  assert.deepEqual(sh(dir, 'show', '--name-status', '--format=', 'HEAD').trim().split('\n').sort(), ['A\tmade.txt', 'D\tgone.txt', 'M\ta.txt']);
  assert.equal(sh(dir, 'show', 'HEAD:a.txt'), 'turn\n');              // the turn's version, not the later edit
  assert.equal(sh(dir, 'diff', '--cached', '--name-only'), 'b.txt\n'); // user's staged work untouched
  assert.equal(sh(dir, 'status', '--porcelain'), ' M a.txt\nM  b.txt\n');
  await assert.rejects(g.commitTurn(dir, to, files, 'again'), (e: any) => e.statusCode === 409);
});

test('commit a turn in an empty repo', async () => {
  const dir = repo({});
  const from = await g.snapshot(dir);
  writeFileSync(join(dir, 'x.txt'), 'x\n');
  const to = await g.snapshot(dir);
  const { files } = await g.treeDiff(dir, from, to);
  await g.commitTurn(dir, to, files, 'first');
  assert.equal(sh(dir, 'status', '--porcelain'), '');
});

test('commit all, then nothing to commit', async () => {
  const dir = repo();
  writeFileSync(join(dir, 'a.txt'), 'changed\n');
  writeFileSync(join(dir, 'untracked.txt'), 'u\n');
  await g.commitAll(dir, 'All of it');
  assert.equal(sh(dir, 'status', '--porcelain'), '');
  assert.equal(sh(dir, 'log', '-1', '--format=%s'), 'All of it\n');
  await assert.rejects(g.commitAll(dir, 'again'), /Nothing to commit/);
});

test('commit without a git identity returns git\'s own message', async () => {
  const dir = repo();
  writeFileSync(join(dir, 'a.txt'), 'changed\n');
  const cfg = readFileSync(join(HOME, '.gitconfig'), 'utf8');
  writeFileSync(join(HOME, '.gitconfig'), '[init]\n\tdefaultBranch = main\n');
  process.env.GIT_COMMITTER_EMAIL = ''; // no fallback to user@host
  const before = indexState(dir);
  try {
    await assert.rejects(g.commitAll(dir, 'x'), (e: any) => e.statusCode === 409 && /tell me who you are|email|identity/i.test(e.message));
    assert.equal(indexState(dir), before); // a failed commit leaves the user's staging alone
  }
  finally { writeFileSync(join(HOME, '.gitconfig'), cfg); delete process.env.GIT_COMMITTER_EMAIL; }
});

test('worktrees are listed, the current one marked', async () => {
  const dir = repo();
  const wt = join(HOME, `wt${n++}`);
  sh(dir, 'worktree', 'add', '-q', wt, '-b', 'feature');
  writeFileSync(join(wt, 'only-here.txt'), 'w\n');
  const s = await g.status(wt);
  assert.equal(s.root, wt);
  assert.equal(s.branch, 'feature');
  assert.deepEqual(s.worktrees, [{ path: dir, branch: 'main', current: false }, { path: wt, branch: 'feature', current: true }]);
  assert.deepEqual(s.files.map((f) => f.path), ['only-here.txt']);
  assert.deepEqual((await g.status(dir)).files, []);
});

test('a huge diff is cut at 1 MB', async () => {
  const dir = repo();
  writeFileSync(join(dir, 'big.txt'), 'x'.repeat(100) .concat('\n').repeat(15_000));
  const d = await g.fileDiff(dir, 'big.txt');
  assert.ok(d.length < g.DIFF_CAP + 100);
  assert.match(d, /… diff truncated\n$/);
});

test('snapshots leave out untracked files over 10 MB', async () => {
  const dir = repo();
  writeFileSync(join(dir, 'small.txt'), 'hi\n');
  writeFileSync(join(dir, 'video.bin'), Buffer.alloc(11 * 1024 * 1024));
  const s = await g.status(dir);
  assert.deepEqual(s.files.map((f) => f.path).sort(), ['small.txt']);
});

test('commit all leaves out untracked files over 10 MB, like the list', async () => {
  const dir = repo();
  writeFileSync(join(dir, 'small.txt'), 'hi\n');
  writeFileSync(join(dir, 'video.bin'), Buffer.alloc(11 * 1024 * 1024));
  await g.commitAll(dir, 'all');
  assert.equal(sh(dir, 'status', '--porcelain'), '?? video.bin\n');
});

test('a snapshot sees a same-size edit made in the same second as the index entry (racy git)', async () => {
  const dir = repo({ 'a.txt': 'one\n' });
  sh(dir, 'config', 'core.trustctime', 'false'); // ctime can't be set back; this stands in for "same second"
  const past = new Date(1e12), a = join(dir, 'a.txt');
  utimesSync(a, past, past);
  sh(dir, 'update-index', '--refresh');
  utimesSync(join(dir, '.git', 'index'), past, past); // index written in that same second
  writeFileSync(a, 'two\n');
  utimesSync(a, past, past);
  assert.notEqual(await g.snapshot(dir), sh(dir, 'rev-parse', 'HEAD^{tree}').trim());
});
