import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
process.env.RELAY_DATA = mkdtempSync(join(tmpdir(), 'relay-bridge-'));
const projects = join(mkdtempSync(join(tmpdir(), 'relay-bridge-claude-')), 'projects'); // its parent: a private ~/.claude
mkdirSync(projects);
process.env.RELAY_CLAUDE_PROJECTS = projects;
const registry = mkdtempSync(join(tmpdir(), 'relay-bridge-running-'));
process.env.RELAY_CLAUDE_SESSIONS = registry;
const proc = mkdtempSync(join(tmpdir(), 'relay-bridge-proc-')); // a /proc of our own: the desktop app's daemon and its ssh bridge
process.env.RELAY_PROC = proc;
process.env.RELAY_HOLD_MS = '300'; // a held poll ends fast
process.env.CLAUDE_BIN = '/bin/false'; // a prompt Relay runs itself fails fast instead of starting Claude
const { sessions, events } = await import('./db.ts');
const bridge = await import('./bridge.ts');
const { clear } = await import('./clear.ts');
const { answerApproval, waitingOn, sendPrompt, isLive } = await import('./runner.ts');

const SDK = '11111111-2222-3333-4444-555555555555';
sessions.create({ id: 'r1', cwd: '/tmp', agent: 'claude', model: 'opus', permission_mode: 'default', effort: null, compact_window: null, title: 't' });
sessions.update('r1', { sdk_session_id: SDK });
const never = new AbortController().signal;

test('the phone prompt goes to the connected computer, shown at once', async () => {
  assert.equal(bridge.sendToBridge('r1', 'hi'), false, 'no bridge yet: Relay runs it');
  assert.deepEqual((await bridge.poll({ session: SDK, surface: 'terminal' }, never)).cmds, [], 'a new bridge hears back at once');
  const held = bridge.poll({ session: SDK, surface: 'terminal' }, never);
  await new Promise((r) => setTimeout(r, 20)); // now waiting
  assert.equal(bridge.sendToBridge('r1', 'fix the test'), true);
  const { cmds, relay } = await held;
  assert.equal(relay, 'r1');
  assert.deepEqual(cmds.map((c) => c.kind === 'prompt' && c.text), ['fix the test']);
  const shown = events.page('r1', Number.MAX_SAFE_INTEGER, 50).events.filter((e: any) => e.type === 'relay_prompt');
  assert.equal(shown.length, 1);
  assert.deepEqual(bridge.bridgeInfo(SDK), { surface: 'terminal', running: false, away: false, lacks: ['midturn'] });
  await bridge.turn({ session: SDK, phase: 'start' }); // its turn, as the mod reports it
  await bridge.turn({ session: SDK, phase: 'end' });
});

test('files attached on the phone reach the computer by path; the bubble lists them', async () => {
  const held = bridge.poll({ session: SDK, surface: 'terminal' }, never);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(bridge.sendToBridge('r1', 'read this', [], 'user', [{ path: '/data/uploads/files/x/notes.txt', name: 'notes.txt', size: 3 }]), true);
  const { cmds } = await held;
  assert.deepEqual(cmds.map((c) => c.kind === 'prompt' && c.text), ['read this\n\n[Files from my phone, saved on this computer; open them with your tools:\n/data/uploads/files/x/notes.txt]']);
  const shown = events.page('r1', Number.MAX_SAFE_INTEGER, 50).events.filter((e: any) => e.type === 'relay_prompt').at(-1) as any;
  assert.equal(shown.data.text, 'read this');
  assert.deepEqual(shown.data.files, [{ path: '/data/uploads/files/x/notes.txt', name: 'notes.txt', size: 3 }]);
  await bridge.turn({ session: SDK, phase: 'start' });
  await bridge.turn({ session: SDK, phase: 'end' });
});

test('interrupt is queued for the computer and drops waiting prompts', async () => {
  bridge.sendToBridge('r1', 'later');
  assert.equal(bridge.interruptBridge('r1'), true);
  const { cmds } = await bridge.poll({ session: SDK }, never);
  assert.deepEqual(cmds.map((c) => c.kind), ['interrupt']);
});

test('a poll ends when the computer hangs up', async () => {
  const c = new AbortController();
  const p = bridge.poll({ session: SDK }, c.signal);
  c.abort();
  assert.deepEqual((await p).cmds, []);
});

test('approvals: phone answers, or the computer takes it back', async () => {
  const a = await bridge.askPhone({ session: SDK, tool: 'Bash', input: { command: 'ls' }, canAlways: true });
  assert.ok(a);
  assert.deepEqual(waitingOn('r1'), [a!.id]);
  const waiting = bridge.waitAnswer(a!.id, never);
  assert.ok(answerApproval('r1', a!.id, { decision: 'allow', always: true }));
  assert.deepEqual(await waiting, { answer: { decision: 'allow', always: true }, done: true });
  assert.deepEqual(waitingOn('r1'), []);

  const b = await bridge.askPhone({ session: SDK, tool: 'Bash', input: { command: 'rm x' } });
  const w = bridge.waitAnswer(b!.id, never);
  bridge.cancelPhone(b!.id);
  assert.deepEqual(await w, { answer: undefined, done: true });
  assert.deepEqual(waitingOn('r1'), []);
});

test('token check', () => {
  assert.ok(bridge.goodToken(bridge.TOKEN));
  assert.ok(!bridge.goodToken('x'));
  assert.ok(!bridge.goodToken(undefined));
});

test('"away" turned on at the computer reaches Relay at once', async () => {
  const t = Date.now();
  await bridge.poll({ session: SDK, away: true }, never);
  assert.ok(Date.now() - t < 1000);
  assert.equal(bridge.bridgeInfo(SDK)?.away, true);
});

test('a new computer session reported by several calls at once comes in once', async () => {
  const sdk = '99999999-2222-3333-4444-555555555555';
  mkdirSync(join(projects, 'p'), { recursive: true });
  writeFileSync(join(projects, 'p', `${sdk}.jsonl`), JSON.stringify({ type: 'user', entrypoint: 'cli', cwd: homedir(), sessionId: sdk, message: { role: 'user', content: 'Hello' } }) + '\n');
  // The mod's first poll, its turn start and its ask all name the session before Relay has it.
  await Promise.all([
    bridge.poll({ session: sdk }, never),
    bridge.turn({ session: sdk, phase: 'start', fromPhone: false }),
    bridge.bringIn(sdk),
  ]);
  const mine = sessions.list().filter((s: any) => s.sdk_session_id === sdk);
  assert.equal(mine.length, 1);
});

test('every prompt Relay sends (workflow resume, sub-session report) goes to the computer, not a second copy', async () => {
  await bridge.poll({ session: SDK, surface: 'terminal' }, never);
  sendPrompt('r1', 'Resume the workflow');
  assert.equal(isLive('r1'), false, 'no Claude of our own on a session open on the computer');
  const { cmds } = await bridge.poll({ session: SDK, surface: 'terminal' }, never);
  assert.ok(cmds.some((c) => c.kind === 'prompt' && c.text === 'Resume the workflow'));
});

