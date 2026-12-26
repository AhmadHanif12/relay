// Carrying on after a plan limit, against a stand-in for Claude Code that answers with the events 2.1.358 gave when an
// API said "limit reached" (the plan's own limit was never reached for this).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

const tmp = mkdtempSync(join(tmpdir(), 'relay-limit-'));
process.env.RELAY_DATA = join(tmp, 'data');
process.env.RELAY_CLAUDE_PROJECTS = join(tmp, 'projects');
process.env.RELAY_CLAUDE_SESSIONS = join(tmp, 'running');
const STATE = process.env.LIMIT_STATE = join(tmp, 'state'); // the reset (unix seconds) while limited, else empty
const bin = process.env.CLAUDE_BIN = join(tmp, 'claude.mjs');
writeFileSync(bin, `#!${process.execPath}
import { createInterface } from 'node:readline';
import { readFileSync } from 'node:fs';
const say = (o) => process.stdout.write(JSON.stringify({ session_id: 's', uuid: 'u', ...o }) + '\\n');
let told = '';
createInterface({ input: process.stdin }).on('line', (l) => {
  const m = JSON.parse(l);
  if (m.type === 'control_request') return say({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: {} } });
  const reply = (text) => { say({ type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text }] } }); say({ type: 'result', subtype: 'success', is_error: false }); };
  if (m.type === 'control_response') return reply(JSON.stringify(m.response.response));
  if (m.type !== 'user') return;
  if (m.message.content === 'ARGS') return reply(JSON.stringify(process.argv));
  if (m.message.content.startsWith('SAY')) return JSON.parse(m.message.content.slice(3)).forEach(say); // a test's own events
  const at = readFileSync(process.env.LIMIT_STATE, 'utf8');
  if (at && at !== told) say({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: Number(at), rateLimitType: 'five_hour' } }); // only when it changed
  told = at;
  const text = at ? "You've hit your 5-hour limit" : 'Done.';
  say({ type: 'assistant', parent_tool_use_id: null, ...(at && { error: 'rate_limit' }), message: { role: 'assistant', model: at ? '<synthetic>' : 'claude-haiku-4-5', content: [{ type: 'text', text }] } });
  say({ type: 'result', subtype: 'success', is_error: !!at, num_turns: 1, result: text });
});
`);
chmodSync(bin, 0o755);
const { sessions, events } = await import('./db.ts');
const { answerApproval, ask, sendPrompt, interrupt, removeTree, subscribeNotices, emit, turnEnded, waitingOn } = await import('./runner.ts');
const { transcriptEvents, limitReset } = await import('./terminal.ts');
const limit = await import('./limit.ts');
const skip = process.platform === 'win32' && 'runs a script as claude';
const ids: string[] = [], notices: any[] = [];
subscribeNotices((n) => notices.push(n));
after(async () => { for (const id of ids) await removeTree(id); });

const HOUR = 3600_000, soon = Math.floor(Date.now() / 1000) + 3600;
const limited = (at: number | null) => writeFileSync(STATE, at ? String(at) : '');
const of = (id: string, type: string) => events.after(id, 0).filter((e) => e.type === type).map((e) => ({ ...(e.data as any), n: e.seq }));
const states = (id: string) => of(id, 'relay_limit_set').map((d) => d.state);
const prompts = (id: string) => of(id, 'relay_prompt').map((d) => d.text);
const turns = async (id: string, n: number) => { for (let i = 0; of(id, 'result').length < n; i++) { if (i > 1000) assert.fail(`no turn ${n}`); await sleep(5); } await sleep(10); };
function create() {
  const id = randomUUID();
  ids.push(id);
  sessions.create({ id, cwd: tmp, agent: 'claude', model: 'haiku', permission_mode: 'plan', effort: null, compact_window: null, title: 't' });
  return id;
}
async function stopped() {
  const id = create();
  limited(soon);
  sendPrompt(id, 'go');
  await turns(id, 1);
  return id;
}
const offer = (id: string) => of(id, 'relay_limit').at(-1);

