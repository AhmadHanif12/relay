import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

const home = mkdtempSync(join(tmpdir(), 'relay-rewind-'));
process.env.HOME = home;
process.env.RELAY_DATA = join(home, 'data');
process.env.RELAY_CLAUDE_PROJECTS = join(home, 'projects');
process.env.CLAUDE_BIN = '/bin/false';
const { sessions, events } = await import('./db.ts');
const { filesAt, putBack } = await import('./rewind.ts');
const restoreFiles = async (sdk: string, cwd: string, uuid: string) => putBack(await filesAt(sdk, cwd, uuid));

const hash = (p: string) => createHash('sha256').update(p).digest('hex').slice(0, 16);

test('files go back to the prompt: its snapshot, else v1, else removed; last turn included', async () => {
  const sdk = randomUUID(), cwd = join(home, 'w');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(join(home, 'projects', 'p'), { recursive: true });
  const fh = join(home, '.claude', 'file-history', sdk);
  mkdirSync(fh, { recursive: true });
  const a = join(cwd, 'a.txt'), b = join(cwd, 'b.txt'), c = join(cwd, 'c.txt'), d = join(cwd, 'd.txt');
  // a: alpha (v1) -> beta (v2, at prompt 2) -> delta now. b: created in prompt 2's turn (no v1). c: created in the last
  // turn, in no snapshot. d: existed (v1 "orig"), first edited in the last turn.
  writeFileSync(join(fh, `${hash(a)}@v1`), 'alpha'); writeFileSync(join(fh, `${hash(a)}@v2`), 'beta');
  writeFileSync(join(fh, `${hash(b)}@v2`), 'gamma'); writeFileSync(join(fh, `${hash(d)}@v1`), 'orig');
  writeFileSync(a, 'delta'); writeFileSync(b, 'gamma'); writeFileSync(c, 'zeta'); writeFileSync(d, 'changed');
  const snap = (id: string, files: Record<string, string>) => JSON.stringify({ type: 'file-history-snapshot', messageId: id,
    snapshot: { messageId: id, trackedFileBackups: Object.fromEntries(Object.entries(files).map(([f, n]) => [f, { backupFileName: n, version: 1 }])) } });
  const use = (name: string, path: string) => JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name, input: { file_path: path } }] } });
  const p2 = randomUUID();
  writeFileSync(join(home, 'projects', 'p', `${sdk}.jsonl`), [
    snap(randomUUID(), {}),
    snap(p2, { 'a.txt': `${hash(a)}@v2` }), JSON.stringify({ type: 'user', uuid: p2, message: { content: 'p2' } }), use('Write', b),
    snap(randomUUID(), { 'a.txt': `${hash(a)}@v2`, 'b.txt': `${hash(b)}@v2` }), use('Edit', a), use('Write', c), use('Edit', d),
  ].join('\n') + '\n');

  const changed = await restoreFiles(sdk, cwd, p2);
  assert.equal(readFileSync(a, 'utf8'), 'beta');
  assert.ok(!existsSync(b) && !existsSync(c));
  assert.equal(readFileSync(d, 'utf8'), 'orig');
  assert.deepEqual(changed.sort(), [a, b, c, d].sort());
  await assert.rejects(restoreFiles(sdk, cwd, randomUUID()), /No file backups/);
});

test('a rewound range is hidden from the chat but kept in the log', () => {
  const id = randomUUID();
  sessions.create({ id, cwd: home, title: 't', model: 'opus', permission_mode: 'default', effort: null, compact_window: null });
  for (const t of ['one', 'two', 'three']) events.append(id, 'relay_prompt', { text: t });
  events.append(id, 'relay_rewind', { from: 2, at: null, text: 'two' });
  events.append(id, 'relay_prompt', { text: 'two again' });
  assert.deepEqual(events.shownAfter(id, 0).map((e) => (e.type === 'relay_prompt' ? (e.data as any).text : e.type)), ['one', 'relay_rewind', 'two again']);
  assert.deepEqual(events.page(id, 99, 10).events.map((e) => e.seq), [1, 4, 5]);
  assert.equal(events.after(id, 0).length, 5);
});