test('a rename goes to the computer only when its mod can run it', async () => {
  await bridge.poll({ session: SDK, surface: 'terminal' }, never); // an older mod (no v)
  assert.equal(bridge.renameOnComputer('r1', 'New name'), false, 'older mod: Relay writes the transcript instead');
  await bridge.poll({ session: SDK, surface: 'terminal', v: 2 }, never);
  assert.equal(bridge.renameOnComputer('r1', 'New name'), true);
  const { cmds } = await bridge.poll({ session: SDK, surface: 'terminal', v: 2 }, never);
  assert.ok(cmds.some((c) => c.kind === 'rename' && c.title === 'New name'));
});

test('permissions: a change on the computer shows on the phone; one on the phone goes to the computer', async () => {
  await bridge.poll({ session: SDK, surface: 'terminal', v: 4, mode: 'plan' }, never);
  assert.equal(sessions.get('r1')!.permission_mode, 'plan');
  assert.ok(events.after('r1', 0).some((e: any) => e.type === 'relay_settings' && (e.data as { permission_mode?: string }).permission_mode === 'plan'));
  assert.equal(bridge.modeOnComputer('r1', 'bypassPermissions'), 'sent');
  const { cmds } = await bridge.poll({ session: SDK, surface: 'terminal', v: 4 }, never);
  assert.ok(cmds.some((c) => c.kind === 'mode' && c.mode === 'bypassPermissions'));
  await bridge.poll({ session: SDK, surface: 'terminal', v: 3 }, never);
  assert.equal(bridge.modeOnComputer('r1', 'default'), 'refused', 'an older mod: the phone is told to update it (and the mode goes back)');
  sessions.update('r1', { permission_mode: 'default' });
});

test('a computer gone quiet keeps its session: prompts wait for it; once it quits, Relay runs them', async (t) => {
  const SDK2 = '22222222-2222-3333-4444-555555555555';
  sessions.create({ id: 'r2', cwd: '/tmp', agent: 'claude', model: 'opus', permission_mode: 'default', effort: null, compact_window: null, title: 't2' });
  sessions.update('r2', { sdk_session_id: SDK2 });
  const holder = join(registry, '1.json'); // the desktop app's Claude Code for this session, still running
  writeFileSync(holder, JSON.stringify({ pid: process.pid, sessionId: SDK2, entrypoint: 'claude-desktop' }));
  await bridge.poll({ session: SDK2, surface: 'desktop' }, never);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 60_000 }); // its mod hasn't polled for a minute
  assert.equal(bridge.sendToBridge('r2', 'still there?'), true, 'waits for the computer, no second copy');
  assert.equal(isLive('r2'), false);
  assert.deepEqual(bridge.bridgeInfo(SDK2), { surface: 'desktop', running: false, away: false, offline: true, lacks: ['plan', 'midturn'] });
  bridge.runOrphaned();
  const back = await bridge.poll({ session: SDK2 }, never); // it's back: answered at once, with the prompt
  assert.deepEqual(back.cmds.map((c) => c.kind === 'prompt' && c.text), ['still there?']);

  t.mock.timers.tick(60_000); // quiet again
  assert.equal(bridge.sendToBridge('r2', 'after it quit'), true);
  rmSync(holder); // the app closed before its mod picked the prompt up
  bridge.runOrphaned();
  assert.notEqual(sessions.get('r2')!.status, 'running', 'one look at the registry is not enough (a record caught mid-write)');
  bridge.runOrphaned(Date.now() + 10_000);
  assert.equal(sessions.get('r2')!.status, 'running', 'a second look 10 s on: Relay runs it now, the only copy left');
  assert.equal(bridge.sendToBridge('r2', 'next'), false, 'and runs what comes after');
  const shown = events.page('r2', Number.MAX_SAFE_INTEGER, 50).events.filter((e: any) => e.type === 'relay_prompt');
  assert.deepEqual(shown.map((e: any) => e.data.text), ['still there?', 'after it quit'], 'each prompt shown once');
  t.mock.timers.reset();
});

test('after a restart, a session the computer holds waits for its mod: no second copy here', async () => {
  const SDK3 = '33333333-2222-3333-4444-555555555555';
  sessions.create({ id: 'r3', cwd: '/tmp', agent: 'claude', model: 'opus', permission_mode: 'default', effort: null, compact_window: null, title: 't3' });
  sessions.update('r3', { sdk_session_id: SDK3 });
  const holder = join(registry, '3.json');
  writeFileSync(holder, JSON.stringify({ pid: process.pid, sessionId: SDK3, entrypoint: 'claude-desktop' }));
  const mod = join(process.env.RELAY_CLAUDE_PROJECTS!, '..', 'plugins', 'cache', 'relay', 'relay-bridge');
  assert.equal(bridge.sendToBridge('r3', 'no mod installed'), false, 'nothing to wait for: Relay runs it, as before');
  mkdirSync(mod, { recursive: true });
  // Relay never heard from this session's mod (it restarted, the mod stalled).
  assert.equal(bridge.sendToBridge('r3', 'hello'), true, 'waits for the mod');
  assert.equal(isLive('r3'), false);
  assert.deepEqual(bridge.bridgeInfo(SDK3), { surface: 'desktop', running: false, away: false, offline: true, lacks: ['plan', 'midturn'] });
  const back = await bridge.poll({ session: SDK3, surface: 'desktop' }, never);
  assert.deepEqual(back.cmds.map((c) => c.kind === 'prompt' && c.text), ['hello']);
  rmSync(holder); rmSync(mod, { recursive: true });
});

test('a prompt sent mid-turn waits here (the desktop engine would hide it), cancellable until the turn ends', async () => {
  const { syncOutside } = await import('./runner.ts');
  const SDK4 = '44444444-2222-3333-4444-555555555555';
  mkdirSync(join(projects, 'q'), { recursive: true });
  const file = join(projects, 'q', `${SDK4}.jsonl`);
  writeFileSync(file, JSON.stringify({ type: 'user', message: { role: 'user', content: 'go' } }) + '\n');
  sessions.create({ id: 'r4', cwd: '/tmp', agent: 'claude', model: 'opus', permission_mode: 'default', effort: null, compact_window: null, title: 't4' });
  sessions.update('r4', { sdk_session_id: SDK4 });
  await syncOutside('r4');
  await bridge.poll({ session: SDK4, surface: 'desktop', running: true }, never);
  bridge.sendToBridge('r4', 'and this');
  bridge.sendToBridge('r4', 'never mind');
  const sent = events.after('r4', 0).filter((e: any) => e.type === 'relay_prompt');
  assert.deepEqual(sent.map((e: any) => e.data.queued), [true, true]);
  assert.ok(bridge.cancelQueued('r4', sent[1].seq), 'still here: taken back');
  // The turn ends: the next one goes to the computer, out of reach from then on.
  await bridge.turn({ session: SDK4, phase: 'end' });
  const { cmds } = await bridge.poll({ session: SDK4, surface: 'desktop' }, never);
  assert.deepEqual(cmds.map((c) => c.kind === 'prompt' && c.text), ['and this']);
  assert.deepEqual(events.after('r4', 0).filter((e: any) => e.type === 'relay_delivered').map((e: any) => e.data), [{ seq: sent[0].seq }]);
  assert.ok(!bridge.cancelQueued('r4', sent[0].seq), 'the computer has it');
  writeFileSync(file, JSON.stringify({ type: 'user', origin: { kind: 'plugin', name: 'relay-bridge', asUser: true }, message: { role: 'user', content: 'and this' } }) + '\n', { flag: 'a' });
  await syncOutside('r4');
  const after = events.after('r4', 0);
  assert.equal(after.filter((e: any) => e.type === 'relay_prompt').length, 2, 'its copy is not shown twice');
  assert.deepEqual(after.filter((e: any) => e.type === 'relay_unqueued').map((e: any) => e.data), [{ seq: sent[1].seq, cancelled: true }, { seq: sent[0].seq }]);
  assert.equal(events.shownAfter('r4', 0).filter((e: any) => e.type === 'relay_delivered').length, 1, 'the apps get it');
});

