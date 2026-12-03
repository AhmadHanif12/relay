import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
process.env.RELAY_DATA = mkdtempSync(join(tmpdir(), 'relay-bridge-'));
const projects = mkdtempSync(join(tmpdir(), 'relay-bridge-projects-'));
process.env.RELAY_CLAUDE_PROJECTS = projects;
const registry = mkdtempSync(join(tmpdir(), 'relay-bridge-running-'));
process.env.RELAY_CLAUDE_SESSIONS = registry;
process.env.CLAUDE_BIN = '/bin/false'; // a prompt Relay runs itself fails fast instead of starting Claude
const { sessions, events } = await import('./db.ts');
const bridge = await import('./bridge.ts');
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
  assert.deepEqual(bridge.bridgeInfo(SDK), { surface: 'terminal', running: false, away: false });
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
  assert.deepEqual(bridge.bridgeInfo(SDK2), { surface: 'desktop', running: false, away: false, offline: true });
  bridge.runOrphaned();
  const back = await bridge.poll({ session: SDK2 }, never); // it's back: answered at once, with the prompt
  assert.deepEqual(back.cmds.map((c) => c.kind === 'prompt' && c.text), ['still there?']);

  t.mock.timers.tick(60_000); // quiet again
  assert.equal(bridge.sendToBridge('r2', 'after it quit'), true);
  rmSync(holder); // the app closed before its mod picked the prompt up
  bridge.runOrphaned();
  assert.equal(sessions.get('r2')!.status, 'running', 'Relay runs it now, the only copy left');
  assert.equal(bridge.sendToBridge('r2', 'next'), false, 'and runs what comes after');
  const shown = events.page('r2', Number.MAX_SAFE_INTEGER, 50).events.filter((e: any) => e.type === 'relay_prompt');
  assert.deepEqual(shown.map((e: any) => e.data.text), ['still there?', 'after it quit'], 'each prompt shown once');
  t.mock.timers.reset();
});
