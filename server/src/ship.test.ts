// Push, pull request and CI (ship.ts) through the HTTP routes. The remotes are local bare repos: an ssh stand-in serves
// "git@github.com:…" from one, and a fake gh answers with the JSON the real one gives. Nothing reaches GitHub.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { randomUUID } from 'node:crypto';

const HOME = realpathSync(mkdtempSync(join(tmpdir(), 'relay-ship-'))), BIN = join(HOME, 'bin'), BARE = join(HOME, 'github.git'), GH = join(HOME, 'gh');
for (const d of [BIN, GH]) mkdirSync(d);
Object.assign(process.env, { HOME, RELAY_DATA: join(HOME, 'data'), RELAY_OWNER: 'me@example.com', PORT: '0', CODEX_BIN: 'false', RELAY_TS_BIN: 'false', RELAY_MAX_LIVE: '-1', /* no Claude can start */ GIT_CONFIG_NOSYSTEM: '1',
  PATH: `${BIN}${delimiter}${process.env.PATH}`, GIT_SSH_COMMAND: join(BIN, 'fakessh') });
for (const k of ['RELAY_SOCKET', 'RELAY_PREVIEW_SOCKET', 'XDG_CONFIG_HOME', 'GH_TOKEN', 'GITHUB_TOKEN']) delete process.env[k];
writeFileSync(join(HOME, '.gitconfig'), '[user]\n\tname = Test\n\temail = t@example.com\n[init]\n\tdefaultBranch = main\n[commit]\n\tgpgsign = false\n');
const script = (name: string, body: string) => { writeFileSync(join(BIN, name), body); chmodSync(join(BIN, name), 0o755); };
script('fakessh', `#!/bin/sh
[ -f "${HOME}/noauth" ] && { echo "git@github.com: Permission denied (publickey)." >&2; exit 255; }
for a; do cmd="$a"; done
case "$cmd" in *up/app*) exec \${cmd%% *} "${HOME}/up.git";; esac
exec \${cmd%% *} "${BARE}"
`);
// Reads what to answer from files; writes down its arguments and stdin.
script('gh', `#!${process.execPath}
const fs = require('fs'), a = process.argv.slice(2), d = ${JSON.stringify(GH)}, has = (f) => fs.existsSync(d + '/' + f), read = (f) => fs.readFileSync(d + '/' + f, 'utf8');
fs.appendFileSync(d + '/calls', JSON.stringify(a) + '\\n');
if (has('loggedout')) { console.error('To get started with GitHub CLI, please run:  gh auth login'); process.exit(4); }
if (a[0] === 'auth') process.exit(1);
if (a[1] === 'list') console.log(has('prs') ? read('prs') : '[]');
else if (a[1] === 'create') { fs.writeFileSync(d + '/body', fs.readFileSync(0)); console.log('\\nhttps://github.com/acme/app/pull/7'); }
else if (a[1] === 'graphql') console.log(JSON.stringify({ data: { repository: { object: { statusCheckRollup: has('checks') ? { contexts: { nodes: JSON.parse(read('checks')) } } : null } } } }));
else if (/\\/actions\\/jobs\\/\\d+\\/logs$/.test(a.at(-1))) console.log(read('log'));
else { console.error('unexpected gh ' + a.join(' ')); process.exit(1); }
`);
const { app } = await import('./index.ts');
const { emit, subscribeNotices } = await import('./runner.ts');
const { sessions, events } = await import('./db.ts');
const { pace, checksOf, clean, fixPrompt, prefill, pushError, repoOf, trimLog } = await import('./ship.ts');
after(async () => { await app.close(); rmSync(HOME, { recursive: true, force: true }); });