test("newer Claude Code folds the phone's mid-turn prompt into the running turn", async () => {
  const { transcriptEvents } = await import('./terminal.ts');
  const line = JSON.stringify({ type: 'attachment', attachment: { type: 'queued_command', commandMode: 'prompt', prompt: 'also this',
    origin: { kind: 'plugin', name: 'relay-bridge', asUser: true } } });
  assert.deepEqual(transcriptEvents(line + '\n', 'x', true).map((e: any) => [e.type, e.data.text]), [['relay_prompt', 'also this']]);
});

test('identical prompts: the one cancelled is the one marked; the same words typed on the computer still show', async () => {
  const { syncOutside } = await import('./runner.ts');
  const SDK20 = '20202020-2222-3333-4444-555555555555';
  mkdirSync(join(projects, 'y'), { recursive: true });
  const file = join(projects, 'y', `${SDK20}.jsonl`);
  writeFileSync(file, JSON.stringify({ type: 'user', message: { role: 'user', content: 'go' } }) + '\n');
  sessions.create({ id: 'r20', cwd: '/tmp', agent: 'claude', model: 'opus', permission_mode: 'default', effort: null, compact_window: null, title: 't20' });
  sessions.update('r20', { sdk_session_id: SDK20 });
  await syncOutside('r20');
  await bridge.poll({ session: SDK20, surface: 'desktop', running: true }, never);
  bridge.sendToBridge('r20', 'yes');
  bridge.sendToBridge('r20', 'yes');
  const [, b] = events.after('r20', 0).filter((e: any) => e.type === 'relay_prompt');
  assert.ok(bridge.cancelQueued('r20', b.seq));
  const unq = () => events.after('r20', 0).filter((e: any) => e.type === 'relay_unqueued').map((e: any) => e.data);
  assert.deepEqual(unq(), [{ seq: b.seq, cancelled: true }], 'the one tapped is the one marked');
  // Typed on the computer, same words: shown, and the phone's still waits.
  writeFileSync(file, JSON.stringify({ type: 'user', origin: { kind: 'human' }, message: { role: 'user', content: 'yes' } }) + '\n', { flag: 'a' });
  await syncOutside('r20');
  assert.equal(events.after('r20', 0).filter((e: any) => e.type === 'relay_prompt').length, 3);
  assert.deepEqual(unq(), [{ seq: b.seq, cancelled: true }]);
  await bridge.turn({ session: SDK20, phase: 'end' });
});

test("a Stop on the computer holds the phone's prompts: kept, cancellable, sent once someone types there", async () => {
  const SDK5 = '55555555-2222-3333-4444-555555555555';
  sessions.create({ id: 'r5', cwd: '/tmp', agent: 'claude', model: 'opus', permission_mode: 'default', effort: null, compact_window: null, title: 't5' });
  sessions.update('r5', { sdk_session_id: SDK5 });
  await bridge.poll({ session: SDK5, surface: 'desktop' }, never);
  bridge.sendToBridge('r5', 'first');
  assert.deepEqual((await bridge.poll({ session: SDK5, surface: 'desktop' }, never)).cmds.map((c) => c.kind === 'prompt' && c.text), ['first']);
  bridge.dropped(SDK5, 'first', 'the session was stopped and nobody has sent input since');
  const ev = (t: string) => events.shownAfter('r5', 0).filter((e: any) => e.type === t);
  const first = ev('relay_prompt')[0].seq;
  assert.ok(bridge.bridgeInfo(SDK5)!.held, 'the app shows the banner');
  assert.deepEqual(ev('relay_queued').map((e: any) => e.data), [{ seq: first }]);
  assert.equal(ev('relay_held').length, 1);
  assert.equal(ev('relay_error').length, 0, 'not lost, no error');

  bridge.sendToBridge('r5', 'second'); // held: waits here, no 12 s round trip to be turned down
  bridge.sendToBridge('r5', 'third');
  const [, second, third] = ev('relay_prompt').map((e: any) => e.seq);
  assert.ok(ev('relay_prompt').slice(1).every((e: any) => e.data.queued));
  assert.equal(bridge.cancelQueued('r5', second), true);
  assert.equal(bridge.cancelQueued('r5', second), false, 'once');
  assert.deepEqual(ev('relay_unqueued').map((e: any) => e.data), [{ seq: second, cancelled: true }]);

  await bridge.turn({ session: SDK5, phase: 'start', fromPhone: false }); // someone typed there: the hold is lifted
  assert.equal(bridge.bridgeInfo(SDK5)!.held, undefined);
  // That turn is the desktop engine's: they wait here as any mid-turn prompt (it would merge them), one per turn end.
  assert.deepEqual((await bridge.poll({ session: SDK5, surface: 'desktop', running: true }, never)).cmds, []);
  await bridge.turn({ session: SDK5, phase: 'end' });
  const { cmds } = await bridge.poll({ session: SDK5, surface: 'desktop' }, never);
  assert.deepEqual(cmds.map((c) => c.kind === 'prompt' && c.text), ['first']);
  assert.deepEqual(ev('relay_delivered').map((e: any) => e.data), [{ seq: first }], 'the apps stop offering Cancel');
  assert.equal(bridge.cancelQueued('r5', third), true, 'still here');
});

test('a waiting prompt the computer turns down (not a Stop) lets the next one go in: no turn end is coming', async () => {
  const SDKA = 'aaaaaaaa-1414-3333-4444-555555555555';
  sessions.create({ id: 'r14', cwd: '/tmp', agent: 'claude', model: 'opus', permission_mode: 'default', effort: null, compact_window: null, title: 't14' });
  sessions.update('r14', { sdk_session_id: SDKA });
  await bridge.poll({ session: SDKA, surface: 'desktop', running: true }, never);
  bridge.sendToBridge('r14', 'one');
  bridge.sendToBridge('r14', 'two');
  await bridge.turn({ session: SDKA, phase: 'end' });
  assert.deepEqual((await bridge.poll({ session: SDKA, surface: 'desktop' }, never)).cmds.map((c) => c.kind === 'prompt' && c.text), ['one']);
  bridge.dropped(SDKA, 'one', 'refused');
  assert.deepEqual((await bridge.poll({ session: SDKA, surface: 'desktop' }, never)).cmds.map((c) => c.kind === 'prompt' && c.text), ['two']);
});