test('a turn the limit stopped offers its reset; each time, though Claude Code says it once', { skip }, async () => {
  const id = await stopped();
  assert.equal(offer(id).resetsAt, soon * 1000);
  sendPrompt(id, 'again');
  await turns(id, 2);
  assert.equal(of(id, 'relay_limit').length, 2);
  limited(null);
  sendPrompt(id, 'fine now');
  await turns(id, 3);
  assert.equal(of(id, 'relay_limit').length, 2);
});

test('nothing goes out unasked; once asked, one message after the reset, with a notification', { skip }, async () => {
  const id = await stopped();
  await limit.tick(soon * 1000 + HOUR);
  assert.deepEqual(prompts(id), ['go']);
  assert.equal(limit.schedule(id, offer(id).n), null);
  assert.equal(limit.schedule(id, offer(id).n), null, 'tapped twice');
  await limit.tick(soon * 1000); // at the reset, not yet past the margin
  assert.deepEqual(prompts(id), ['go']);
  limited(null); notices.length = 0;
  await Promise.all([limit.tick(soon * 1000 + HOUR), limit.tick(soon * 1000 + HOUR)]); // late, as after a sleep
  await turns(id, 2);
  assert.deepEqual(prompts(id), ['go', limit.CONTINUE]);
  assert.deepEqual(states(id), ['scheduled', 'sent']);
  assert.match(notices.find((n) => n.sessionId === id).preview, /carrying on/);
  assert.match(limit.schedule(id, offer(id).n)!, /moved on/);
});

test('cancelled by hand, by a message, Stop, a rewind or archiving; not by a sub-session', { skip }, async () => {
  const id = await stopped(), { n } = offer(id);
  limit.schedule(id, n);
  emit(id, 'relay_prompt', { text: 'report', from: 'child' });
  assert.deepEqual(states(id), ['scheduled']);
  assert.equal(limit.cancel(id), true);
  assert.equal(limit.cancel(id), false);
  assert.equal(limit.schedule(id, n), null, 'offered again');
  emit(id, 'relay_prompt', { text: 'typed on the computer', from: 'user' });
  assert.deepEqual(states(id), ['scheduled', 'cancelled', 'scheduled', 'cancelled']);
  const other = await stopped();
  limit.schedule(other, offer(other).n);
  emit(other, 'relay_rewind', { from: 1 });
  assert.equal(states(other).at(-1), 'cancelled');
  const halted = await stopped();
  limit.schedule(halted, offer(halted).n);
  await interrupt(halted);
  assert.equal(states(halted).at(-1), 'cancelled', 'Stop, while a report runs');
  const put = await stopped();
  limit.schedule(put, offer(put).n);
  sessions.archive(put);
  await limit.tick(soon * 1000 + HOUR);
  assert.deepEqual([states(put).at(-1), prompts(put)], ['cancelled', ['go']]);
});

test('at the reset, an open question waits for its answer; a session open on the computer without the mod is left alone', { skip }, async () => {
  const id = await stopped(), late = soon * 1000 + HOUR;
  limited(null);
  limit.schedule(id, offer(id).n);
  const q = ask(id, 'AskUserQuestion', { questions: [] }, false, () => {});
  await limit.tick(late);
  assert.deepEqual([waitingOn(id), states(id)], [[q], ['scheduled']]);
  answerApproval(id, q, { decision: 'deny' });
  const sdk = randomUUID(), entry = join(process.env.RELAY_CLAUDE_SESSIONS!, 'x.json');
  sessions.update(id, { sdk_session_id: sdk });
  mkdirSync(process.env.RELAY_CLAUDE_SESSIONS!, { recursive: true });
  writeFileSync(entry, JSON.stringify({ pid: process.ppid, sessionId: sdk, entrypoint: 'cli', kind: 'interactive' }));
  await limit.tick(late);
  assert.deepEqual(states(id), ['scheduled'], 'its mod may still connect');
  notices.length = 0;
  await limit.tick(late + HOUR);
  rmSync(entry);
  assert.deepEqual([states(id), prompts(id)], [['scheduled', 'cancelled'], ['go']]);
  assert.match(notices.find((n) => n.sessionId === id).preview, /open on your computer/);
});

