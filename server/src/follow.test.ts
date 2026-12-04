// Following a computer's transcript: forks, imports, titles, two writers, compactions (issues 16, 27, 28, 29, 34, 36).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
process.env.RELAY_DATA = mkdtempSync(join(tmpdir(), 'relay-follow-'));
const projects = join(mkdtempSync(join(tmpdir(), 'relay-follow-claude-')), 'projects');
mkdirSync(join(projects, 'p'), { recursive: true });
process.env.RELAY_CLAUDE_PROJECTS = projects;
const running = mkdtempSync(join(tmpdir(), 'relay-follow-running-'));
process.env.RELAY_CLAUDE_SESSIONS = running;
process.env.RELAY_HOLD_MS = '300';
process.env.CLAUDE_BIN = '/bin/false';
const { sessions, events } = await import('./db.ts');
const { followFork, seeComputerRewind } = await import('./rewind.ts');
const { transcriptEvents, titleTranscript } = await import('./terminal.ts');
const { syncOutside, renamedOnPhone } = await import('./runner.ts');
const bridge = await import('./bridge.ts');

const cwd = homedir();
const line = (uuid: string, parentUuid: string | null, type: string, content: unknown, extra: object = {}) =>
  JSON.stringify({ type, uuid, parentUuid, cwd, entrypoint: 'claude-desktop', isSidechain: false, message: { role: type, content, ...(type === 'assistant' && { model: 'claude-opus-5-5' }) }, ...extra });
const prompts = (id: string) => events.shownAfter(id, 0).filter((e) => e.type === 'relay_prompt').map((e) => (e.data as any).text);
const emitTo = (s: string, type: string, data: any) => events.append(s, type, data);
function newSession(sdk: string, title = 't', model = 'opus') {
  const id = randomUUID();
  sessions.create({ id, cwd, title, model, permission_mode: 'default', effort: null, compact_window: null });
  sessions.update(id, { sdk_session_id: sdk });
  return id;
}
/** A rewound session (orig) and its fork, as the desktop app leaves them. */
function forked(tag: string) {
  const orig = randomUUID(), fork = randomUUID();
  const kept = [line(`${tag}1`, null, 'user', 'one'), line(`${tag}2`, `${tag}1`, 'assistant', [{ type: 'text', text: 'ok' }])];
  writeFileSync(join(projects, 'p', `${orig}.jsonl`), [...kept, line(`${tag}3`, `${tag}2`, 'user', 'two')].join('\n') + '\n');
  const id = newSession(orig);
  for (const t of ['one', 'two']) events.append(id, 'relay_prompt', { text: t });
  return { id, orig, fork, kept, forkFile: join(projects, 'p', `${fork}.jsonl`) };
}

test('a rewind fork is followed one way: the session never flips back when the old window polls again', async () => {
  const { id, orig, fork, kept, forkFile } = forked('f');
  writeFileSync(forkFile, [...kept, line('f4', 'f2', 'user', 'other way')].join('\n') + '\n');
  assert.equal(await followFork(fork, cwd, emitTo), id);
  assert.equal(await followFork(orig, cwd, emitTo), null, 'not back to the id it left');
  assert.equal(await bridge.bringIn(orig), null, 'nor brought in as a second copy');
  assert.equal(sessions.get(id)!.sdk_session_id, fork);
});

test("a side chat (btw) beside a session still open on the computer is a session of its own", async () => {
  const { id, orig, fork, kept, forkFile } = forked('b');
  writeFileSync(forkFile, [...kept, line('b4', 'b2', 'user', 'side question')].join('\n') + '\n');
  const reg = join(running, `${process.pid}.json`);
  writeFileSync(reg, JSON.stringify({ pid: process.pid, sessionId: orig, entrypoint: 'claude-desktop' }));
  try {
    assert.equal(await followFork(fork, cwd, emitTo), null);
    assert.equal(sessions.get(id)!.sdk_session_id, orig);
    assert.ok(!events.shownAfter(id, 0).some((e) => e.type === 'relay_rewind'), 'nothing hidden as rewound');
  } finally { rmSync(reg); }
});

test("a fork with nothing of its own yet: synced to its end, so the first prompt typed there shows", async () => {
  const { id, fork, kept, forkFile } = forked('e');
  writeFileSync(forkFile, kept.join('\n') + '\n');
  await followFork(fork, cwd, emitTo);
  assert.equal(sessions.get(id)!.synced_size, Buffer.byteLength(kept.join('\n') + '\n'));
  appendFileSync(forkFile, line('e5', 'e2', 'user', 'the new prompt in the fork') + '\n');
  await syncOutside(id);
  assert.ok(prompts(id).includes('the new prompt in the fork'), JSON.stringify(prompts(id)));
});

