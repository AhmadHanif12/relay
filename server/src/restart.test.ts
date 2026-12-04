import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// A private home: repos for the files card must sit under it (fsguard), and nothing touches the real one.
process.env.HOME = realpathSync(mkdtempSync(join(tmpdir(), 'relay-restart-home-')));
process.env.RELAY_DATA = mkdtempSync(join(tmpdir(), 'relay-restart-'));
const projects = join(mkdtempSync(join(tmpdir(), 'relay-restart-claude-')), 'projects');
mkdirSync(join(projects, '-w'), { recursive: true });
process.env.RELAY_CLAUDE_PROJECTS = projects;
const registry = mkdtempSync(join(tmpdir(), 'relay-restart-running-'));
process.env.RELAY_CLAUDE_SESSIONS = registry;
process.env.CLAUDE_BIN = '/bin/false';
const { sessions, events } = await import('./db.ts');
const { unsent, resumeCutOff, dropLost, restoreKept, turnStarting, turnChanges, subscribeNotices, waitingOn, emit } = await import('./runner.ts');
const bridge = await import('./bridge.ts');
const { snapshotOf } = await import('./git.ts');
const never = new AbortController().signal;
const mk = (id: string, sdk?: string) => {
  sessions.create({ id, cwd: '/w', agent: 'claude', model: 'opus', permission_mode: 'default', effort: null, compact_window: null, title: 't' });
  if (sdk) sessions.update(id, { sdk_session_id: sdk });
};

const q = (operation: string, content?: string, at = new Date().toISOString()) =>
  JSON.stringify({ type: 'queue-operation', operation, timestamp: at, sessionId: 's', ...(content !== undefined && { content }) });

test('a turn cut off by a restart is found when the server starts again', () => {
  const data = mkdtempSync(join(tmpdir(), 'relay-restart-db-'));
  const run = (code: string) => execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code],
    { env: { ...process.env, RELAY_DATA: data }, cwd: import.meta.dirname, encoding: 'utf8' }).trim();
  run(`const { sessions } = await import('./db.ts');
    sessions.create({ id: 'busy', cwd: '/w', agent: 'claude', model: 'opus', permission_mode: 'default', effort: null, compact_window: null, title: 't' });
    sessions.create({ id: 'calm', cwd: '/w', agent: 'claude', model: 'opus', permission_mode: 'default', effort: null, compact_window: null, title: 't' });
    sessions.update('busy', { status: 'running' });`);
  const after = JSON.parse(run(`const { sessions, cutOff } = await import('./db.ts'); console.log(JSON.stringify({ cutOff, status: sessions.get('busy').status }));`).split('\n').pop()!);
  assert.deepEqual(after, { cutOff: ['busy'], status: 'idle' });
});

test('prompts queued behind the cut-off turn: those never taken or folded in', () => {
  const old = new Date(Date.now() - 2 * 86_400_000).toISOString();
  const jsonl = [
    q('enqueue', 'ran as the next turn'), q('dequeue'),
    q('enqueue', 'folded into the turn'), q('remove', 'folded into the turn'),
    q('enqueue', '<task-notification>\n<task-id>b1</task-id>'),
    q('enqueue', 'never ran'),
    '{"type":"user","message":{"role":"user","content":"x"}}',
  ].join('\n');
  assert.deepEqual(unsent(jsonl), ['never ran']);
  assert.deepEqual(unsent(q('enqueue', 'left by an old crash', old)), []);
  // A Claude Code that quit with a prompt still queued, then a later one ran turns: that stale prompt isn't this turn's.
  assert.deepEqual(unsent([q('enqueue', 'quit before it ran'), q('enqueue', 'next run'), q('dequeue'), q('enqueue', 'mine')].join('\n')), ['mine']);
});