test('the limit still holds: once more at the new reset, then the user is told and nothing is sent', { skip }, async () => {
  const id = await stopped();
  limit.schedule(id, offer(id).n);
  limited(soon + 7200); notices.length = 0;
  await limit.tick(soon * 1000 + HOUR);
  await turns(id, 2);
  assert.deepEqual(states(id), ['scheduled', 'sent', 'scheduled']);
  assert.ok(of(id, 'relay_limit_set').at(-1).at > (soon + 7200) * 1000);
  assert.match(notices.at(-1).preview, /once more/);
  await limit.tick((soon + 7200) * 1000 + HOUR);
  await turns(id, 3);
  await limit.tick((soon + 7200) * 1000 + 9 * HOUR);
  assert.deepEqual(states(id), ['scheduled', 'sent', 'scheduled', 'sent']);
  assert.equal(prompts(id).length, 3);
  assert.match(notices.at(-1).preview, /stopped trying/);
  assert.equal(limit.schedule(id, offer(id).n), null, 'the user may choose to again');
});

test('a limit hit later, after it got through, is a new one: asked again', { skip }, async () => {
  const id = await stopped();
  limit.schedule(id, offer(id).n);
  limited(null);
  await limit.tick(soon * 1000 + HOUR);
  await turns(id, 2);
  limited(soon + 60);
  emit(id, 'relay_prompt', { text: 'report', from: 'child' });
  sendPrompt(id, 'x', 'child');
  await turns(id, 3);
  assert.deepEqual(states(id), ['scheduled', 'sent']);
});

