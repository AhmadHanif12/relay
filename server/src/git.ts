// Git for the Changes view and per-turn review. Every call is execFile (no shell) with a timeout.
// Snapshots use a throwaway copy of the index, so the user's staged state is never touched.
import { execFile } from 'node:child_process';
import { cpSync, existsSync, lstatSync, rmSync, rmdirSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, relative, isAbsolute, dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { insideRoot } from './fsguard.js';

export type FileChange = { path: string; status: 'A' | 'M' | 'D' | 'R'; add: number | null; del: number | null; old?: string };
export type Changes = { files: FileChange[]; truncated?: boolean };
export const SHA = /^[0-9a-f]{7,64}$/;
const MAX_FILES = 300;
export const DIFF_CAP = 1024 * 1024;

type Opts = { env?: Record<string, string>; input?: string; timeout?: number; cap?: number };
/** statusCode: Fastify's error handler answers with it and the message. */
export class GitError extends Error { constructor(msg: string, public statusCode = 409) { super(msg); } }

/** Runs git in `cwd`. Rejects with git's own message. With `cap`, a too-long output is cut instead of failing. */
export function git(cwd: string, args: string[], o: Opts = {}): Promise<string> {
  return new Promise((done, fail) => {
    const c = execFile('git', args, {
      cwd, timeout: o.timeout ?? 20_000, maxBuffer: o.cap ?? 64 * 1024 * 1024, encoding: 'utf8', windowsHide: true,
      // Literal pathspecs: a file named ":(glob)*" is just a file. No prompts, no lock on the real index for reads.
      env: { ...process.env, GIT_LITERAL_PATHSPECS: '1', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C', ...o.env },
    }, (err, out, errOut) => {
      if (err && o.cap && (err as any).code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return done(out);
      if (err) return fail(new GitError((errOut || out || err.message).trim().split('\n').slice(-10).join('\n')));
      done(out);
    });
    c.stdin?.on('error', () => {}); // git may exit without reading stdin (EPIPE); the exit code tells what happened
    c.stdin?.end(o.input);
  });
}

/** Repo toplevel containing `dir` (real path), or null if not a repo, git is missing, or the repo isn't under the allowed roots. */
export async function repoRoot(dir: string): Promise<string | null> {
  try { return insideRoot((await git(dir, ['rev-parse', '--show-toplevel'])).trim()); } catch { return null; }
}

const emptyTree = (root: string) => git(root, ['hash-object', '-t', 'tree', '--stdin']).then((s) => s.trim());
const headTree = async (root: string) => { try { return (await git(root, ['rev-parse', '--verify', '-q', 'HEAD^{tree}'])).trim(); } catch { return emptyTree(root); } };

/** Runs `fn` with GIT_INDEX_FILE pointing at a temp index (a copy of the real one when `copy`), removed after. */
async function withTempIndex<T>(root: string, copy: boolean, fn: (env: Record<string, string>) => Promise<T>): Promise<T> {
  const tmp = join(tmpdir(), `relay-index-${randomUUID()}`);
  try {
    if (copy) {
      const real = resolve(root, (await git(root, ['rev-parse', '--git-path', 'index'])).trim());
      // The copy keeps stat info, so `add -A` only rehashes what changed. It keeps the index's mtime too: git trusts an
      // entry's stat only if older than the index file (to the second), so a fresh mtime would hide a same-size edit
      // made in the same second as the entry ("racy git").
      if (existsSync(real)) cpSync(real, tmp, { preserveTimestamps: true });
    }
    return await fn({ GIT_INDEX_FILE: tmp });
  } finally { rmSync(tmp, { force: true }); rmSync(`${tmp}.lock`, { force: true }); }
}

/** Tree SHA of the working tree as it is now: tracked and untracked files, ignored ones left out. */
// ponytail: untracked files over 10 MB are left out (a dropped-in video or dataset would otherwise be copied
// into .git/objects every turn), and more than 5000 untracked files (e.g. a repo at ~) means no snapshot.
const BIG = 10 * 1024 * 1024, MAX_UNTRACKED = 5000;
async function stageAll(root: string, env: Record<string, string>): Promise<string> {
  await git(root, ['add', '-u'], { env });
  const untracked = split0(await git(root, ['ls-files', '-o', '--exclude-standard', '-z'], { env })).filter(Boolean);
  if (untracked.length > MAX_UNTRACKED) throw new GitError('too many untracked files');
  const small = untracked.filter((p) => { try { const s = lstatSync(join(root, p)); return !s.isFile() || s.size <= BIG; } catch { return false; } });
  if (small.length) await git(root, ['add', '--pathspec-from-file=-', '--pathspec-file-nul'], { env, input: small.join('\0') });
  return (await git(root, ['write-tree'], { env })).trim();
}
export const snapshot = (root: string) => withTempIndex(root, true, (env) => stageAll(root, env));

/** Snapshot of the repo containing `dir`, or null (not a repo, no git, any error). Never throws. */
export async function snapshotOf(dir: string): Promise<{ root: string; tree: string } | null> {
  try {
    const root = await repoRoot(dir);
    return root ? { root, tree: await snapshot(root) } : null;
  } catch { return null; }
}

const split0 = (s: string) => s.split('\0');

/** Files that differ between two trees, with line counts (null = binary). Renames detected. */
export async function treeDiff(root: string, from: string, to: string): Promise<Changes> {
  const [ns, num] = await Promise.all([
    git(root, ['diff-tree', '-r', '-M', '--name-status', '-z', from, to]),
    git(root, ['diff-tree', '-r', '-M', '--numstat', '-z', from, to]),
  ]);
  const counts = new Map<string, [number | null, number | null]>();
  for (let p = split0(num), i = 0; i < p.length - 1; i++) {
    const m = /^(-|\d+)\t(-|\d+)\t(.*)$/s.exec(p[i]);
    if (!m) continue;
    const path = m[3] === '' ? (i += 2, p[i]) : m[3]; // rename: "a\td\t\0old\0new"
    counts.set(path, [m[1] === '-' ? null : Number(m[1]), m[2] === '-' ? null : Number(m[2])]);
  }
  const files: FileChange[] = [];
  for (let p = split0(ns), i = 0; i < p.length - 1; i++) {
    const s = p[i][0];
    const old = s === 'R' || s === 'C' ? p[++i] : undefined;
    const path = p[++i];
    const [add, del] = counts.get(path) ?? [null, null];
    const status = s === 'A' || s === 'D' ? s : s === 'R' ? 'R' : s === 'C' ? 'A' : 'M';
    files.push({ path, status, add, del, ...(status === 'R' ? { old } : {}) });
  }
  return files.length > MAX_FILES ? { files: files.slice(0, MAX_FILES), truncated: true } : { files };
}

/** Every path a change touches (both sides of a rename). */
export const pathsOf = (files: FileChange[]) => [...new Set(files.flatMap((f) => (f.old ? [f.old, f.path] : [f.path])))];

/** A repo-relative path that stays inside the repo, in git's form; null otherwise. */
export function safePath(root: string, p: string): string | null {
  if (!p || p.includes('\0') || isAbsolute(p)) return null;
  const rel = relative(root, resolve(root, p));
  return rel && !rel.startsWith('..') && !isAbsolute(rel) && rel.split(/[\\/]/)[0] !== '.git' ? rel.split('\\').join('/') : null;
}

/** The branch checked out, null when detached. Not --short: with a tag of the same name that gives "heads/<branch>". */
export const currentBranch = (root: string) => git(root, ['symbolic-ref', '-q', 'HEAD']).then((s) => s.trim().replace(/^refs\/heads\//, '') || null, () => null);

/** Uncommitted state of the repo containing `dir` (working tree incl. untracked vs HEAD) plus branch and worktrees. */
export async function status(dir: string) {
  const root = await repoRoot(dir);
  if (!root) return { root: null, branch: null, head: null, worktrees: [], files: [] };
  const [branch, head, wt, base, now] = await Promise.all([
    currentBranch(root),
    git(root, ['rev-parse', '--verify', '-q', 'HEAD']).then((s) => s.trim() || null, () => null),
    git(root, ['worktree', 'list', '--porcelain', '-z']).catch(() => ''),
    headTree(root), snapshot(root),
  ]);
  const worktrees: { path: string; branch: string | null; current: boolean }[] = [];
  for (const line of split0(wt)) {
    if (line.startsWith('worktree ')) {
      const path = line.slice(9);
      let real = path;
      try { real = realpathSync(path); } catch { /* prunable: listed anyway */ }
      worktrees.push({ path, branch: null, current: real === root });
    } else if (line.startsWith('branch ') && worktrees.length) worktrees.at(-1)!.branch = line.slice(7).replace(/^refs\/heads\//, '');
  }
  return { root, branch, head, worktrees, ...(await treeDiff(root, base, now)) };
}

/** Unified diff of one file: between two trees, or (no trees) working tree vs HEAD. Capped at 1 MB. */
export async function fileDiff(root: string, path: string, from?: string, to?: string): Promise<string> {
  const a = from ?? await headTree(root), b = to ?? await snapshot(root);
  const out = await git(root, ['diff-tree', '-p', '-M', '--no-color', a, b, '--', path], { cap: DIFF_CAP + 1 });
  return out.length > DIFF_CAP ? `${out.slice(0, DIFF_CAP)}\n… diff truncated\n` : out;
}

/** Whole diff between two trees as text, cut at `max` chars (for briefs). */
export async function treePatch(root: string, from: string, to: string, max: number): Promise<string> {
  const out = await git(root, ['diff-tree', '-p', '-M', '--no-color', from, to], { cap: max + 1 });
  return out.length > max ? `${out.slice(0, max)}\n… diff truncated\n` : out;
}

const inTree = async (root: string, tree: string, paths: string[]) =>
  new Set(paths.length ? split0(await git(root, ['ls-tree', '-r', '-z', '--name-only', tree, '--', ...paths])).filter(Boolean) : []);

/**
 * Puts a turn's files back as they were at `from` (files the turn added are deleted). Refuses with the list of
 * files changed since the turn (compared with `to`). The real index is not touched.
 */
export async function revert(root: string, from: string, to: string, files: FileChange[]): Promise<string[]> {
  const paths = pathsOf(files);
  if (!paths.every((p) => safePath(root, p) === p)) throw new GitError('bad path in change set', 400);
  const conflicts = split0(await git(root, ['diff-tree', '-r', '--name-only', '-z', to, await snapshot(root), '--', ...paths])).filter(Boolean);
  if (conflicts.length) throw Object.assign(new GitError('Some files changed after this turn'), { conflicts });
  const keep = await inTree(root, from, paths);
  await withTempIndex(root, false, async (env) => {
    await git(root, ['read-tree', from], { env });
    if (keep.size) await git(root, ['checkout-index', '-f', '-z', '--stdin'], { env, input: [...keep].join('\0') });
  });
  for (const p of paths) if (!keep.has(p)) {
    rmSync(join(root, p), { force: true });
    // Folders the turn created, now empty.
    for (let d = dirname(join(root, p)); d !== root && d.startsWith(root); d = dirname(d)) { try { rmdirSync(d); } catch { break; } }
  }
  return paths;
}

const shortHead = async (root: string) => (await git(root, ['rev-parse', '--short', 'HEAD'])).trim();

/** Commits exactly a turn's files as the turn left them (`to`); anything else staged stays staged. Returns the short SHA. */
export async function commitTurn(root: string, to: string, files: FileChange[], message: string): Promise<string> {
  const paths = pathsOf(files);
  if (!paths.every((p) => safePath(root, p) === p)) throw new GitError('bad path in change set', 400);
  const present = split0(await git(root, ['ls-tree', '-r', '-z', to, '--', ...paths])).filter(Boolean);
  const have = new Set(present.map((l) => l.slice(l.indexOf('\t') + 1)));
  const zero = '0'.repeat(to.length === 64 ? 64 : 40);
  const info = [...present, ...paths.filter((p) => !have.has(p)).map((p) => `0 ${zero}\t${p}`)].join('\0') + '\0';
  await withTempIndex(root, false, async (env) => {
    const head = await git(root, ['rev-parse', '--verify', '-q', 'HEAD']).then(() => true, () => false);
    if (head) await git(root, ['read-tree', 'HEAD'], { env });
    await git(root, ['update-index', '-z', '--index-info'], { env, input: info });
    await git(root, ['commit', '-q', '-m', message], { env, timeout: 120_000 }); // hooks run, git's messages come back as-is
  });
  // The real index still has the old versions of these paths: bring just them up to the new HEAD.
  await git(root, ['reset', '-q', 'HEAD', '--', ...paths]).catch(() => {});
  return shortHead(root);
}

/** Commits everything uncommitted in the repo (Changes view "Commit all"). */
// Exactly what the Changes view listed (no huge untracked files), staged in a copy of the index: a failed commit
// (no identity, a hook) leaves the user's staging as it was.
export async function commitAll(root: string, message: string): Promise<string> {
  const base = await headTree(root);
  await withTempIndex(root, true, async (env) => {
    if ((await stageAll(root, env)) === base) throw new GitError('Nothing to commit');
    await git(root, ['commit', '-q', '-m', message], { env, timeout: 120_000 });
  });
  await git(root, ['reset', '-q']).catch(() => {}); // real index = new HEAD, as after `git add -A && git commit`
  return shortHead(root);
}