test('Take over: closes the held Claude Code on the computer and runs the waiting prompts here', async () => {
  const { spawn } = await import('node:child_process');
  const SDK6 = '66666666-2222-3333-4444-555555555555';
  sessions.create({ id: 'r6', cwd: '/tmp', agent: 'claude', model: 'opus', permission_mode: 'default', effort: null, compact_window: null, title: 't6' });
  sessions.update('r6', { sdk_session_id: SDK6 });
  const engine = spawn('sleep', ['60'], { argv0: 'claude' }); // the desktop app's Claude Code for this session
  const gone = new Promise((r) => engine.on('exit', r));
  const reg = join(registry, `${engine.pid}.json`);
  writeFileSync(reg, JSON.stringify({ pid: engine.pid, sessionId: SDK6, entrypoint: 'claude-desktop' }));
  assert.deepEqual(await bridge.takeOver('r6'), { error: 'Not waiting on your computer', code: 409 }, 'only when held');
  await bridge.poll({ session: SDK6, surface: 'desktop' }, never);
  bridge.sendToBridge('r6', 'are you there');
  await bridge.poll({ session: SDK6, surface: 'desktop' }, never);
  bridge.dropped(SDK6, 'are you there', 'the session was stopped and nobody has sent input since');
  const seq = events.shownAfter('r6', 0).find((e: any) => e.type === 'relay_prompt')!.seq;
  assert.deepEqual(await bridge.takeOver('r6'), { ok: true });
  await gone;
  rmSync(reg);
  const types = events.shownAfter('r6', 0).map((e: any) => e.type);
  assert.ok(types.includes('relay_takeover'));
  assert.deepEqual(events.shownAfter('r6', 0).filter((e: any) => e.type === 'relay_unqueued').map((e: any) => e.data), [{ seq }]);
  assert.equal(bridge.bridgeInfo(SDK6), null, 'no longer on the computer');
  assert.equal(bridge.sendToBridge('r6', 'next'), false, 'and what comes next runs here too');
});

test('desktop app not connected (laptop offline): prompts wait with a note, go in when it is back, or Take over runs them here', async (t) => {
  const { spawn } = await import('node:child_process');
  const SDK = '37373737-2222-3333-4444-555555555555';
  sessions.create({ id: 'r37', cwd: '/tmp', agent: 'claude', model: 'opus', permission_mode: 'default', effort: null, compact_window: null, title: 't37' });
  sessions.update('r37', { sdk_session_id: SDK });
  const engine = spawn('sleep', ['60'], { argv0: 'claude' }); // the desktop app's Claude Code, child of its remote daemon
  const gone = new Promise((r) => engine.on('exit', r));
  const reg = join(registry, `${engine.pid}.json`);
  writeFileSync(reg, JSON.stringify({ pid: engine.pid, sessionId: SDK, entrypoint: 'claude-desktop', status: 'idle' }));
  const put = (pid: number, file: string, body: string) => { mkdirSync(join(proc, String(pid)), { recursive: true }); writeFileSync(join(proc, String(pid), file), body); };
  put(engine.pid!, 'stat', `${engine.pid} (claude) S 4242 1 1`);
  put(4242, 'cmdline', ['/h/.claude/remote/srv/abc/server', '--serve', '--socket', '/h/.claude/remote/run/x/rpc.sock', ''].join('\0'));
  await bridge.poll({ session: SDK, surface: 'desktop', running: true }, never);
  assert.equal(bridge.bridgeInfo(SDK)?.detached, true);
  assert.equal((await bridge.takeOver('r37') as { code: number }).code, 409, 'never while a turn runs there');
  await bridge.turn({ session: SDK, phase: 'end' });

  assert.equal(bridge.sendToBridge('r37', 'hello'), true);
  bridge.sendToBridge('r37', 'and this');
  const notes = () => events.shownAfter('r37', 0).filter((e: any) => e.type === 'relay_held');
  assert.deepEqual(notes().map((e: any) => e.data), [{ surface: 'desktop', detached: true }], 'told once, on the first prompt');
  assert.ok(bridge.bridgeInfo(SDK)?.held && bridge.bridgeInfo(SDK)?.offline);
  assert.deepEqual((await bridge.poll({ session: SDK, surface: 'desktop' }, never)).cmds, [], 'not handed to a Claude Code nobody sees');

  put(5000, 'cmdline', ['/h/.claude/remote/srv/abc/server', '--bridge', '--socket', '/h/.claude/remote/run/x/rpc.sock', ''].join('\0')); // the app is back
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 5000 });
  const back = await bridge.poll({ session: SDK, surface: 'desktop' }, never);
  assert.deepEqual(back.cmds.map((c) => c.kind === 'prompt' && c.text), ['hello'], 'one per turn, in order');
  assert.equal(bridge.bridgeInfo(SDK)?.detached, undefined);

  rmSync(join(proc, '5000'), { recursive: true }); // offline again
  t.mock.timers.tick(5000);
  bridge.sendToBridge('r37', 'third');
  assert.deepEqual(await bridge.takeOver('r37'), { ok: true });
  t.mock.timers.reset();
  await gone;
  rmSync(reg);
  const shown = events.shownAfter('r37', 0);
  assert.ok(shown.some((e: any) => e.type === 'relay_takeover'));
  assert.equal(shown.filter((e: any) => e.type === 'relay_unqueued').length, 2, "'and this' and 'third' run here");
});

test('Take over runs every waiting prompt, in the order sent, after its note', async () => {
  const SDK21 = '21212121-2222-3333-4444-555555555555';
  sessions.create({ id: 'r21', cwd: '/tmp', agent: 'claude', model: 'opus', permission_mode: 'default', effort: null, compact_window: null, title: 't21' });
  sessions.update('r21', { sdk_session_id: SDK21 });
  await bridge.poll({ session: SDK21, surface: 'desktop', running: true }, never);
  bridge.sendToBridge('r21', 'A');
  bridge.sendToBridge('r21', 'B'); // both wait for the turn's end
  await bridge.turn({ session: SDK21, phase: 'end' }); // Esc there: A goes in, and is turned down
  await bridge.poll({ session: SDK21, surface: 'desktop' }, never);
  bridge.dropped(SDK21, 'A', 'the session was stopped and nobody has sent input since');
  bridge.sendToBridge('r21', 'C');
  const seqs = events.shownAfter('r21', 0).filter((e: any) => e.type === 'relay_prompt').map((e: any) => e.seq);
  assert.deepEqual(await bridge.takeOver('r21'), { ok: true });
  const after = events.shownAfter('r21', 0).filter((e: any) => e.type === 'relay_takeover' || e.type === 'relay_unqueued');
  assert.deepEqual(after.map((e: any) => e.type === 'relay_takeover' ? 'note' : e.data.seq), ['note', ...seqs]);
});