test('after a restart: the chat is told, Claude carries on with what was queued; a computer-held session is left alone', async () => {
  const SDK = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', HELD = 'aaaaaaaa-bbbb-cccc-dddd-ffffffffffff';
  for (const [id, sdk] of [['own', SDK], ['held', HELD]]) {
    sessions.create({ id, cwd: '/w', agent: 'claude', model: 'opus', permission_mode: 'default', effort: null, compact_window: null, title: 't' });
    sessions.update(id, { sdk_session_id: sdk });
  }
  sessions.create({ id: 'cx', cwd: '/w', agent: 'codex', model: 'gpt', permission_mode: 'default', effort: null, compact_window: null, title: 't' });
  writeFileSync(join(projects, '-w', `${SDK}.jsonl`), [q('enqueue', 'fan out the audit'), ''].join('\n'));
  // The desktop app's Claude Code holds this one (this test's own pid stands in for it): its turn never stopped.
  writeFileSync(join(registry, '1.json'), JSON.stringify({ pid: process.pid, sessionId: HELD, entrypoint: 'claude-desktop' }));
  const sent: unknown[][] = [];
  await resumeCutOff(['own', 'held', 'cx', 'gone'], ((...a: unknown[]) => { sent.push(a); }) as never);
  assert.equal(sent.length, 1, 'only the session Relay itself ran');
  const [id, text, from, images, shown] = sent[0] as [string, string, string, unknown[], boolean];
  assert.deepEqual([id, from, images, shown], ['own', 'child', [], true]);
  assert.match(text, /Relay restarted/);
  assert.match(text, /fan out the audit$/);
  const told = (sid: string) => events.after(sid, 0).filter((e: any) => e.type === 'relay_error').map((e: any) => e.data);
  assert.equal(told('own').length, 1);
  assert.equal((told('own')[0] as any).restart, true);
  assert.match((told('own')[0] as any).message, /answers the message you sent meanwhile/);
  assert.deepEqual(told('held'), []);
  assert.match((told('cx')[0] as any).message, /Codex/);
});

test('a prompt waiting for the computer survives a Relay restart and reaches it when its turn ends', () => {
  const data = mkdtempSync(join(tmpdir(), 'relay-restart-wait-'));
  const SDK = 'abababab-bbbb-cccc-dddd-eeeeeeeeeeee';
  const run = (code: string, extra: Record<string, string> = {}) => execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code],
    { env: { ...process.env, RELAY_DATA: data, ...extra }, cwd: import.meta.dirname, encoding: 'utf8' }).trim().split('\n').pop()!;
  const before = run(`const { sessions } = await import('./db.ts'); const bridge = await import('./bridge.ts'); const { keptNow } = await import('./runner.ts');
    sessions.create({ id: 'w', cwd: '/w', agent: 'claude', model: 'opus', permission_mode: 'default', effort: null, compact_window: null, title: 't' });
    sessions.update('w', { sdk_session_id: '${SDK}' });
    await bridge.poll({ session: '${SDK}', surface: 'desktop', running: true, v: 5 }, new AbortController().signal); // a turn runs there
    bridge.sendToBridge('w', 'after this turn'); // waits here for that turn's end
    console.log(JSON.stringify({ waiting: bridge.waitingNow(), runner: keptNow() })); process.exit(0);`);
  const kept = JSON.parse(before);
  assert.deepEqual(kept.waiting.map((w: any) => w.later.map((l: any) => l.text)), [['after this turn']]);
  assert.equal(kept.runner.echoes.w[0].text, 'after this turn', 'its echo too, so its transcript copy is not shown twice');
  const after = JSON.parse(run(`const { events } = await import('./db.ts'); const bridge = await import('./bridge.ts'); const { restoreKept, dropLost } = await import('./runner.ts');
    const kept = JSON.parse(process.env.KEPT);
    bridge.restoreWaiting(kept.waiting); restoreKept(kept.runner);
    dropLost(new Set(kept.waiting.flatMap((w) => w.later.map((l) => l.seq))));
    const never = new AbortController().signal;
    const during = await bridge.poll({ session: '${SDK}', surface: 'desktop', running: true, v: 5 }, never); // its mod is back, the turn still on
    const end = await bridge.poll({ session: '${SDK}', surface: 'desktop', running: false, v: 5 }, never); // the turn is over
    const told = events.after('w', 0).filter((e) => e.type === 'relay_unqueued' || e.type === 'relay_error').map((e) => e.type);
    console.log(JSON.stringify({ during: during.cmds.map((c) => c.text), end: end.cmds.map((c) => c.text), told })); process.exit(0);`, { KEPT: before }));
  assert.deepEqual(after, { during: [], end: ['after this turn'], told: [] });
});

