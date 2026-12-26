// The per-turn hook in runner.ts and the HTTP routes in index.ts, end to end on a real repo (no agent runs).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const HOME = realpathSync(mkdtempSync(join(tmpdir(), 'relay-home-')));
Object.assign(process.env, { HOME, RELAY_DATA: join(HOME, 'data'), RELAY_OWNER: 'me@example.com', PORT: '0', CODEX_BIN: 'false', CLAUDE_BIN: join(HOME, 'claude.mjs'), RELAY_TS_BIN: 'false', GIT_CONFIG_NOSYSTEM: '1' });
delete process.env.RELAY_SOCKET; delete process.env.RELAY_PREVIEW_SOCKET; // a shell inside Relay has the live server's sockets: never touch them
delete process.env.XDG_CONFIG_HOME;
writeFileSync(join(HOME, '.gitconfig'), '[user]\n\tname = Test\n\temail = t@example.com\n[init]\n\tdefaultBranch = main\n[commit]\n\tgpgsign = false\n');
const { app } = await import('./index.ts');
const { relayTool, removeTree, sendPrompt, turnEnded, setStatus, transcriptOf, forgetDeleted, emit } = await import('./runner.ts');
const { sessions, events } = await import('./db.ts');
after(() => app.close());

const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' });
const OWNER = { 'tailscale-user-login': 'me@example.com' };
const api = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: object, headers: Record<string, string> = OWNER) =>
  app.inject({ method, url, payload, headers });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function next(id: string, type: string, afterSeq: number) {
  for (let i = 0; i < 100; i++) {
    const e = events.after(id, afterSeq).find((x) => x.type === type);
    if (e) return e;
    await sleep(50);
  }
  throw new Error(`no ${type}`);
}

const repo = join(HOME, 'proj');
mkdirSync(repo);
sh(repo, 'init', '-q');
writeFileSync(join(repo, 'a.txt'), 'a\n');
writeFileSync(join(repo, 'b.txt'), 'b\n');
sh(repo, 'add', '-A');
sh(repo, 'commit', '-qm', 'init');