test('Stop and rename from the phone reach a computer whose mod is quiet mid-turn', async (t) => {
  const SDK17 = '17171717-2222-3333-4444-555555555555';
  sessions.create({ id: 'r17', cwd: '/tmp', agent: 'claude', model: 'opus', permission_mode: 'default', effort: null, compact_window: null, title: 't17' });
  sessions.update('r17', { sdk_session_id: SDK17 });
  const holder = join(registry, '17.json'); // still running there, in a long engine call
  writeFileSync(holder, JSON.stringify({ pid: process.pid, sessionId: SDK17, entrypoint: 'claude-desktop', status: 'busy' }));
  await bridge.poll({ session: SDK17, surface: 'desktop', v: 2, running: true }, never);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 50_000 }); // no poll for 50 s
  assert.equal(bridge.interruptBridge('r17'), true, 'the Stop waits for its next poll');
  assert.equal(bridge.renameOnComputer('r17', 'Quiet'), true);
  const { cmds } = await bridge.poll({ session: SDK17, v: 2 }, never);
  assert.deepEqual(cmds.map((c) => c.kind), ['interrupt', 'rename']);
  t.mock.timers.reset();
  rmSync(holder);
  await bridge.turn({ session: SDK17, phase: 'end' });
});

test('a computer turn marked idle while its mod was quiet shows running again at its next poll', async () => {
  const { setStatus } = await import('./runner.ts');
  const SDK7 = '77777777-aaaa-3333-4444-555555555555';
  sessions.create({ id: 'r7', cwd: '/tmp', agent: 'claude', model: 'opus', permission_mode: 'default', effort: null, compact_window: null, title: 't7' });
  sessions.update('r7', { sdk_session_id: SDK7 });
  await bridge.poll({ session: SDK7, surface: 'desktop', running: true }, never);
  assert.equal(sessions.get('r7')!.status, 'running');
  setStatus('r7', 'idle'); // follow() gave up on a quiet mod
  const c = new AbortController();
  const p = bridge.poll({ session: SDK7, surface: 'desktop', running: true }, c.signal);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(sessions.get('r7')!.status, 'running');
  c.abort();
  await p;
  await bridge.turn({ session: SDK7, phase: 'end' });
});

test('a newer installed mod: an idle session is told to reload it, once per build; older mods get slash commands refused here', async () => {
  const hooks = join(process.env.RELAY_CLAUDE_PROJECTS!, '..', 'plugins', 'cache', 'relay', 'relay-bridge', '0.1.4', 'hooks');
  mkdirSync(hooks, { recursive: true });
  writeFileSync(join(hooks, 'register.tsx'), "const SELF = 'relay-bridge'\nconst BUILD = 2\n");
  const reloads = async (p: Partial<bridge.PollIn>) => (await bridge.poll({ session: SDK, surface: 'terminal', ...p }, never)).cmds.filter((c) => c.kind === 'reload').length;
  assert.equal(await reloads({ v: 4 }), 0, 'a mod without "reload" is not asked');
  assert.equal(await reloads({ v: 5, build: 1, surface: 'desktop' }), 0, "the desktop app's sessions can't reload a mod");
  assert.equal(await reloads({ v: 5, build: 1, running: true }), 0, 'not mid-turn');
  assert.equal(await reloads({ v: 5, build: 1, running: false }), 1);
  assert.equal(await reloads({ v: 5, build: 1 }), 0, 'asked once for this build');
  assert.equal(await reloads({ v: 5, build: 2 }), 0, 'already current');
  assert.equal(bridge.bridgeInfo(SDK)?.oldMod, undefined, 'current mod: no flag');
  await reloads({ v: 5, build: 1, surface: 'desktop' });
  assert.equal(bridge.bridgeInfo(SDK)?.oldMod, true, 'the phone shows the session runs an older mod');
  const SDK40 = '40404040-2222-3333-4444-555555555555';
  sessions.create({ id: 'r40', cwd: '/tmp', agent: 'claude', model: 'opus', permission_mode: 'default', effort: null, compact_window: null, title: 't40' });
  sessions.update('r40', { sdk_session_id: SDK40 });
  await bridge.poll({ session: SDK40, surface: 'desktop', v: 5, build: 1, running: true }, never);
  assert.equal((await bridge.takeOver('r40') as { code: number }).code, 409, 'not mid-turn');
  await bridge.poll({ session: SDK40, surface: 'desktop', v: 5, build: 1, running: false }, never);
  assert.deepEqual(await bridge.takeOver('r40'), { ok: true }, 'idle on an old mod: the phone can take it over');
  assert.equal(bridge.bridgeOf(SDK40), null);
  rmSync(join(hooks, '..', '..'), { recursive: true });
  // A v4 mod would hand "/compact" to its engine as a prompt, which refuses it: the phone hears why at once.
  await bridge.poll({ session: SDK, surface: 'terminal', v: 4 }, never);
  const before = events.after('r1', 0).length;
  assert.equal(bridge.sendToBridge('r1', '/compact'), true);
  const err = events.after('r1', 0).slice(before).find((e: any) => e.type === 'relay_error');
  assert.match(String((err?.data as { message?: string })?.message), /reload-plugins/);
  assert.equal((await bridge.poll({ session: SDK, surface: 'terminal', v: 4 }, never)).cmds.length, 0);
  await bridge.poll({ session: SDK, surface: 'terminal', v: 5 }, never);
  assert.equal(bridge.sendToBridge('r1', '/compact'), true);
  assert.ok((await bridge.poll({ session: SDK, surface: 'terminal', v: 5 }, never)).cmds.some((c) => c.kind === 'prompt' && c.text === '/compact'));
});

test("a poll older than the turn event it crossed, or another process's poll, doesn't flip the status", async () => {
  const SDK8 = '88888888-aaaa-3333-4444-555555555555';
  sessions.create({ id: 'r8', cwd: '/tmp', agent: 'claude', model: 'opus', permission_mode: 'default', effort: null, compact_window: null, title: 't8' });
  sessions.update('r8', { sdk_session_id: SDK8 });
  await bridge.poll({ session: SDK8, surface: 'desktop', running: false, inst: 'a', turns: 0 }, never);
  await bridge.turn({ session: SDK8, phase: 'start', inst: 'a', turns: 1 });
  await bridge.poll({ session: SDK8, surface: 'desktop', running: false, inst: 'a', turns: 0 }, never); // built before turn.start
  assert.equal(sessions.get('r8')!.status, 'running', 'a stale poll ended the turn');
  await bridge.poll({ session: SDK8, surface: 'terminal', running: false, inst: 'b', turns: 0 }, never); // `claude --resume` there, idle
  assert.equal(sessions.get('r8')!.status, 'running', "the other process's poll ended the turn");
  await bridge.turn({ session: SDK8, phase: 'end', inst: 'a', turns: 2 });
  await bridge.poll({ session: SDK8, surface: 'desktop', running: true, inst: 'a', turns: 1 }, never); // built before turn.complete
  assert.equal(sessions.get('r8')!.status, 'idle', 'a stale poll restarted the turn');
});