test('a session brought in while its last line is half-written gets that line once it is whole', async () => {
  const sdk = randomUUID(), file = join(projects, 'p', `${sdk}.jsonl`);
  const whole = line('a1', null, 'user', 'first prompt') + '\n' + line('a2', 'a1', 'assistant', [{ type: 'text', text: 'hi' }]) + '\n';
  const last = line('a3', 'a2', 'user', 'second prompt') + '\n';
  writeFileSync(file, whole + last.slice(0, 40));
  const s = await bridge.bringIn(sdk);
  assert.ok(s);
  appendFileSync(file, last.slice(40));
  await syncOutside(s!.id);
  assert.deepEqual(prompts(s!.id), ['first prompt', 'second prompt']);
});

test("title lines: the old title written back after a phone rename, or Relay's own CLI's, don't retitle; a rename there does", async () => {
  const sdk = randomUUID(), file = join(projects, 'p', `${sdk}.jsonl`);
  const title = (t: string) => JSON.stringify({ type: 'custom-title', customTitle: t, sessionId: sdk }) + '\n';
  writeFileSync(file, line('t1', null, 'user', 'hello') + '\n' + title('Permission'));
  const id = newSession(sdk, 'Permission');
  await syncOutside(id); // first look
  renamedOnPhone(id, 'Permission');
  sessions.update(id, { title: 'Permission DESK' });
  await titleTranscript(sdk, 'Permission DESK');
  appendFileSync(file, line('t2', 't1', 'assistant', [{ type: 'text', text: 'ok' }]) + '\n' + title('Permission'));
  await syncOutside(id);
  assert.equal(sessions.get(id)!.title, 'Permission DESK', 'the old title written back is not a rename');
  appendFileSync(file, title('Renamed there'));
  await syncOutside(id);
  assert.equal(sessions.get(id)!.title, 'Renamed there');
});

test('two writers: typed on the computer past a turn Relay ran is not a rewind there', async () => {
  const id = randomUUID(), file = join(projects, 'p', `${randomUUID()}.jsonl`);
  sessions.create({ id, cwd, title: 't', model: 'opus', permission_mode: 'default', effort: null, compact_window: null });
  const seen: any[] = [];
  const emit = (_: string, type: string, data: any) => { seen.push({ type, data }); events.append(id, type, data); };
  const desk = line('w1', null, 'user', 'one') + '\n' + line('w2', 'w1', 'assistant', [{ type: 'text', text: 'ok' }]) + '\n';
  events.append(id, 'relay_prompt', { text: 'one' });
  writeFileSync(file, desk);
  await seeComputerRewind(id, file, 0, desk, emit);
  const relay = line('w3', 'w2', 'user', 'asked from the phone', { entrypoint: 'sdk-ts' }) + '\n' + line('w4', 'w3', 'assistant', [{ type: 'text', text: 'answer' }], { entrypoint: 'sdk-ts' }) + '\n';
  events.append(id, 'relay_prompt', { text: 'asked from the phone' });
  appendFileSync(file, relay);
  await seeComputerRewind(id, file, desk.length, relay, emit);
  const next = line('w5', 'w2', 'user', 'typed on the desktop') + '\n';
  appendFileSync(file, next);
  await seeComputerRewind(id, file, desk.length + relay.length, next, emit);
  assert.deepEqual(seen.map((e) => e.type), ['relay_error'], 'a note, not a rewind');
  // A real rewind there (only prompts typed there dropped) still hides them.
  const again = line('w6', 'w5', 'assistant', [{ type: 'text', text: 'ok' }]) + '\n' + line('w7', 'w2', 'user', 'redo') + '\n';
  events.append(id, 'relay_prompt', { text: 'typed on the desktop' });
  appendFileSync(file, again);
  await seeComputerRewind(id, file, desk.length + relay.length + next.length, again, emit);
  assert.equal(seen.at(-1).type, 'relay_rewind');
});