test('a turn that changes files gets a relay_changes card; a queued turn starts from where the last one ended', async () => {
  const id = randomUUID();
  sessions.create({ id, cwd: repo, title: 'Fix it', agent: 'codex', model: 'gpt-5', permission_mode: 'acceptEdits', effort: null, compact_window: null });
  sendPrompt(id, 'go');                 // idle -> running: snapshot taken
  await sleep(500);
  writeFileSync(join(repo, 'a.txt'), 'a\nmore\n');
  writeFileSync(join(repo, 'new.txt'), 'n\n');
  turnEnded(id, 'done', false);
  const first = await next(id, 'relay_changes', 0);
  const d1 = first.data as any;
  assert.equal(d1.root, repo);
  assert.deepEqual(d1.files, [{ path: 'a.txt', status: 'M', add: 1, del: 0 }, { path: 'new.txt', status: 'A', add: 1, del: 0 }]);

  setStatus(id, 'running');             // queued turn: no sendPrompt
  writeFileSync(join(repo, 'b.txt'), 'b changed\n');
  turnEnded(id, 'done', false);
  const second = await next(id, 'relay_changes', first.seq);
  const d2 = second.data as any;
  assert.equal(d2.from, d1.to);
  assert.deepEqual(d2.files.map((f: any) => f.path), ['b.txt']);

  setStatus(id, 'running');             // a turn that changes nothing: no card
  turnEnded(id, 'done', false);
  await sleep(500);
  assert.equal(events.after(id, second.seq).filter((e) => e.type === 'relay_changes').length, 0);

  // Diff of one file in that turn.
  const diff = await api('GET', `/api/git/diff?dir=${encodeURIComponent(repo)}&path=b.txt&from=${d2.from}&to=${d2.to}`);
  assert.equal(diff.statusCode, 200);
  assert.match(diff.headers['content-type'] as string, /^text\/plain/);
  assert.match(diff.body, /-b\n\+b changed/);

  // Revert the second turn, once.
  const rv = await api('POST', `/api/sessions/${id}/changes/${second.seq}/revert`);
  assert.equal(rv.statusCode, 200, rv.body);
  assert.deepEqual(rv.json(), { reverted: ['b.txt'] });
  assert.equal(readFileSync(join(repo, 'b.txt'), 'utf8'), 'b\n');
  const done = await next(id, 'relay_changes_done', second.seq);
  assert.deepEqual(done.data, { seq: second.seq, action: 'reverted', files: ['b.txt'] });
  assert.equal((await api('POST', `/api/sessions/${id}/changes/${second.seq}/revert`)).statusCode, 409);
  assert.ok(events.shownAfter(id, 0).some((e) => e.type === 'relay_changes_done'));    // persisted and drawn
  assert.match(transcriptOf(id), /\[The user reverted a turn's changes in Relay: b\.txt\]/); // second opinion / read_session see it

  // Commit the first turn: just its files.
  assert.equal((await api('POST', `/api/sessions/${id}/changes/${first.seq}/commit`, {})).statusCode, 400); // no message
  const cm = await api('POST', `/api/sessions/${id}/changes/${first.seq}/commit`, { message: 'Fix it' });
  assert.equal(cm.statusCode, 200, cm.body);
  const { commit } = cm.json();
  assert.equal(sh(repo, 'rev-parse', '--short', 'HEAD').trim(), commit);
  assert.deepEqual(sh(repo, 'show', '--name-only', '--format=', 'HEAD').trim().split('\n'), ['a.txt', 'new.txt']);
  const done2 = events.after(id, 0).filter((e) => e.type === 'relay_changes_done').at(-1)!;
  assert.deepEqual(done2.data, { seq: first.seq, action: 'committed', commit, files: ['a.txt', 'new.txt'] });

  assert.equal((await api('POST', `/api/sessions/${id}/changes/1/revert`)).statusCode, 404);       // not a changes event
  assert.equal((await api('POST', `/api/sessions/${id}/changes/abc/revert`)).statusCode, 404);
});

test('revert refuses with the conflicting files when they were edited after the turn', async () => {
  const id = randomUUID();
  sessions.create({ id, cwd: repo, title: 't', agent: 'codex', model: 'gpt-5', permission_mode: 'acceptEdits', effort: null, compact_window: null });
  sendPrompt(id, 'go');
  await sleep(500);
  writeFileSync(join(repo, 'a.txt'), 'turn\n');
  turnEnded(id, 'done', false);
  const ch = await next(id, 'relay_changes', 0);
  writeFileSync(join(repo, 'a.txt'), 'me, later\n');
  const r = await api('POST', `/api/sessions/${id}/changes/${ch.seq}/revert`);
  assert.equal(r.statusCode, 409);
  assert.deepEqual(r.json().conflicts, ['a.txt']);
  assert.equal(readFileSync(join(repo, 'a.txt'), 'utf8'), 'me, later\n');
});

test('Changes view: status, one-file diff, commit all; bad input refused', async () => {
  const st = (await api('GET', `/api/git?dir=${encodeURIComponent(repo)}`)).json();
  assert.equal(st.root, repo);
  assert.equal(st.branch, 'main');
  assert.deepEqual(st.files, [{ path: 'a.txt', status: 'M', add: 1, del: 2 }]); // HEAD has "a\nmore\n"
  assert.deepEqual(st.worktrees, [{ path: repo, branch: 'main', current: true }]);
  assert.match((await api('GET', `/api/git/diff?dir=${encodeURIComponent(repo)}&path=a.txt`)).body, /\+me, later/);

  const plain = join(HOME, 'plain');
  mkdirSync(plain);
  assert.equal((await api('GET', `/api/git?dir=${encodeURIComponent(plain)}`)).json().root, null);
  assert.equal((await api('GET', '/api/git?dir=/etc')).statusCode, 400);
  assert.equal((await api('GET', `/api/git?dir=${encodeURIComponent(join(repo, '../../..'))}`)).statusCode, 400);
  assert.equal((await api('GET', '/api/git')).statusCode, 400);
  for (const q of ['path=../outside', 'path=%2Fetc%2Fpasswd', 'path=a.txt&from=HEAD&to=abcdef1', 'path=a.txt&from=abcdef1', 'path=a.txt&from=--output=x&to=abcdef1'])
    assert.equal((await api('GET', `/api/git/diff?dir=${encodeURIComponent(repo)}&${q}`)).statusCode, 400, q);
  assert.equal((await api('GET', `/api/git/diff?dir=${encodeURIComponent(plain)}&path=x`)).statusCode, 400);

  assert.equal((await api('POST', '/api/git/commit', { dir: repo, message: '  ' })).statusCode, 400);
  assert.equal((await api('POST', '/api/git/commit', { dir: '/etc', message: 'x' })).statusCode, 400);
  const c = await api('POST', '/api/git/commit', { dir: repo, message: 'Everything' });
  assert.equal(c.statusCode, 200, c.body);
  assert.equal(sh(repo, 'status', '--porcelain'), '');
  const again = await api('POST', '/api/git/commit', { dir: repo, message: 'Everything' });
  assert.equal(again.statusCode, 409);
  assert.match(again.json().error, /Nothing to commit/);
});

test('owner header required; previews and second opinion validate input', async () => {
  assert.equal((await api('GET', `/api/git?dir=${encodeURIComponent(repo)}`, undefined, {})).statusCode, 403);
  assert.equal((await api('GET', '/api/previews', undefined, {})).statusCode, 403);
  const pv = await api('GET', '/api/previews');
  assert.equal(pv.statusCode, 200);
  assert.ok(Array.isArray(pv.json().ports));
  assert.equal(pv.json().url, undefined);                                   // no serve mapping (tailscale "fails" here)
  assert.match(pv.json().fix, /^tailscale serve --bg --https=8443 http:\/\/127\.0\.0\.1:\d+$/);
  for (const port of [80, 'x', '5173', 70000]) assert.equal((await api('POST', '/api/previews', { port })).statusCode, 400);
  const setup = await api('POST', '/api/previews', { port: 5173 });
  assert.equal(setup.statusCode, 409);
  assert.deepEqual(setup.json(), { error: 'Previews need a one-time setup', fix: pv.json().fix });
  // The preview listener itself: up, owner only.
  const at = Number(/:(\d+)$/.exec(pv.json().fix)![1]);
  assert.equal((await fetch(`http://127.0.0.1:${at}/`)).status, 403);
  assert.equal((await fetch(`http://127.0.0.1:${at}/`, { headers: OWNER })).status, 200);
  assert.equal((await api('POST', `/api/sessions/${randomUUID()}/second-opinion`, {})).statusCode, 404);
});

test('delete from the phone waits while the computer has the session open; a transcript deleted there starts fresh', async () => {
  const id = randomUUID(), sdk = randomUUID();
  sessions.create({ id, cwd: repo, title: 'open on desktop', model: 'opus', permission_mode: 'default', effort: null, compact_window: null });
  sessions.update(id, { sdk_session_id: sdk });
  mkdirSync(join(HOME, '.claude', 'sessions'), { recursive: true });
  const reg = join(HOME, '.claude', 'sessions', '1.json');
  writeFileSync(reg, JSON.stringify({ pid: process.pid, sessionId: sdk, entrypoint: 'claude-desktop' }));
  const refused = await api('DELETE', `/api/sessions/${id}`);
  assert.equal(refused.statusCode, 409);
  assert.match(refused.json().error, /open in the desktop app/);
  assert.ok(sessions.get(id), 'kept');

  // Closed there and its transcript deleted (the desktop app's Delete, Claude Code's cleanup): no resume of a ghost.
  rmSync(reg);
  forgetDeleted(id);
  assert.equal(sessions.get(id)!.sdk_session_id, null);
  assert.match(String((events.after(id, 0).at(-1)!.data as any).message), /deleted on your computer/);
  forgetDeleted(id); // nothing to forget twice
  assert.equal(events.after(id, 0).filter((e) => e.type === 'relay_error').length, 1);
  assert.equal((await api('DELETE', `/api/sessions/${id}`)).statusCode, 200);
});

test('a Bash call that changed files gets relay_tool_changes: what it wrote, not what the edit tools did', async () => {
  const dir = join(HOME, 'calls');
  mkdirSync(dir);
  sh(dir, 'init', '-q');
  writeFileSync(join(dir, 'a.txt'), 'a\n');
  sh(dir, 'add', '-A');
  sh(dir, 'commit', '-qm', 'init');
  const id = randomUUID();
  sessions.create({ id, cwd: dir, title: 't', agent: 'codex', model: 'gpt-5', permission_mode: 'acceptEdits', effort: null, compact_window: null });
  const call = async (tid: string, name: string, input: object, work?: () => void) => {
    emit(id, 'assistant', { type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'tool_use', id: tid, name, input }] } });
    work?.();
    emit(id, 'user', { type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: tid, content: '', is_error: false }] } });
    await sleep(300);
  };
  sendPrompt(id, 'go');
  await sleep(500);
  await call('e1', 'Edit', { file_path: join(dir, 'a.txt') }, () => writeFileSync(join(dir, 'a.txt'), 'edited\n'));
  await call('b1', 'Bash', { command: "python3 - <<'EOF'\nopen('b.txt','w').write('b')\nEOF" }, () => writeFileSync(join(dir, 'b.txt'), 'b\n'));
  const e = await next(id, 'relay_tool_changes', 0);
  assert.equal((e.data as any).id, 'b1');
  assert.deepEqual((e.data as any).files, [{ path: 'b.txt', status: 'A', add: 1, del: 0 }]);
  const diff = await api('GET', `/api/git/diff?dir=${encodeURIComponent(dir)}&path=b.txt&from=${(e.data as any).from}&to=${(e.data as any).to}`);
  assert.match(diff.body, /\+b/);
  assert.ok(events.shownAfter(id, 0).some((x) => x.type === 'relay_tool_changes')); // kept in history

  await call('b2', 'Bash', { command: 'ls' });                                           // changed nothing
  await call('m1', 'mcp__x__write', {}, () => writeFileSync(join(dir, 'c.txt'), 'c\n')); // may write: can't tell who did
  await call('b3', 'Bash', { command: 'git status' });
  await sleep(500);
  assert.deepEqual(events.after(id, 0).filter((x) => x.type === 'relay_tool_changes').map((x) => (x.data as any).id), ['b1']);

  await call('b4', 'Bash', { command: 'sed -i s/b/B/ b.txt' }, () => writeFileSync(join(dir, 'b.txt'), 'B\n'));
  const e4 = await next(id, 'relay_tool_changes', e.seq);
  assert.equal((e4.data as any).id, 'b4');
  assert.deepEqual((e4.data as any).files.map((f: any) => f.path), ['b.txt']); // c.txt was the MCP call's window

  // A subagent's command that outlives two of the parent's: what it writes is never theirs.
  const kid = (type: string, b: object) => emit(id, type, { type, parent_tool_use_id: 'agent1', message: { content: [b] } });
  kid('assistant', { type: 'tool_use', id: 'k1', name: 'Bash', input: { command: 'sleep 9; touch d.txt e.txt' } });
  await call('b5', 'Bash', { command: 'ls' });
  await call('b6', 'Bash', { command: 'ls' }, () => writeFileSync(join(dir, 'd.txt'), 'd\n'));
  writeFileSync(join(dir, 'e.txt'), 'e\n');
  kid('user', { type: 'tool_result', tool_use_id: 'k1', content: '' });
  await call('b7', 'Bash', { command: 'ls' });
  await sleep(500);
  assert.equal(events.after(id, 0).filter((x) => x.type === 'relay_tool_changes').length, 2);
  await call('b8', 'Bash', { command: 'touch f.txt' }, () => writeFileSync(join(dir, 'f.txt'), 'f\n'));
  assert.deepEqual(((await next(id, 'relay_tool_changes', e4.seq)).data as any).files.map((f: any) => f.path), ['f.txt']);
  turnEnded(id, 'done', false);
});