test("the desktop engine is never handed two phone prompts at once: one taken counts as busy; a merged line settles each", async () => {
  const { syncOutside } = await import('./runner.ts');
  const SDK9 = 'a9a9a9a9-2222-3333-4444-555555555555';
  mkdirSync(join(projects, 'q'), { recursive: true });
  const file = join(projects, 'q', `${SDK9}.jsonl`);
  writeFileSync(file, JSON.stringify({ type: 'user', message: { role: 'user', content: 'go' } }) + '\n');
  sessions.create({ id: 'r9', cwd: '/tmp', agent: 'claude', model: 'opus', permission_mode: 'default', effort: null, compact_window: null, title: 't9' });
  sessions.update('r9', { sdk_session_id: SDK9 });
  await syncOutside('r9');
  await bridge.poll({ session: SDK9, surface: 'desktop' }, never);
  bridge.sendToBridge('r9', 'one');
  await bridge.poll({ session: SDK9, surface: 'desktop' }, never); // the mod has it, its turn start not reported yet
  bridge.sendToBridge('r9', 'two');
  const sent = events.after('r9', 0).filter((e: any) => e.type === 'relay_prompt');
  assert.equal(sent[1].data.queued, true, 'mid-turn already');
  assert.deepEqual((await bridge.poll({ session: SDK9, surface: 'desktop' }, never)).cmds, [], 'waits here, not in the engine');
  // The engine merged them anyway ("one\ntwo"): that line is both prompts, not a new one.
  writeFileSync(file, JSON.stringify({ type: 'user', origin: { kind: 'plugin', name: 'relay-bridge', asUser: true }, mergedSendUuids: ['x'], message: { role: 'user', content: 'one\ntwo' } }) + '\n', { flag: 'a' });
  await syncOutside('r9');
  const after = events.after('r9', 0);
  assert.equal(after.filter((e: any) => e.type === 'relay_prompt').length, 2, 'no merged bubble');
  assert.deepEqual(after.filter((e: any) => e.type === 'relay_unqueued').map((e: any) => e.data), [{ seq: sent[1].seq }]);
});

test('two held polls for one session (a side report beside the loop): a Stop after a prompt still goes at once', async () => {
  const SDK10 = 'a10a10a1-2222-3333-4444-555555555555';
  sessions.create({ id: 'r10', cwd: '/tmp', agent: 'claude', model: 'opus', permission_mode: 'default', effort: null, compact_window: null, title: 't10' });
  sessions.update('r10', { sdk_session_id: SDK10 });
  await bridge.poll({ session: SDK10 }, never);
  const loop = bridge.poll({ session: SDK10 }, never);
  const side = bridge.poll({ session: SDK10 }, never);
  await new Promise((r) => setTimeout(r, 20)); // both waiting
  bridge.sendToBridge('r10', 'one');
  await Promise.race([loop, side]);
  const t = Date.now();
  bridge.interruptBridge('r10');
  // The mod's loop polls again as soon as its poll comes back.
  let kinds = [...(await loop).cmds, ...(await side).cmds].map((c) => c.kind);
  if (!kinds.includes('interrupt')) kinds = (await bridge.poll({ session: SDK10 }, never)).cmds.map((c) => c.kind);
  assert.ok(kinds.includes('interrupt'));
  assert.ok(Date.now() - t < 200, `the Stop waited ${Date.now() - t} ms for a held poll to time out`);
});

test('a permission dialog open on the computer (registry "waiting") while its mod is quiet: still running, and the end notifies', async (t) => {
  const { subscribeNotices } = await import('./runner.ts');
  const SDK19 = '19191919-2222-3333-4444-555555555555';
  sessions.create({ id: 'r19', cwd: '/tmp', agent: 'claude', model: 'opus', permission_mode: 'default', effort: null, compact_window: null, title: 't19' });
  sessions.update('r19', { sdk_session_id: SDK19 });
  const holder = join(registry, '19.json');
  writeFileSync(holder, JSON.stringify({ pid: process.pid, sessionId: SDK19, entrypoint: 'claude-desktop', status: 'waiting', waitingFor: 'dialog open' }));
  const done: unknown[] = [];
  const off = subscribeNotices((n) => { if (n.kind === 'done' && n.sessionId === 'r19') done.push(n); });
  await bridge.poll({ session: SDK19, surface: 'desktop', running: false }, never);
  await bridge.turn({ session: SDK19, phase: 'start', fromPhone: true });
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 60_000 }); // its mod quiet a minute
  await new Promise((r) => setTimeout(r, 1300)); // follow() looks
  const mid = sessions.get('r19')!.status;
  t.mock.timers.reset();
  await bridge.turn({ session: SDK19, phase: 'end', text: 'answer' });
  off(); rmSync(holder);
  assert.equal(mid, 'running', 'marked idle while the computer waited on an approval');
  assert.equal(done.length, 1, 'the phone-started turn ended with no "done" notice');
});

test('a prompt waiting under the old id when the desktop rewinds (a fork) goes to the fork, not lost', async (t) => {
  const OLD = '32323232-2222-3333-4444-555555555555', FORK = '32323232-9999-3333-4444-555555555555';
  sessions.create({ id: 'r32', cwd: '/tmp', agent: 'claude', model: 'opus', permission_mode: 'default', effort: null, compact_window: null, title: 't32' });
  sessions.update('r32', { sdk_session_id: OLD });
  await bridge.poll({ session: OLD, surface: 'desktop', running: true }, never);
  assert.equal(bridge.sendToBridge('r32', 'after this, run the tests'), true); // mid-turn: waits for the turn's end
  sessions.update('r32', { sdk_session_id: FORK }); // what followFork does
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 60_000 }); // the old id's mod is gone
  await bridge.poll({ session: FORK, surface: 'desktop' }, never); // the fork's mod is here
  bridge.runOrphaned();
  bridge.runOrphaned(Date.now() + 10_000);
  const got = await bridge.poll({ session: FORK, surface: 'desktop' }, never);
  t.mock.timers.reset();
  assert.deepEqual(got.cmds.map((c) => c.kind === 'prompt' && c.text), ['after this, run the tests']);
});

// #36: the Live tag asks the registry too: a mod quiet through a long engine call while its Claude Code is busy stays
// Live; a Claude Code that quit isn't Live, though its mod polled a moment ago.
test('Live follows the registry, not just the last poll', async (t) => {
  const SDK36 = '36363636-2222-3333-4444-555555555555';
  const entry = join(registry, '36.json');
  writeFileSync(entry, JSON.stringify({ pid: process.pid, sessionId: SDK36, entrypoint: 'claude-desktop', status: 'busy' }));
  await bridge.poll({ session: SDK36, surface: 'desktop' }, never);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 50_000 }); // its poll stuck in a long tool call
  assert.equal(bridge.bridgeInfo(SDK36)?.offline, undefined, 'busy there: still Live');
  t.mock.timers.reset();
  await bridge.poll({ session: SDK36, surface: 'desktop', now: true }, never);
  rmSync(entry); // the app quit: no goodbye from its mod
  assert.equal(bridge.bridgeInfo(SDK36)?.offline, true, 'gone from the registry: not Live');
});