const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const api = async (method: 'GET' | 'POST', url: string, payload?: object) => {
  const r = await app.inject({ method, url, payload, headers: { 'tailscale-user-login': 'me@example.com' } });
  return { status: r.statusCode, ...r.json() };
};
const at = (path: string, dir: string, more = '') => api('GET', `/api/git/${path}?dir=${encodeURIComponent(dir)}${more}`);
const commit = (dir: string, file: string, text: string, ...msg: string[]) => { writeFileSync(join(dir, file), text); sh(dir, 'add', '-A'); sh(dir, 'commit', '-q', ...msg.flatMap((m) => ['-m', m])); };
const until = async (what: string, f: () => unknown) => { for (let i = 0; i < 200; i++) { if (f()) return; await new Promise((r) => setTimeout(r, 25)); } throw new Error(`never: ${what}`); };
const set = (f: string, v: unknown) => writeFileSync(join(GH, f), typeof v === 'string' ? v : JSON.stringify(v));
const calls = () => readFileSync(join(GH, 'calls'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[]);
const session = (cwd: string) => { const id = randomUUID(); sessions.create({ id, cwd, title: 'Ship it', agent: 'codex', model: 'gpt-5', permission_mode: 'acceptEdits', effort: null, compact_window: null }); return id; };
const run = (name: string, conclusion: string, job: number, more = {}) => ({ __typename: 'CheckRun', name, status: conclusion ? 'COMPLETED' : 'IN_PROGRESS', conclusion,
  detailsUrl: `https://github.com/acme/app/actions/runs/1/job/${job}`, startedAt: '2026-01-01T00:00:00Z', checkSuite: { workflowRun: { workflow: { name: 'CI' } } }, ...more });

execFileSync('git', ['init', '-q', '--bare', BARE]);
const repo = join(HOME, 'app');
mkdirSync(repo); sh(repo, 'init', '-q'); sh(repo, 'remote', 'add', 'origin', 'git@github.com:acme/app.git');
commit(repo, 'a.txt', 'a\n', 'Start');

test('push: shows the target, pushes only what was confirmed, sets the upstream, says why it was refused', async () => {
  let t = await at('push', repo);
  assert.deepEqual([t.remote, t.url, t.branch, t.isNew, t.isDefault, t.ahead], ['origin', 'git@github.com:acme/app.git', 'main', true, true, 1]); // first push of an empty remote
  assert.equal((await api('POST', '/api/git/push', { dir: repo, ...t })).status, 200);
  assert.equal(sh(repo, 'config', 'branch.main.merge'), 'refs/heads/main');

  sh(repo, 'switch', '-qc', 'feat/x');
  sh(repo, 'tag', '-am', 'v1', 'v1'); sh(repo, 'config', 'push.followTags', 'true');
  commit(repo, 'b.txt', 'b\n', 'Add b', 'Why b.\n\nCo-Authored-By: Claude <noreply@anthropic.com>');
  t = await at('push', repo);
  assert.deepEqual([t.branch, t.isNew, t.isDefault, t.ahead], ['feat/x', true, false, 1]);
  for (const wrong of [{ head: '0'.repeat(40) }, { branch: 'main' }, { remote: '--exec=touch x' }, { url: 'git@github.com:evil/app.git' }, { remote: undefined }]) {
    const r = await api('POST', '/api/git/push', { dir: repo, ...t, ...wrong });
    assert.equal(r.status, 409); assert.match(r.error, /changed since you confirmed/);
  }
  assert.equal(sh(BARE, 'for-each-ref', '--format=%(refname)'), 'refs/heads/main');
  assert.equal((await api('POST', '/api/git/push', { dir: repo, ...t })).status, 200);
  assert.equal(sh(BARE, 'for-each-ref', '--format=%(refname)'), 'refs/heads/feat/x\nrefs/heads/main'); // and no tag
  t = await at('push', repo);
  assert.deepEqual([t.isNew, t.ahead, t.behind], [false, 0, 0]);

  // Someone else pushed first: never overwritten, even when the config says to force.
  const other = join(HOME, 'other'); execFileSync('git', ['clone', '-q', '-b', 'feat/x', BARE, other]);
  commit(other, 'c.txt', 'c\n', 'Theirs'); sh(other, 'push', '-q');
  const theirs = sh(BARE, 'rev-parse', 'feat/x');
  sh(repo, 'config', 'remote.origin.push', '+refs/heads/*:refs/heads/*');
  commit(repo, 'd.txt', 'd\n', 'Mine');
  let r = await api('POST', '/api/git/push', { dir: repo, ...(await at('push', repo)) });
  assert.equal(r.status, 409); assert.match(r.error, /origin has commits on feat\/x that this computer doesn't/);
  assert.equal(sh(BARE, 'rev-parse', 'feat/x'), theirs);
  sh(repo, 'pull', '-q', '--rebase', 'origin', 'feat/x');

  writeFileSync(join(HOME, 'noauth'), '');
  r = await api('POST', '/api/git/push', { dir: repo, ...(await at('push', repo)) });
  assert.match(r.error, /didn't accept this computer's login[^]*Permission denied \(publickey\)/);
  rmSync(join(HOME, 'noauth'));

  const hook = join(repo, '.git/hooks/pre-push');
  writeFileSync(hook, '#!/bin/sh\nprintf "\\033[31mlint: 2 errors\\033[0m\\n"\nexit 1\n'); chmodSync(hook, 0o755);
  r = await api('POST', '/api/git/push', { dir: repo, ...(await at('push', repo)) });
  assert.equal(r.error, 'lint: 2 errors');
  writeFileSync(hook, `#!/bin/sh\necho checking\nsleep 5; touch "${HOME}/still-ran"\n`); // never answers: stopped, with what it started
  pace.push = 400;
  const began = Date.now();
  r = await api('POST', '/api/git/push', { dir: repo, ...(await at('push', repo)) });
  pace.push = 150_000;
  assert.match(r.error, /didn't finish in time[^]*checking/);
  assert.ok(Date.now() - began < 4000);
  assert.throws(() => execFileSync('pgrep', ['-f', `${repo}/.git/hooks/pre-push|${BARE}`]), 'left running');
  rmSync(hook);
  assert.equal((await api('POST', '/api/git/push', { dir: repo, ...(await at('push', repo)) })).status, 200);

  sh(repo, 'checkout', '-q', '--detach');
  assert.match((await at('push', repo)).error, /detached/);
  sh(repo, 'switch', '-q', 'feat/x');
  assert.equal((await at('push', '/etc')).status, 400);
});

test('all changes on the branch: committed and not, against its base', async () => {
  writeFileSync(join(repo, 'new.txt'), 'n\n');
  const b = await at('branch', repo);
  assert.deepEqual([b.base, b.commits], ['main', 3]);
  assert.deepEqual(b.files.map((f: any) => f.path), ['b.txt', 'c.txt', 'd.txt', 'new.txt']);
  assert.equal((await at('branch', repo, '&base=--output=x')).base, 'main'); // not a branch there: ignored
  rmSync(join(repo, 'new.txt'));
});

test('pull request: prefilled, created with exact arguments, an existing one shown; no gh or no GitHub said plainly', async () => {
  let p = await at('pr', repo);
  assert.deepEqual([p.pr, p.repo, p.bases, p.title, p.body, p.isBase], [null, 'acme/app', ['main'], 'Add b', '- Add b\n- Theirs\n- Mine', false]);
  const t = await at('push', repo), ask = { dir: repo, branch: t.branch, head: t.head, base: 'main', title: '--web $(touch x)', body: 'Text\n`x`', draft: true };
  assert.equal((await api('POST', '/api/git/pr', { ...ask, title: ' ' })).status, 400);
  assert.equal((await api('POST', '/api/git/pr', { ...ask, base: 'nope' })).status, 400);
  assert.equal((await api('POST', '/api/git/pr', { ...ask, head: 'x' })).status, 409);
  const made = await api('POST', '/api/git/pr', ask);
  assert.deepEqual([made.pr.number, made.pr.url, made.existing], [7, 'https://github.com/acme/app/pull/7', false]);
  assert.deepEqual(calls().at(-1), ['pr', 'create', '--repo', 'github.com/acme/app', '--head=feat/x', '--base=main', '--title=--web $(touch x)', '--body-file=-', '--draft']);
  assert.equal(readFileSync(join(GH, 'body'), 'utf8'), 'Text\n`x`');

  commit(repo, 'e.txt', 'e\n', 'Not pushed');
  assert.match((await api('POST', '/api/git/pr', { ...ask, head: sh(repo, 'rev-parse', 'HEAD') })).error, /Push first/);
  sh(repo, 'reset', '-q', '--hard', 'HEAD~');

  const pr = { number: 7, title: 'T', url: 'https://github.com/acme/app/pull/7', isDraft: false, baseRefName: 'main', headRepositoryOwner: { login: 'acme' },
    statusCheckRollup: [run('test', 'FAILURE', 1), run('lint', 'SUCCESS', 2), run('build', '', 3)] };
  set('prs', [{ ...pr, number: 6, headRepositoryOwner: { login: 'someone' } }, pr]);
  p = await at('pr', repo);
  assert.deepEqual([p.pr.number, p.pr.checks], [7, { total: 3, pending: 1, failed: ['CI / test'] }]);
  const n = calls().length;
  assert.equal((await api('POST', '/api/git/pr', ask)).existing, true);
  assert.ok(!calls().slice(n).some((c) => c[1] === 'create'));
  rmSync(join(GH, 'prs'));

  set('loggedout', '');
  assert.match((await at('pr', repo)).error, /isn't logged in[^]*gh auth login[^]*Pushing works/);
  rmSync(join(GH, 'loggedout'));
  const local = join(HOME, 'local'); execFileSync('git', ['clone', '-q', BARE, local]);
  assert.match((await at('pr', local)).error, /isn't GitHub[^]*Pushing works/);
  assert.equal((await at('push', local)).branch, 'main');
  const path = process.env.PATH;
  const only = join(HOME, 'only'); mkdirSync(only); execFileSync('ln', ['-s', execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim(), join(only, 'git')]);
  process.env.PATH = only;
  try { assert.match((await at('pr', repo)).error, /gh tool isn't installed/); } finally { process.env.PATH = path; }
});

test('checks after a push: one notification and card, then Fix it sends the names and the log', async () => {
  Object.assign(pace, { first: 30, max: 40, none: 400 });
  const id = session(repo), said: any[] = [], off = subscribeNotices((n) => { if (n.sessionId === id) said.push(n); });
  const cards = () => events.after(id, 0).filter((e) => e.type === 'relay_checks');
  set('checks', [run('test', '', 1), run('lint', 'SUCCESS', 2)]);
  commit(repo, 'f.txt', 'f\n', 'More');
  const push = async () => api('POST', '/api/git/push', { dir: repo, session: id, ...(await at('push', repo)) });
  assert.equal((await push()).status, 200);
  await until('being followed', () => existsSync(join(HOME, 'data/ci-watch.json')) && readFileSync(join(HOME, 'data/ci-watch.json'), 'utf8').includes(id)); // survives a restart
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(said.length, 0);
  set('log', `${'2026-01-01T00:00:00.1234567Z noise\n'.repeat(200)}2026-01-01T00:00:00.1234567Z \x1b[31mexpected 1, got \`\`\`2\x1b[0m\n2026-01-01T00:00:01.1234567Z ##[error]Process completed with exit code 1.\n2026-01-01T00:00:02.1234567Z Cleaning up`);
  set('checks', [run('test', 'FAILURE', 1), run('lint', 'SUCCESS', 2)]);
  await until('failed', () => said.length);
  assert.deepEqual([said[0].kind, said[0].checks, said[0].preview], ['done', true, 'Checks failed on feat/x: CI / test']);
  assert.deepEqual((cards()[0].data as any).failed, ['CI / test']);
  assert.ok(events.shownAfter(id, 0).some((e) => e.type === 'relay_checks'));

  const text = await fixPrompt(id, cards()[0].seq);
  assert.match(text, /branch feat\/x[^]*- CI \/ test \(https[^]*````\n[^]*expected 1, got ```2\n##\[error\]Process completed with exit code 1\.\n````$/);
  assert.ok(text.length < 7000);
  assert.equal((await api('POST', `/api/sessions/${id}/checks/${cards()[0].seq}/fix`)).status, 200);
  assert.ok(events.after(id, 0).some((e) => e.type === 'relay_prompt' && /CI failed/.test((e.data as any).text)));
  assert.match((await api('POST', `/api/sessions/${id}/checks/${cards()[0].seq}/fix`)).error, /Already sent/);
  assert.equal((await api('POST', `/api/sessions/${id}/checks/2/fix`)).status, 404);

  // A pull request on that same commit: what was reported isn't told again, its own check is.
  const t = await at('push', repo);
  await api('POST', '/api/git/pr', { dir: repo, session: id, ...t, base: 'main', title: 'T', body: '' });
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(cards().length, 1);
  set('checks', [run('test', 'FAILURE', 1), run('lint', 'SUCCESS', 2), run('preview', 'SUCCESS', 9)]);
  await until('passed', () => cards().length === 2);
  assert.deepEqual([(cards()[1].data as any).ok, (cards()[1].data as any).pr], [true, 7]);
  await until('no longer followed', () => readFileSync(join(HOME, 'data/ci-watch.json'), 'utf8') === '[]');

  rmSync(join(GH, 'checks')); // no CI at all: given up on, nothing said
  commit(repo, 'g.txt', 'g\n', 'Even more'); await push();
  await until('followed', () => readFileSync(join(HOME, 'data/ci-watch.json'), 'utf8') !== '[]');
  await until('given up', () => readFileSync(join(HOME, 'data/ci-watch.json'), 'utf8') === '[]');
  assert.equal(cards().length, 2);
  off();
});

test('a tag named like the branch: pushed to the branch, and the default one still warned about', async () => {
  const dir = join(HOME, 'tagged'); execFileSync('git', ['clone', '-q', BARE, dir]);
  sh(dir, 'tag', 'main');
  let t = await at('push', dir);
  assert.deepEqual([t.branch, t.isDefault, t.isNew], ['main', true, false]);
  sh(dir, 'switch', '-qc', 'release'); commit(dir, 'r.txt', 'r\n', 'Release'); sh(dir, 'tag', 'release');
  assert.equal((await api('GET', `/api/git?dir=${encodeURIComponent(dir)}`)).branch, 'release');
  t = await at('push', dir);
  assert.equal((await api('POST', '/api/git/push', { dir, ...t })).status, 200);
  assert.equal(sh(BARE, 'for-each-ref', '--format=%(refname) %(objectname)', '--', 'refs/heads/release', 'refs/heads/heads'), `refs/heads/release ${t.head}`);
  assert.equal(sh(dir, 'config', 'branch.release.merge'), 'refs/heads/release');
});

test('a push URL of its own: the pull request goes from there to the repository it reads from', async () => {
  execFileSync('git', ['clone', '-q', '--bare', BARE, join(HOME, 'up.git')]);
  const dir = join(HOME, 'fork'); execFileSync('git', ['clone', '-q', 'git@github.com:up/app.git', dir]);
  sh(dir, 'remote', 'set-url', '--push', 'origin', 'git@github.com:acme/app.git');
  sh(dir, 'switch', '-qc', 'topic'); commit(dir, 't.txt', 't\n', 'Topic');
  const t = await at('push', dir), ask = { dir, ...t, base: 'main', title: 'Topic', body: '' };
  assert.match((await api('POST', '/api/git/pr', ask)).error, /Push first/);
  assert.equal((await api('POST', '/api/git/push', { dir, ...t })).status, 200);
  assert.equal((await at('pr', dir)).repo, 'up/app');
  assert.equal((await api('POST', '/api/git/pr', ask)).status, 200);
  assert.deepEqual(calls().at(-1)!.slice(0, 6), ['pr', 'create', '--repo', 'github.com/up/app', '--head=acme:topic', '--base=main']);
});

test('Fix it: two taps send it once; one that could not be sent can be tried again', async () => {
  set('checks', [run('test', 'FAILURE', 1)]); set('log', 'boom');
  const id = session(repo), failed = { repo: { host: 'github.com', owner: 'acme', name: 'app' }, branch: 'x', sha: 'a'.repeat(40), url: '', ok: false, failed: ['CI / test'], total: 1 };
  const count = (s: string, type: string) => events.after(s, 0).filter((e) => e.type === type).length;
  const fix = (s: string, seq: number) => api('POST', `/api/sessions/${s}/checks/${seq}/fix`);
  const { seq } = emit(id, 'relay_checks', failed)!;
  assert.deepEqual((await Promise.all([fix(id, seq), fix(id, seq)])).map((r) => r.status).sort(), [200, 409]);
  assert.deepEqual([count(id, 'relay_prompt'), count(id, 'relay_checks_sent')], [1, 1]);
  const full = randomUUID();
  sessions.create({ id: full, cwd: repo, title: 'Full', agent: 'claude', model: 'haiku', permission_mode: 'plan', effort: null, compact_window: null });
  const on = emit(full, 'relay_checks', failed)!.seq;
  for (let i = 0; i < 2; i++) assert.equal((await fix(full, on)).status, 429);
  assert.equal(count(full, 'relay_checks_sent'), 0);
});

test('pieces: GitHub URLs, checks, errors, prefill', async () => {
  for (const u of ['https://github.com/a/b.c.git', 'git@github.com:a/b.c', 'ssh://git@github.com/a/b.c.git', 'ssh://git@ssh.github.com:443/a/b.c.git'])
    assert.deepEqual(await repoOf(u), { host: 'github.com', owner: 'a', name: 'b.c' }, u);
  await assert.rejects(repoOf('https://gitlab.com/a/b.git'), /gitlab\.com isn't GitHub/);
  const status = (state: string) => ({ __typename: 'StatusContext', context: 'tide', state, targetUrl: 'javascript:x' });
  assert.deepEqual(checksOf([status('PENDING')]), [{ name: 'tide', url: '', state: 'pending' }]);
  const later = { startedAt: '2026-01-02T00:00:00Z' }, otherRun = { detailsUrl: 'https://github.com/a/b/actions/runs/2/job/9' };
  assert.deepEqual(checksOf([run('t', 'FAILURE', 1), run('t', 'SUCCESS', 2, later)]).map((c) => c.state), ['pass']);           // rerun
  assert.deepEqual(checksOf([run('t', 'FAILURE', 1), run('t', 'SUCCESS', 2, otherRun)]).map((c) => c.state), ['fail', 'pass']); // push and pull_request runs
  assert.deepEqual(checksOf([run('t', 'CANCELLED', 1), run('t', 'SUCCESS', 2, otherRun)]).map((c) => c.state), ['pass']);      // superseded
  assert.equal(clean('fatal: https://me:secret@x.com/a'), 'fatal: https://x.com/a');
  assert.equal(pushError('remote: error: GH006: Protected branch update failed\nTo x\n ! [remote rejected] a -> a (protected branch hook declined)\nerror: failed to push some refs to x', { remote: 'origin', branch: 'a' }),
    'remote: error: GH006: Protected branch update failed\n ! [remote rejected] a -> a (protected branch hook declined)');
  assert.deepEqual(prefill([{ subject: 'Fix Claude Code start', body: 'Why.\n\n🤖 Generated with [Claude Code](https://x)\n\nCo-Authored-By: Claude <a@b>' }]), { title: 'Fix Claude Code start', body: 'Why.' });
  assert.equal(trimLog('2026-01-01T00:00:00Z a\n2026-01-01T00:00:00Z ##[group]x\nb'), 'a\nb');
});