test('a prompt waiting for the computer survives a Relay crash too (#40): saved while Relay runs, not only as it stops', () => {
  const data = mkdtempSync(join(tmpdir(), 'relay-restart-crash-'));
  const SDK = 'acacacac-bbbb-cccc-dddd-eeeeeeeeeeee';
  const file = join(data, 'restart.json');
  // Killed outright: no signal handler or exit hook runs.
  const r = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `const { readFileSync } = await import('node:fs'); const { sessions } = await import('./db.ts'); const bridge = await import('./bridge.ts'); const { keepSaving } = await import('./runner.ts');
    keepSaving(${JSON.stringify(file)}, 50);
    sessions.create({ id: 'c', cwd: '/w', agent: 'claude', model: 'opus', permission_mode: 'default', effort: null, compact_window: null, title: 't' });
    sessions.update('c', { sdk_session_id: '${SDK}' });
    await bridge.poll({ session: '${SDK}', surface: 'desktop', running: true, v: 5 }, new AbortController().signal);
    bridge.sendToBridge('c', 'sent just before the crash');
    // Killed once keepSaving's timer has written it (not on a fixed clock, which a loaded machine outruns).
    setInterval(() => { try { if (readFileSync(${JSON.stringify(file)}, 'utf8').includes('just before')) process.kill(process.pid, 'SIGKILL'); } catch {} }, 20);
    setTimeout(() => process.exit(3), 30_000);`], { env: { ...process.env, RELAY_DATA: data }, cwd: import.meta.dirname, encoding: 'utf8', timeout: 60_000 });
  assert.equal(r.signal, 'SIGKILL', r.stderr);
  const kept = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(kept.waiting.map((w: any) => w.later.map((l: any) => l.text)), [['sent just before the crash']]);
});

test('queued prompts a crash lost stop showing as queued, and the chat says to send them again', () => {
  mk('lost');
  const gone = emit('lost', 'relay_prompt', { text: 'lost one', queued: true })!.seq;
  const taken = emit('lost', 'relay_prompt', { text: 'taken', queued: true })!.seq;
  emit('lost', 'relay_delivered', { seq: taken });
  const keptSeq = emit('lost', 'relay_prompt', { text: 'kept over the restart', queued: true })!.seq;
  dropLost(new Set([keptSeq]));
  const after = events.after('lost', keptSeq).map((e: any) => [e.type, e.data.seq ?? e.data.message]);
  assert.deepEqual(after.map((x) => x[0]), ['relay_unqueued', 'relay_error']);
  assert.equal(after[0][1], gone);
  assert.match(String(after[1][1]), /a message you sent\. Send it again/);
});

test('a turn the phone started is still the phone\'s after a Relay restart: its end notifies (#31)', async () => {
  const SDK = 'cdcdcdcd-bbbb-cccc-dddd-eeeeeeeeeeee';
  mk('fp', SDK);
  const done: unknown[] = [];
  const off = subscribeNotices((n) => { if (n.kind === 'done' && n.sessionId === 'fp') done.push(n); });
  // Relay just restarted: the mod's first poll finds the turn running, and says the phone started it.
  await bridge.poll({ session: SDK, surface: 'desktop', running: true, fromPhone: true, v: 5 }, never);
  assert.equal(sessions.get('fp')!.status, 'running');
  await bridge.poll({ session: SDK, surface: 'desktop', running: false, v: 5 }, never);
  off();
  assert.equal(done.length, 1);
});