test("a Stop from the phone before the prompt it handed over went in: the phone's next prompt goes straight to the computer", async () => {
  const SDKR = 'a5a5a5a5-7777-3333-4444-555555555555';
  sessions.create({ id: 'rrev', cwd: '/tmp', agent: 'claude', model: 'opus', permission_mode: 'default', effort: null, compact_window: null, title: 'trev' });
  sessions.update('rrev', { sdk_session_id: SDKR });
  await bridge.poll({ session: SDKR, surface: 'desktop' }, never);
  bridge.sendToBridge('rrev', 'one');
  await bridge.poll({ session: SDKR, surface: 'desktop' }, never); // the mod has it, still retrying: no turn yet
  bridge.interruptBridge('rrev'); // the mod drops it (nothing to tell Relay)
  await bridge.poll({ session: SDKR, surface: 'desktop' }, never);
  bridge.sendToBridge('rrev', 'two');
  assert.deepEqual((await bridge.poll({ session: SDKR, surface: 'desktop' }, never)).cmds.map((c: any) => c.text), ['two']);
});

// #32 across a restart: the waiting prompt's link to its Relay session is gone, the fork table isn't.
test('a prompt waiting under the old id over a restart still finds the fork', async (t) => {
  const OLD = '32323232-aaaa-3333-4444-555555555555', FORK = '32323232-bbbb-3333-4444-555555555555';
  sessions.create({ id: 'r32b', cwd: '/tmp', agent: 'claude', model: 'opus', permission_mode: 'default', effort: null, compact_window: null, title: 't32b' });
  sessions.update('r32b', { sdk_session_id: FORK });
  const { db } = await import('./db.ts');
  db.prepare(`INSERT OR REPLACE INTO left_sdk (sdk_id, session_id) VALUES (?, ?)`).run(OLD, 'r32b');
  bridge.restoreWaiting([{ sdkId: OLD, surface: 'desktop', queue: [], later: [{ text: 'kept over the restart', seq: 7 }] }]);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 60_000 });
  await bridge.poll({ session: FORK, surface: 'desktop', now: true }, never);
  bridge.runOrphaned();
  bridge.runOrphaned(Date.now() + 10_000);
  const got = await bridge.poll({ session: FORK, surface: 'desktop' }, never);
  t.mock.timers.reset();
  assert.deepEqual(got.cmds.map((c) => c.kind === 'prompt' && c.text), ['kept over the restart']);
});

test('two processes on one session: commands and the surface go to the one mid-turn, else the newest; never the other', async () => {
  const S = 'b1b1b1b1-2222-3333-4444-555555555555';
  sessions.create({ id: 'r42', cwd: '/tmp', agent: 'claude', model: 'opus', permission_mode: 'default', effort: null, compact_window: null, title: 't42' });
  sessions.update('r42', { sdk_session_id: S });
  const desk = (running = false, turns = 0) => bridge.poll({ session: S, surface: 'desktop', v: 5, running, inst: 'a', turns }, never);
  const term = (running = false, turns = 0) => bridge.poll({ session: S, surface: 'terminal', v: 5, running, inst: 'b', turns }, never);
  await desk();
  await new Promise((r) => setTimeout(r, 5));
  await term(); // `claude --resume` in a terminal, started after the desktop app
  assert.equal(bridge.sendToBridge('r42', 'hi'), true);
  assert.deepEqual((await desk()).cmds, [], "the desktop's poll took the terminal's prompt");
  assert.equal(bridge.bridgeInfo(S)?.surface, 'terminal', 'the surface followed the last poll');
  assert.deepEqual((await term()).cmds.map((c) => c.kind === 'prompt' && c.text), ['hi']);
  await bridge.turn({ session: S, phase: 'start', inst: 'a', turns: 1 }); // the desktop runs a turn now
  assert.equal(bridge.bridgeInfo(S)?.surface, 'desktop');
  bridge.interruptBridge('r42');
  assert.deepEqual((await term()).cmds, [], 'the idle terminal took the Stop');
  assert.equal(bridge.bridgeInfo(S)?.surface, 'desktop');
  assert.deepEqual((await desk(true, 1)).cmds.map((c) => c.kind), ['interrupt']);
  await bridge.turn({ session: S, phase: 'end', inst: 'a', turns: 2 });
});

test('a turn whose mod is quiet in a long tool call stays running while its beats come; a late beat changes nothing', async (t) => {
  const S = 'b2b2b2b2-2222-3333-4444-555555555555';
  sessions.create({ id: 'r43', cwd: '/tmp', agent: 'claude', model: 'opus', permission_mode: 'default', effort: null, compact_window: null, title: 't43' });
  sessions.update('r43', { sdk_session_id: S });
  await bridge.poll({ session: S, surface: 'desktop', running: true, inst: 'a', turns: 1 }, never);
  await bridge.poll({ session: S, surface: 'terminal', running: false, inst: 'b', turns: 0 }, never);
  assert.equal(sessions.get('r43')!.status, 'running');
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  for (let i = 0; i < 8; i++) { t.mock.timers.tick(10_000); await bridge.beat({ session: S, inst: 'a', turns: 1 }); } // 80 s, no poll from it
  await bridge.poll({ session: S, surface: 'terminal', running: false, inst: 'b', turns: 0 }, never);
  assert.equal(sessions.get('r43')!.status, 'running', "the other process's poll ended a turn still beating");
  assert.equal(bridge.bridgeInfo(S)?.running, true);
  assert.equal(bridge.bridgeInfo(S)?.surface, 'desktop');
  t.mock.timers.reset();
  await bridge.turn({ session: S, phase: 'end', inst: 'a', turns: 2 });
  assert.equal(sessions.get('r43')!.status, 'idle');
  await bridge.beat({ session: S, inst: 'a', turns: 1 }); // sent just before the turn ended
  assert.equal(sessions.get('r43')!.status, 'idle', 'a late beat restarted the turn');
});

test("sessions archived in the desktop app leave Relay's list, and come back when unarchived there", async () => {
  const mk = (id: string, host: string | null) => {
    sessions.create({ id, cwd: '/tmp', agent: 'claude', model: 'opus', permission_mode: 'default', effort: null, compact_window: null, title: id });
    if (host) sessions.setFamily(id, host, null);
  };
  mk('arch-a', 'local_a'); mk('arch-b', 'local_b'); mk('arch-mine', 'local_m'); mk('arch-busy', 'local_busy'); mk('arch-none', null);
  sessions.archive('arch-mine'); // archived here by the person: the desktop app doesn't bring it back
  const listed = () => new Set(sessions.list().map((s) => s.id));

  // Asked of a v6 desktop mod, once a minute across all sessions; never of a terminal or an older mod.
  const D = '99999999-2222-3333-4444-555555555555';
  bridge.askArchivesNow();
  assert.equal((await bridge.poll({ session: D, surface: 'terminal', v: 6 }, never)).archives, undefined);
  assert.equal((await bridge.poll({ session: D, surface: 'desktop', v: 5, now: true }, never)).archives, undefined);
  assert.equal((await bridge.poll({ session: D, surface: 'desktop', v: 6, now: true }, never)).archives, true);
  assert.equal((await bridge.poll({ session: D, surface: 'desktop', v: 6, now: true }, never)).archives, undefined, 'not again within the minute');

  assert.deepEqual(sessions.mirrorArchived(['local_a', 'local_m', 'local_busy'], ['local_b'], (id) => id === 'arch-busy'), { archived: 1, unarchived: 0 });
  let l = listed();
  assert.ok(!l.has('arch-a') && l.has('arch-b') && l.has('arch-busy') && l.has('arch-none') && !l.has('arch-mine'));
  bridge.mirrorArchives(['local_m'], ['local_a', 'local_m']); // unarchived in the app
  l = listed();
  assert.ok(l.has('arch-a'), 'back');
  assert.ok(!l.has('arch-mine'), "one archived in Relay stays archived");
});