test('a /compact typed on the computer: prompt, its output, then the compaction note', () => {
  const raw = [
    JSON.stringify({ type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted', uuid: 'b', entrypoint: 'cli' }),
    JSON.stringify({ type: 'user', isCompactSummary: true, uuid: 's', entrypoint: 'cli', message: { role: 'user', content: 'This session is being continued...' } }),
    JSON.stringify({ type: 'user', isMeta: true, uuid: 'c', entrypoint: 'cli', message: { role: 'user', content: '<local-command-caveat>…</local-command-caveat>' } }),
    JSON.stringify({ type: 'user', uuid: 'n', entrypoint: 'cli', message: { role: 'user', content: '<command-name>/compact</command-name>\n<command-message>compact</command-message>\n<command-args></command-args>' } }),
    JSON.stringify({ type: 'user', uuid: 'o', entrypoint: 'cli', message: { role: 'user', content: '<local-command-stdout>Compacted </local-command-stdout>' } }),
  ].join('\n') + '\n';
  assert.deepEqual(transcriptEvents(raw, 's', true).map((e) => e.type), ['relay_prompt', 'user', 'relay_compact']);
  // An automatic compaction (no command) stays where it is.
  assert.deepEqual(transcriptEvents(raw.split('\n').slice(0, 2).join('\n'), 's', true).map((e) => e.type), ['relay_compact']);
});

test('following the computer\'s model keeps "opus[1m]" (same family)', async () => {
  const sdk = randomUUID(), file = join(projects, 'p', `${sdk}.jsonl`);
  writeFileSync(file, line('m1', null, 'user', 'hi') + '\n');
  const id = newSession(sdk, 't', 'opus[1m]');
  await syncOutside(id);
  appendFileSync(file, line('m2', 'm1', 'assistant', [{ type: 'text', text: 'ok' }]) + '\n');
  await syncOutside(id);
  assert.equal(sessions.get(id)!.model, 'opus[1m]');
  appendFileSync(file, JSON.stringify({ type: 'assistant', uuid: 'm3', parentUuid: 'm2', cwd, entrypoint: 'claude-desktop', message: { role: 'assistant', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'ok' }] } }) + '\n');
  await syncOutside(id);
  assert.equal(sessions.get(id)!.model, 'sonnet');
});

test('a transcript is read on as it grows (not again whole): half-written lines wait, a rewritten file starts over', async () => {
  const { outsideSession } = await import('./terminal.ts');
  const sdk = randomUUID(), file = join(projects, 'p', `${sdk}.jsonl`);
  writeFileSync(file, line('g1', null, 'user', 'first') + '\n');
  assert.equal((await outsideSession(sdk))!.title, 'first');
  const t = JSON.stringify({ type: 'custom-title', customTitle: 'Grown', sessionId: sdk }) + '\n';
  appendFileSync(file, line('g2', 'g1', 'assistant', [{ type: 'text', text: 'reply words' }]) + '\n' + t.slice(0, 20));
  const mid = (await outsideSession(sdk))!;
  assert.equal(mid.title, 'first', 'the half-written title waits');
  assert.match(mid.text, /reply words/);
  appendFileSync(file, t.slice(20));
  assert.equal((await outsideSession(sdk))!.title, 'Grown');
  writeFileSync(file, line('h1', null, 'user', 'rewritten') + '\n');
  const again = (await outsideSession(sdk))!;
  assert.equal(again.title, 'rewritten');
  assert.doesNotMatch(again.text, /reply words/);
});

// #32: what the phone sent that waited under the old id goes to the fork as soon as the fork is followed.
test('a phone prompt waiting under the old id goes to the fork the moment it is followed', async () => {
  const { id, orig, fork, kept, forkFile } = forked('w');
  await bridge.poll({ session: orig, surface: 'desktop', running: true, now: true }, new AbortController().signal);
  assert.equal(bridge.sendToBridge(id, 'then run the tests'), true); // mid-turn: waits for the turn's end
  writeFileSync(forkFile, [...kept, line('w4', 'w2', 'user', 'rewound here')].join('\n') + '\n');
  const got = await bridge.poll({ session: fork, surface: 'desktop' }, new AbortController().signal);
  assert.equal(sessions.get(id)!.sdk_session_id, fork);
  assert.deepEqual(got.cmds.map((c) => c.kind === 'prompt' && c.text), ['then run the tests']);
});
// #32: the same across a restart: the waiting prompt is kept under the old id, and still goes to the fork.
test('a phone prompt kept over a restart under the old id goes to the fork once it is followed', async () => {
  const { id, orig, fork, kept, forkFile } = forked('x');
  // As Relay starts again: the prompt waited mid-turn under the old id (written out as it stopped), no mod has polled yet.
  const seq = events.append(id, 'relay_prompt', { text: 'after the restart', queued: true })!.seq;
  bridge.restoreWaiting([{ sdkId: orig, surface: 'desktop', queue: [], later: [{ text: 'after the restart', seq }] }]);
  writeFileSync(forkFile, [...kept, line('x4', 'x2', 'user', 'rewound here')].join('\n') + '\n');
  const got = await bridge.poll({ session: fork, surface: 'desktop' }, new AbortController().signal);
  assert.equal(sessions.get(id)!.sdk_session_id, fork);
  assert.deepEqual(got.cmds.map((c) => c.kind === 'prompt' && c.text), ['after the restart']);
});