test("a turn a restart cut into keeps its starting point: edits from before the restart stay on its files card", async () => {
  const repo = mkdtempSync(join(process.env.HOME!, 'repo-'));
  execFileSync('git', ['init', '-q', repo]);
  writeFileSync(join(repo, 'a.txt'), 'one\n');
  execFileSync('git', ['-C', repo, 'add', '.']);
  execFileSync('git', ['-C', repo, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-qm', 'a']);
  const base = await snapshotOf(repo);
  sessions.create({ id: 'tb', cwd: repo, agent: 'claude', model: 'opus', permission_mode: 'default', effort: null, compact_window: null, title: 't' });
  writeFileSync(join(repo, 'a.txt'), 'two\n'); // edited before the restart
  restoreKept({ bases: { tb: base } });
  turnStarting('tb'); // the turn picked up after the restart
  turnChanges('tb');
  for (let i = 0; i < 300 && !events.after('tb', 0).some((e: any) => e.type === 'relay_changes'); i++) await new Promise((r) => setTimeout(r, 100));
  const card = events.after('tb', 0).find((e: any) => e.type === 'relay_changes') as any;
  assert.ok(card, 'the edit made before the restart is on the card');
  assert.deepEqual(card.data.files.map((f: any) => f.path), ['a.txt']);
});

test('an approval stays up while its computer is still there, however long between its waits (#36)', async (t) => {
  const SDK = 'efefefef-bbbb-cccc-dddd-eeeeeeeeeeee';
  mk('ap', SDK);
  await bridge.poll({ session: SDK, surface: 'desktop', v: 5 }, never);
  const a = await bridge.askPhone({ session: SDK, tool: 'Bash', input: { command: 'ls' } });
  bridge.sweepAsks(Date.now() + 61_000); // no wait for a minute, but the mod polled just now
  assert.equal(waitingOn('ap').length, 1, 'still on the phone');
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 61_000 }); // and now nothing from that computer at all
  bridge.sweepAsks();
  t.mock.timers.reset();
  assert.equal(waitingOn('ap').length, 0, 'gone with its computer');
  assert.deepEqual(await bridge.waitAnswer(a!.id, never), { done: true });
});

test('a mode the computer can\'t take: refused, and the chat says why (#9)', async (t) => {
  const SDK = '12121212-bbbb-cccc-dddd-eeeeeeeeeeee', OLD = '34343434-bbbb-cccc-dddd-eeeeeeeeeeee';
  mk('md', SDK); mk('old', OLD);
  await bridge.poll({ session: SDK, surface: 'desktop', v: 5 }, never);
  await bridge.poll({ session: OLD, surface: 'desktop', v: 3 }, never);
  // Quiet for a moment, but the desktop app still holds it: the mode waits for its next poll.
  writeFileSync(join(registry, '9.json'), JSON.stringify({ pid: process.pid, sessionId: SDK, entrypoint: 'claude-desktop' }));
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 50_000 });
  assert.equal(bridge.modeOnComputer('md', 'plan'), 'sent');
  t.mock.timers.reset();
  assert.equal(bridge.modeOnComputer('old', 'plan'), 'refused');
  assert.equal(bridge.modeOnComputer('nobody-holds-it', 'plan'), 'none');
  bridge.modeRefused(SDK, 'plan', 'the desktop app takes Plan mode only from its own mode menu');
  const msgs = events.after('md', 0).filter((e: any) => e.type === 'relay_error').map((e: any) => e.data.message);
  assert.match(msgs.at(-1), /instead of plan: the desktop app takes Plan mode only/);
});

// A command running when Relay restarted died with its Claude: it isn't left "running" with a Stop that does nothing.
test('background work cut off by a restart shows stopped, not running', async () => {
  const { stopLostTasks } = await import('./runner.ts');
  const { tasksOf } = await import('./tasks.ts');
  mk('rt');
  emit('rt', 'system', { type: 'system', subtype: 'task_started', task_id: 'b1', task_type: 'local_bash', description: 'npm test', is_backgrounded: true });
  emit('rt', 'system', { type: 'system', subtype: 'task_started', task_id: 'b2', task_type: 'local_bash', description: 'ls', is_backgrounded: true });
  emit('rt', 'system', { type: 'system', subtype: 'task_notification', task_id: 'b2', status: 'completed' });
  assert.deepEqual(tasksOf('rt').map((t) => [t.id, t.status]), [['b2', 'completed'], ['b1', 'running']]);
  stopLostTasks();
  assert.deepEqual(tasksOf('rt').map((t) => [t.id, t.status]), [['b2', 'completed'], ['b1', 'killed']]);
});