test('speed: only one the model lists, gone with the model, and Claude Code is told', { skip: process.platform === 'win32' && 'runs a script as claude' }, async () => {
  const LOG = join(HOME, 'claude.log'), told = () => readFileSync(LOG, 'utf8');
  writeFileSync(process.env.CLAUDE_BIN!, `#!${process.execPath}
const { appendFileSync } = await import('node:fs'), say = (o) => process.stdout.write(JSON.stringify({ session_id: 's', uuid: 'u', ...o }) + '\\n');
const log = (s) => appendFileSync(${JSON.stringify(LOG)}, s + '\\n');
log(process.argv.join(' '));
const models = [['opus'], ['claude-opus-5-5', true], ['claude-opus-4-8', true]].map(([value, supportsFastMode]) => ({ value, resolvedModel: value, displayName: value, description: '', supportsFastMode }));
(await import('node:readline')).createInterface({ input: process.stdin }).on('line', (l) => {
  const m = JSON.parse(l);
  if (m.type === 'control_request') { log(JSON.stringify(m.request)); say({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: { models, commands: [] } } }); }
  if (m.type === 'user') say({ type: 'result', subtype: 'success', is_error: false, num_turns: 1, result: 'ok' });
});
`);
  chmodSync(process.env.CLAUDE_BIN!, 0o755);
  const list = (await api('GET', '/api/models')).json();
  assert.deepEqual(list.map((m: any) => m.tiers.map((t: any) => t.id)), [[], ['fast'], []]);
  assert.match(list[1].tiers[0].description, /Not included in your plan: billed extra/);

  const start = (o: object) => api('POST', '/api/sessions', { cwd: HOME, prompt: 'hi', model: 'claude-opus-5-5', ...o });
  for (const o of [{ speed: 'priority' }, { speed: 1 }, { model: 'opus', speed: 'fast' }]) assert.equal((await start(o)).statusCode, 400, JSON.stringify(o));
  const plain = (await start({})).json(); // an older app
  await next(plain.id, 'result', 0);
  assert.equal(plain.speed, null);
  assert.doesNotMatch(told(), /fastMode/);

  const s = (await start({ speed: 'fast' })).json();
  await next(s.id, 'result', 0);
  assert.equal(s.speed, 'fast');
  assert.match(told(), /"fastMode":true/);
  await relayTool(s.id, 'start_session', { prompt: 'x' });
  const kid = sessions.children(s.id)[0];
  assert.deepEqual([kid.model, kid.speed], ['claude-opus-5-5', null], 'a sub-session starts at standard');

  const patch = (o: object) => api('PATCH', `/api/sessions/${s.id}`, o);
  assert.equal((await patch({ speed: 'nope' })).statusCode, 400);
  assert.equal((await patch({ model: 'opus' })).json().speed, null);
  assert.match(told(), /"fastMode":false/);
  assert.equal((await patch({ speed: 'fast' })).statusCode, 400);
  assert.equal((await patch({ model: 'claude-opus-5-5', speed: 'fast' })).json().speed, 'fast');
  await patch({ speed: null });
  assert.deepEqual(events.after(s.id, 0).filter((e) => e.type === 'relay_settings').map((e) => e.data),
    [{ model: 'opus', speed: null }, { model: 'claude-opus-5-5', speed: 'fast' }, { model: 'claude-opus-5-5', speed: null }]);
  for (const id of [plain.id, s.id]) await removeTree(id);
});