test('#41 a v7 mod says how each phone prompt went: busy until it does, however long; the next waits, then goes in', async () => {
  const S = '41414141-2222-3333-4444-555555555555';
  sessions.create({ id: 'r41', cwd: '/tmp', agent: 'claude', model: 'opus', permission_mode: 'default', effort: null, compact_window: null, title: 't41' });
  sessions.update('r41', { sdk_session_id: S });
  const mod = async (delivering: string[]) => (await bridge.poll({ session: S, surface: 'desktop', v: 7, delivering }, never)).cmds as any[];
  const prompts = () => events.after('r41', 0).filter((e: any) => e.type === 'relay_prompt');
  await mod([]);
  bridge.sendToBridge('r41', 'yes');
  const [one] = await mod([]);
  const real = Date.now;
  Date.now = () => real() + 31_000; // past the 30 s older mods get: this one hasn't said, so it's still going in
  try {
    bridge.sendToBridge('r41', 'yes');
    assert.equal(prompts()[1].data.queued, true, 'mid-hand-over: queued');
    assert.deepEqual(await mod([one.id]), [], 'waits here, not in the engine beside the first');
  } finally { Date.now = real; }
  bridge.taken(S, one.id); // it went in: no turn running, so the next goes now
  const [two] = await mod([]);
  assert.equal(two.text, 'yes');
  assert.equal(two.seq, prompts()[1].seq);
  // That copy of the mod no longer lists it (reloaded, or done without a word): not in hand any more.
  await mod([]);
  bridge.sendToBridge('r41', 'three');
  assert.equal(prompts()[2].data.queued, undefined, 'idle: straight in');
  // A turn typed on the computer: the phone sees whose it is.
  await bridge.turn({ session: S, phase: 'start', fromPhone: false });
  assert.equal(bridge.bridgeInfo(S)?.by, 'computer');
  await bridge.turn({ session: S, phase: 'end' });
  assert.equal(bridge.bridgeInfo(S)?.by, undefined);
});

test('#41 a refusal names its prompt: the same words sent twice, the right one is held', async () => {
  const S = '41414141-3333-3333-4444-555555555555';
  sessions.create({ id: 'r41b', cwd: '/tmp', agent: 'claude', model: 'opus', permission_mode: 'default', effort: null, compact_window: null, title: 't41b' });
  sessions.update('r41b', { sdk_session_id: S });
  const mod = async (delivering: string[]) => (await bridge.poll({ session: S, surface: 'terminal', v: 7, delivering }, never)).cmds as any[];
  await mod([]);
  bridge.sendToBridge('r41b', 'ok');
  const [a] = await mod([]);
  bridge.sendToBridge('r41b', 'ok'); // waits for the first to go in
  bridge.taken(S, a.id);
  const [b] = await mod([a.id]);
  bridge.dropped(S, 'ok', 'the session was stopped and nobody has sent input since', b.id);
  const sent = events.after('r41b', 0).filter((e: any) => e.type === 'relay_prompt');
  assert.deepEqual(bridge.waitingNow().find((w) => w.sdkId === S)?.held?.prompts.map((p) => p.seq), [sent[1].seq], 'the second is the one held, not the first');
});

test("the phone hears what the computer's Claude Code can't take from it (#38)", async () => {
  const SDK50 = '50505050-2222-3333-4444-555555555555';
  sessions.create({ id: 'r50', cwd: '/tmp', agent: 'claude', model: 'opus', permission_mode: 'default', effort: null, compact_window: null, title: 't50' });
  sessions.update('r50', { sdk_session_id: SDK50 });
  const holder = join(registry, '50.json');
  const lacks = async (version: string, surface: string) => {
    writeFileSync(holder, JSON.stringify({ pid: process.pid, sessionId: SDK50, entrypoint: surface === 'desktop' ? 'claude-desktop' : 'cli', version, status: 'idle' }));
    await bridge.poll({ session: SDK50, surface }, never);
    return bridge.bridgeInfo(SDK50)?.lacks;
  };
  assert.deepEqual(await lacks('2.1.325', 'desktop'), ['plan', 'rewind', 'midturn'], "the desktop app's old engine");
  assert.deepEqual(await lacks('2.1.333', 'desktop'), ['plan', 'midturn'], 'rewinds from 2.1.333');
  assert.deepEqual(await lacks('2.1.335', 'desktop'), ['plan'], 'joins a turn from 2.1.335; the app still has no /plan');
  assert.equal(await lacks('2.1.340', 'terminal'), undefined, 'a current terminal takes everything');
  assert.equal((await bridge.takeOver('r50') as { code: number }).code, 409, 'so no Take over for it');
  rmSync(holder);
});

test('/clear from the phone: the chat follows that process into its new session, with what was sent meanwhile; no other does', async () => {
  const OLD = '51111111-2222-3333-4444-555555555555', NEW = '52222222-2222-3333-4444-555555555555', OTHER = '53333333-2222-3333-4444-555555555555';
  sessions.create({ id: 'rc', cwd: '/tmp', agent: 'claude', model: 'opus', permission_mode: 'default', effort: null, compact_window: null, title: 'c' });
  sessions.update('rc', { sdk_session_id: OLD });
  const poll = (session: string, inst: string) => bridge.poll({ session, inst, turns: 0, surface: 'terminal', running: false, v: 8, delivering: [] }, never);
  // One Claude Code process throughout; its mod's own id changes with the /clear (it was reloaded before).
  const reg = join(registry, '51.json'), at = (sessionId: string) => writeFileSync(reg, JSON.stringify({ pid: process.pid, sessionId, entrypoint: 'cli', version: '2.1.358', status: 'idle' }));
  const elsewhere = join(registry, '53.json');
  writeFileSync(elsewhere, JSON.stringify({ pid: process.ppid, sessionId: OTHER, entrypoint: 'cli' }));
  at(OLD);
  await poll(OLD, 'p1');
  assert.deepEqual(await clear('rc'), { ok: true, bridged: true });
  assert.deepEqual((await poll(OLD, 'p1')).cmds.map((c) => c.kind === 'prompt' && c.text), ['/clear']);
  bridge.sendToBridge('rc', 'fresh start');
  assert.equal((await poll(OTHER, 'p2')).relay, null, 'another window in a new session');
  assert.equal(sessions.get('rc')!.sdk_session_id, OLD);
  setTimeout(() => at(NEW), 150); // named a moment after the first poll
  const r = await poll(NEW, 'p9');
  assert.deepEqual([r.relay, sessions.get('rc')!.sdk_session_id, sessions.get('rc')!.synced_size], ['rc', NEW, 0]);
  assert.deepEqual(r.cmds.map((c) => c.kind === 'prompt' && c.text), ['fresh start']);
  assert.equal(events.after('rc', 0).filter((e) => e.type === 'relay_clear').length, 1);
  for (const f of [reg, elsewhere]) rmSync(f);
});