test('a rewind made on the computer hides the dropped prompts when the next prompt lands', async () => {
  const { seeComputerRewind } = await import('./rewind.ts');
  const id = randomUUID(), file = join(home, 'projects', 'p', `${randomUUID()}.jsonl`);
  sessions.create({ id, cwd: home, title: 't', model: 'opus', permission_mode: 'default', effort: null, compact_window: null });
  const line = (uuid: string, parentUuid: string | null, type: string, content: unknown) => JSON.stringify({ type, uuid, parentUuid, message: { role: type, content } });
  const before = [line('u1', null, 'user', 'one'), line('a1', 'u1', 'assistant', [{ type: 'text', text: 'ok' }]),
    line('u2', 'a1', 'user', 'two'), line('a2', 'u2', 'assistant', [{ type: 'text', text: 'ok' }]),
    line('u3', 'a2', 'user', 'three'), line('a3', 'u3', 'assistant', [{ type: 'text', text: 'ok' }])].join('\n') + '\n';
  for (const t of ['one', 'two', 'three']) events.append(id, 'relay_prompt', { text: t });
  const seen: any[] = [];
  const emit = (_: string, type: string, data: any) => { seen.push(data); events.append(id, type, data); };
  writeFileSync(file, before);
  await seeComputerRewind(id, file, 0, before, emit); // reading along: nothing dropped
  assert.equal(seen.length, 0);
  const next = line('u4', 'a1', 'user', 'two, again') + '\n'; // /rewind to before "two", then a new prompt
  writeFileSync(file, before + next);
  await seeComputerRewind(id, file, before.length, next, emit);
  assert.deepEqual(seen.map((d) => [d.from, d.text]), [[2, 'two']]);
  // Its echo after a rewind from the phone (already hidden there) changes nothing.
  const again = line('u5', 'u1', 'user', 'retry') + '\n';
  await seeComputerRewind(id, file, before.length + next.length, again, emit);
  assert.equal(seen.length, 1);
});

test("the desktop app's rewind (a fork) moves the Relay session to the fork and hides the dropped turns", async () => {
  const { followFork } = await import('./rewind.ts');
  const id = randomUUID(), orig = randomUUID(), forkId = randomUUID(), cwd = join(home, 'f');
  const line = (uuid: string, parentUuid: string | null, type: string, content: unknown) => JSON.stringify({ type, uuid, parentUuid, cwd, message: { role: type, content } });
  const kept = [line('p1', null, 'user', 'one'), line('r1', 'p1', 'assistant', [{ type: 'text', text: 'ok' }])];
  writeFileSync(join(home, 'projects', 'p', `${orig}.jsonl`), [...kept, line('p2', 'r1', 'user', 'two'), line('r2', 'p2', 'assistant', [{ type: 'text', text: 'ok' }])].join('\n') + '\n');
  const forkText = [...kept, line('p3', 'r1', 'user', 'two, edited')].join('\n') + '\n';
  writeFileSync(join(home, 'projects', 'p', `${forkId}.jsonl`), forkText);
  sessions.create({ id, cwd, title: 't', model: 'opus', permission_mode: 'default', effort: null, compact_window: null });
  sessions.update(id, { sdk_session_id: orig });
  for (const t of ['one', 'two']) events.append(id, 'relay_prompt', { text: t });
  const emit = (s: string, type: string, data: any) => events.append(s, type, data);
  assert.equal(await followFork(forkId, cwd, emit), id);
  assert.equal(sessions.get(id)!.sdk_session_id, forkId);
  assert.deepEqual(events.shownAfter(id, 0).map((e) => e.type === 'relay_prompt' ? (e.data as any).text : e.type), ['one', 'relay_rewind']);
  assert.equal(sessions.get(id)!.synced_size, Buffer.byteLength(kept.join('\n') + '\n')); // reads on from "two, edited"
  assert.equal(await followFork(randomUUID(), cwd, emit), null);
});

test('/rewind list: the prompts still in the chat, newest first; the opening one marked (nothing before it)', async () => {
  const { promptsOf } = await import('./rewind.ts');
  const id = randomUUID();
  sessions.create({ id, cwd: home, agent: 'claude', model: 'opus', permission_mode: 'default', effort: null, compact_window: null, title: 't' });
  const one = events.append(id, 'relay_prompt', { text: 'one' }).seq;
  const two = events.append(id, 'relay_prompt', { text: 'two' }).seq;
  events.append(id, 'relay_prompt', { text: 'three' });
  assert.deepEqual(promptsOf(id), [{ seq: two + 1, text: 'three', first: false }, { seq: two, text: 'two', first: false }, { seq: one, text: 'one', first: true }]);
  events.append(id, 'relay_rewind', { from: two }); // rewound to before 'two'
  assert.deepEqual(promptsOf(id).map((p) => p.text), ['one']);
});

test('/rewind list: commands run on the computer (/rename, /compact…) are no turn to go back to; skills are', async () => {
  const { promptsOf } = await import('./rewind.ts');
  const id = randomUUID();
  sessions.create({ id, cwd: home, agent: 'claude', model: 'opus', permission_mode: 'default', effort: null, compact_window: null, title: 't' });
  for (const text of ['one', '/rename New name', '/review the diff', '/compact', ' /rewind', '/renamer'])
    events.append(id, 'relay_prompt', { text });
  assert.deepEqual(promptsOf(id).map((p) => p.text), ['/renamer', '/review the diff', 'one']);
});