test('scheduled survives a restart; cancelled or sent does not come back', { skip }, async () => {
  const id = await stopped(), off = await stopped();
  limit.schedule(id, offer(id).n); limit.schedule(off, offer(off).n); limit.cancel(off);
  const out = execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
    const { events } = await import('./db.ts'); const runner = await import('./runner.ts'); const limit = await import('./limit.ts');
    limit.restore(); await limit.tick(${soon * 1000 + HOUR});
    for (const id of ['${id}', '${off}']) console.log(events.after(id, 0).filter((e) => e.type === 'relay_prompt').length);
    process.exit(0);`], { env: { ...process.env, CLAUDE_BIN: '/bin/false' }, cwd: import.meta.dirname, encoding: 'utf8' });
  assert.deepEqual(out.trim().split('\n'), ['2', '1']);
});

test('only a limit that waiting lifts counts, in a transcript from the computer too', () => {
  const info = { status: 'rejected', resetsAt: soon };
  assert.equal(limitReset(info), soon * 1000);
  for (const x of [undefined, {}, { ...info, status: 'allowed' }, { status: 'rejected' }, { ...info, resetsAt: 1 }, { ...info, errorCode: 'credits_required' }]) assert.equal(limitReset(x), null);
  const line = (error: string) => JSON.stringify({ type: 'assistant', error, quotaLimits: info, message: { model: '<synthetic>', content: [{ type: 'text', text: 'x' }] } });
  assert.deepEqual(transcriptEvents(line('rate_limit'), 's').map((e) => e.type), ['assistant', 'relay_limit']);
  assert.deepEqual(transcriptEvents(line('server_error'), 's').map((e) => e.type), ['assistant']);
});

test('a sub-session stopped with its archived parent does not start the parent again', { skip }, async () => {
  const parent = create(), child = create();
  sessions.update(child, { parent_id: parent } as any);
  sessions.archive(parent);
  turnEnded(child, 'stopped', false);
  assert.deepEqual([prompts(parent), of(parent, 'relay_child').length, sessions.get(parent)!.status], [[], 1, 'idle']);
});

// ---- what else Claude Code sends (as 2.1.358 did), told by the same stand-in
const told = (id: string) => of(id, 'user').map((d) => String(d.message.content).replace(/<\/?local-command-stdout>/g, ''));
const done = { type: 'result', subtype: 'success', is_error: false, num_turns: 0, result: '' };
const play = async (id: string, list: object[], n: number) => { sendPrompt(id, `SAY${JSON.stringify(list)}`); await turns(id, n); };

test('thinking comes with its text, by the setting that changes nothing else', { skip }, async () => {
  for (const window of [null, '200000']) {
    const id = create();
    sessions.update(id, { compact_window: window });
    sendPrompt(id, 'ARGS');
    await turns(id, 1);
    const args: string[] = JSON.parse(of(id, 'assistant')[0].message.content[0].text);
    const at = args.findIndex((a) => a.startsWith('--settings'));
    assert.deepEqual(JSON.parse(args[at].includes('=') ? args[at].slice(args[at].indexOf('=') + 1) : args[at + 1]), { showThinkingSummaries: true, ...(window && { autoCompactWindow: 200000 }) });
    assert.ok(!args.some((a) => /^--(max-)?thinking/.test(a)));
  }
});

test('a prompt a hook blocked says why, in the chat and the notification; the next turn never repeats an old reply', { skip }, async () => {
  const id = create();
  limited(null);
  const info = (level: string, content: string) => ({ type: 'system', subtype: 'informational', level, content });
  sendPrompt(id, 'hello');
  await turns(id, 1);
  notices.length = 0;
  await play(id, [info('info', 'Stop hook ran'), info('warning', 'UserPromptSubmit operation blocked by hook:\nNo secrets\n\nOriginal prompt: my key is 123'), done], 2);
  assert.deepEqual(told(id), ['UserPromptSubmit operation blocked by hook:\nNo secrets']);
  assert.deepEqual(notices.map((n) => [n.kind, n.preview]), [['done', 'UserPromptSubmit operation blocked by hook:\nNo secrets']]);
  await play(id, [done], 3);
  assert.equal(notices.at(-1).preview, '', 'nothing said: the apps say Finished');
  sendPrompt(id, 'hello');
  await turns(id, 4);
  await play(id, [info('notice', 'Stop says: hi'), { type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: 'Reply' }] } }, done], 5);
  assert.equal(notices.at(-1).preview, 'Reply', 'a reply comes before a note');
});

test('retries are told once, until something gets through', { skip }, async () => {
  const id = create();
  const retry = (attempt: number) => ({ type: 'system', subtype: 'api_retry', attempt, max_retries: 10, retry_delay_ms: 1, error_status: 529, error: 'overloaded' });
  const said = { type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } };
  await play(id, [retry(1), retry(2), said, retry(1), retry(2), said, done], 1);
  assert.deepEqual(told(id), Array(2).fill('Claude is having trouble reaching its model and keeps trying: overloaded (529)'));
});

test("an MCP server's form goes to the phone and back, asked again while an answer won't do; Stop takes the card away", { skip }, async () => {
  const id = create();
  const elicit = { type: 'control_request', request_id: 'e1', request: { subtype: 'elicitation', mcp_server_name: 'asker', message: 'How many?', mode: 'form',
    requested_schema: { type: 'object', properties: { count: { type: 'integer', minimum: 1 } }, required: ['count'] } } };
  const cards = async (n: number) => { for (let i = 0; of(id, 'relay_approval').length < n; i++) { if (i > 1000) assert.fail(`no card ${n}`); await sleep(5); } return of(id, 'relay_approval')[n - 1]; };
  sendPrompt(id, `SAY${JSON.stringify([elicit])}`);
  answerApproval(id, (await cards(1)).id, { decision: 'allow', answers: { count: 'lots' } });
  const again = await cards(2);
  assert.match(again.reason, /"lots" won't do.*whole number, 1 or more\.\nHow many\?/);
  answerApproval(id, again.id, { decision: 'allow', answers: { count: '3' } });
  await turns(id, 1);
  assert.deepEqual(JSON.parse(of(id, 'assistant')[0].message.content[0].text), { action: 'accept', content: { count: 3 } });
  sendPrompt(id, `SAY${JSON.stringify([{ ...elicit, request_id: 'e2' }, { type: 'control_cancel_request', request_id: 'e2' }])}`);
  await cards(3);
  for (let i = 0; waitingOn(id).length && i < 1000; i++) await sleep(5);
  assert.deepEqual(waitingOn(id), []);
  assert.equal(of(id, 'relay_approval_result').at(-1).decision, 'cancelled');
});
