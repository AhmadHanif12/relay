// Loops and scheduled jobs in Claude Code, against a stand-in for it that schedules as 2.1.358 does: a wakeup lives in the
// process, cron jobs come back when the session is resumed, and a Stop hook hears the list as each turn ends.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

const tmp = mkdtempSync(join(tmpdir(), 'relay-loops-'));
process.env.RELAY_DATA = join(tmp, 'data');
process.env.RELAY_CLAUDE_PROJECTS = join(tmp, 'projects');
process.env.RELAY_CLAUDE_SESSIONS = join(tmp, 'running');
process.env.JOBS = join(tmp, 'jobs');
process.env.RELAY_MAX_LIVE = '2';
for (const d of ['projects/p', 'running', 'jobs']) mkdirSync(join(tmp, d), { recursive: true });
const bin = process.env.CLAUDE_BIN = join(tmp, 'claude.mjs');
// Prompts it knows: "job <ms>", "loop <ms> <again|over>", "ask" (nothing scheduled), "limit", "slow".
writeFileSync(bin, `#!${process.execPath}
import { createInterface } from 'node:readline';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
const a = process.argv, resumed = a.includes('--resume') ? a[a.indexOf('--resume') + 1] : null;
const sid = resumed ?? crypto.randomUUID(), file = process.env.JOBS + '/' + sid;
const say = (o) => process.stdout.write(JSON.stringify({ session_id: sid, uuid: crypto.randomUUID(), ...o }) + '\\n');
let jobs = resumed && existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : [], wakeup = null, tick, hook, slow = false;
const crons = () => [...jobs.map((j) => ({ id: j.id, schedule: j.cron, recurring: true, prompt: j.prompt, next_fire_at: j.at })), ...(wakeup ? [{ id: 'w1', schedule: '', recurring: false, loop: true, prompt: wakeup.prompt, next_fire_at: wakeup.at }] : [])];
const save = () => writeFileSync(file, JSON.stringify(jobs));
const text = (t) => say({ type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', model: 'claude-haiku-4-5', content: [{ type: 'text', text: t }] } });
const call = (name, input, r) => { const id = crypto.randomUUID();
  say({ type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', model: 'claude-haiku-4-5', content: [{ type: 'tool_use', id, name, input }] } });
  say({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] }, tool_use_result: r }); };
const end = (over = {}) => { if (hook && !over.is_error && over.subtype !== 'error_during_execution') say({ type: 'control_request', request_id: crypto.randomUUID(), request: { subtype: 'hook_callback', callback_id: hook, input: { hook_event_name: 'Stop', session_crons: crons() } } });
  say({ type: 'result', subtype: 'success', is_error: false, num_turns: 1, result: '', ...over }); };
const sleepFor = (ms, prompt, noop) => { wakeup = { at: Date.now() + ms, prompt }; call('ScheduleWakeup', { delaySeconds: ms / 1000, noop, prompt }, { scheduledFor: wakeup.at }); };
setInterval(() => {
  if (slow) return;
  const j = jobs.find((x) => x.at <= Date.now());
  if (j) { j.at = Date.now() + j.ms; save(); say({ type: 'command_lifecycle', state: 'started', wakeup_source: 'schedule_wakeup', command_uuid: 'c' }); tick = setTimeout(() => { text('TICK ' + j.id); end(); }, 40); return; }
  if (wakeup && wakeup.at <= Date.now()) {
    const w = wakeup; wakeup = null;
    say({ type: 'command_lifecycle', state: 'started', wakeup_source: 'loop_wakeup', command_uuid: 'c' });
    tick = setTimeout(() => { text('LOOP'); run(w.prompt, true); }, 40);
  }
}, 10);
function run(t, tick) {
  const [what, ms, more] = t.replace('/loop ', '').split(' ');
  if (what === 'job') { const j = { id: crypto.randomUUID().slice(0, 8), cron: '*/5 * * * *', prompt: 'check the build', ms: Number(ms), at: Date.now() + Number(ms) }; jobs.push(j); save(); call('CronCreate', { cron: j.cron, prompt: j.prompt, recurring: true }, { id: j.id, humanSchedule: 'Every 5 minutes', recurring: true, nextFireAt: j.at }); }
  else if (what === 'loop' && !(tick && more === 'over')) sleepFor(Number(ms), t, !!tick);
  else if (t.includes('CronDelete')) { const id = t.match(/"(\\w+)"/)[1]; jobs = jobs.filter((x) => x.id !== id); save(); call('CronDelete', { id }, { id }); }
  else if (what === 'limit') { say({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: Number(ms), rateLimitType: 'five_hour' } });
    say({ type: 'assistant', parent_tool_use_id: null, error: 'rate_limit', message: { role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: 'limit' }] } }); return end({ is_error: true }); }
  else if (what === 'bg') { say({ type: 'system', subtype: 'task_started', task_id: 'b1', task_type: 'local_bash', description: 'npm run dev' }); text('started'); }
  else if (what === 'slow') { slow = true; return text('working'); }
  else text('fine');
  end();
}
createInterface({ input: process.stdin }).on('line', (l) => {
  const m = JSON.parse(l);
  if (m.type === 'control_request') {
    const r = m.request;
    if (r.subtype === 'initialize') hook = r.hooks?.Stop?.[0]?.hookCallbackIds?.[0];
    say({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: {} } });
    if (r.subtype === 'interrupt') { slow = false; clearTimeout(tick); end({ subtype: 'error_during_execution' }); }
  } else if (m.type === 'user') { say({ type: 'system', subtype: 'init' }); run(typeof m.message.content === 'string' ? m.message.content : m.message.content[0].text, false); }
}).on('close', () => process.exit());
`);
chmodSync(bin, 0o755);
const { sessions, events } = await import('./db.ts');
const { bgTasks, emit, interrupt, isLive, release, removeTree, sendPrompt, subscribeNotices } = await import('./runner.ts');
const { transcriptEvents } = await import('./terminal.ts');
const { pendingRewind } = await import('./rewind.ts');
const bridge = await import('./bridge.ts');
const loops = await import('./loops.ts');
const skip = process.platform === 'win32' && 'runs a script as claude';
const ids: string[] = [], notices: any[] = [];
subscribeNotices((n) => notices.push(n));
after(async () => { for (const id of ids) await removeTree(id); rmSync(tmp, { recursive: true, force: true }); });

const FAR = 3_600_000;
const until = async (what: string, ok: () => unknown) => { for (let i = 0; !ok(); i++) { if (i > 600) assert.fail(`never: ${what}`); await sleep(5); } };
const of = (id: string, type: string) => events.after(id, 0).filter((e) => e.type === type).map((e) => e.data as any);
const said = (id: string) => events.after(id, 0).flatMap((e) => { const c = (e.data as any)?.message?.content; return typeof c === 'string' ? [c] : []; }).join('\n');
const turns = (id: string) => of(id, 'result').length;
const told = (id: string) => notices.filter((n) => n.sessionId === id).length;
const list = (id: string) => loops.shown(id);
function create() {
  const id = randomUUID();
  ids.push(id);
  sessions.create({ id, cwd: tmp, agent: 'claude', model: 'haiku', permission_mode: 'plan', effort: null, compact_window: null, title: 't' });
  return id;
}
async function say(id: string, text: string) {
  const n = turns(id);
  sendPrompt(id, text);
  await until(`a turn for ${text}`, () => turns(id) > n && sessions.get(id)!.status === 'idle');
  const sdk = sessions.get(id)!.sdk_session_id!;
  writeFileSync(join(tmp, 'projects/p', `${sdk}.jsonl`), ''); // resumable
  return id;
}
const drop = async (...l: string[]) => { for (const id of l) await removeTree(id); };

test('a loop and a job show with what they do; one run is introduced, and one that found nothing new is not news', { skip }, async () => {
  const id = await say(await say(create(), 'job 3600000'), '/loop loop 60 again');
  const [job, loop] = list(id);
  assert.deepEqual([job.kind, job.text, job.every, job.state], ['cron', 'check the build', 'Every 5 minutes', 'waiting']);
  assert.deepEqual([loop.id, loop.text, loop.state, 'prompt' in loop], ['wakeup', 'loop 60 again', 'waiting', false]);
  const n = turns(id), before = told(id);
  await until('two runs', () => turns(id) >= n + 2);
  assert.match(said(id), /Loop: loop 60 again/);
  assert.equal(told(id), before);
  assert.equal(of(id, 'command_lifecycle').length, 0);
  await drop(id);
});

test('a loop that sets no next run is over, and says so', { skip }, async () => {
  const id = await say(create(), '/loop loop 60 over'), before = told(id);
  await until('its last run', () => /The loop is over/.test(said(id)));
  assert.deepEqual(list(id), []);
  assert.equal(told(id), before + 1);
  await drop(id);
});

test('Stop on a turn ends the loop, not the jobs; a wakeup left in the process does nothing', { skip }, async () => {
  const id = await say(await say(create(), 'job 3600000'), '/loop loop 400 again');
  sendPrompt(id, 'slow');
  await until('at work', () => JSON.stringify(of(id, 'assistant')).includes('working'));
  await interrupt(id);
  await until('stopped', () => sessions.get(id)!.status === 'idle');
  assert.deepEqual(list(id).map((l) => l.kind), ['cron']);
  assert.match(said(id), /Stopped, and the loop with it: loop 400 again\. A scheduled job goes on/);
  const before = told(id), n = turns(id);
  await until('the leftover wakeup is cut off', () => turns(id) > n);
  assert.doesNotMatch(said(id), /Loop: /);
  assert.equal(told(id), before);
  await loops.tick(Date.now() + 60_000); // its process closes, and another one brings the job back
  assert.deepEqual([isLive(id), list(id).map((l) => l.kind)], [true, ['cron']]);
  await drop(id);
});

test('a background command its turns left: Stop ends the loop and leaves the command, whose process stays', { skip }, async () => {
  const id = await say(await say(create(), 'bg'), '/loop loop 400 again');
  assert.equal(bgTasks(id), 1);
  assert.equal(await loops.act(id, 'wakeup', 'stop'), null);
  assert.deepEqual(list(id), []);
  const n = turns(id);
  await loops.tick(Date.now() + 60_000);
  assert.deepEqual([isLive(id), bgTasks(id)], [true, 1]);
  await until('the leftover wakeup is cut off', () => turns(id) > n);
  assert.doesNotMatch(said(id), /Loop: /);
  // A limit: its process can't close, so what it starts meanwhile is cut off too.
  await say(id, 'job 300');
  await say(id, `limit ${Math.floor(Date.now() / 1000) + 600}`);
  const m = turns(id), before = told(id);
  await until('its job is cut off', () => turns(id) > m);
  assert.deepEqual([list(id)[0].state, told(id)], ['limited', before]);
  await drop(id);
});

test("a job's own Stop has Claude take it off, without a word to the phone", { skip }, async () => {
  const id = await say(create(), 'job 3600000'), before = told(id), lid = list(id)[0].id;
  assert.equal(await loops.act(id, lid, 'stop'), null);
  assert.equal(list(id)[0].state, 'stopping');
  await until('gone', () => !list(id).length && sessions.get(id)!.status === 'idle');
  assert.equal(told(id), before);
  assert.equal(of(id, 'relay_prompt').length, 1);
  assert.match((await loops.act(id, lid, 'stop'))!, /running anymore/);
  await drop(id);
});

test('its process gone: the job is started again, the lost wakeup is sent once when due', { skip }, async () => {
  const id = await say(await say(create(), 'job 3600000'), '/loop loop 3600000 over');
  release(id);
  assert.equal(list(id).find((l) => l.kind === 'wakeup')!.held, true);
  await loops.tick();
  assert.equal(isLive(id), true);
  assert.deepEqual(of(id, 'relay_prompt').length, 2);
  await say(id, 'ask'); // that process doesn't know the wakeup: still Relay's
  assert.equal(list(id).find((l) => l.kind === 'wakeup')!.held, true);
  assert.equal(isLive(id), true, 'and sent though the jobs keep that one open');
  const n = turns(id);
  await Promise.all([loops.tick(Date.now() + FAR + 1000), loops.tick(Date.now() + FAR + 1000)]);
  await until('sent', () => turns(id) > n);
  await loops.tick(Date.now() + FAR * 3);
  assert.equal(of(id, 'relay_prompt').filter((p) => p.text.startsWith('/loop')).length, 2, 'once by the user, once by Relay');
  await drop(id);
});

test('a restart finds them on disk; a wakeup is Relay\'s then, unless its run was cut off and goes on', { skip }, async () => {
  const mk = (state: string) => { const id = create(); emit(id, 'relay_loops', { loops: [{ id: 'wakeup', kind: 'wakeup', text: state, prompt: '/loop x', at: Date.now() + FAR, state }, { id: 'j', kind: 'cron', text: 'job', state: 'stopping' }] }); return id; };
  const [waits, cut, lost] = [mk('waiting'), mk('working'), mk('working')];
  const code = `const { sessions } = await import('./src/db.ts'); const l = await import('./src/loops.ts'); l.restore(['${cut}']);
    console.log(JSON.stringify(['${waits}', '${cut}', '${lost}'].map((id) => l.listOf(id).map((x) => [x.id, x.state, !!x.held])))); process.exit(0)`;
  const out = JSON.parse(execFileSync(process.execPath, ['--no-warnings', '--import', 'tsx', '--input-type=module', '-e', code], { cwd: join(import.meta.dirname, '..'), encoding: 'utf8' }));
  const job = ['j', 'waiting', false];
  assert.deepEqual(out, [[['wakeup', 'waiting', true], job], [['wakeup', 'working', false], job], [job]]);
  assert.match(said(lost), /ended when Relay stopped in the middle/);
});

test('a loop in a terminal shows, and ends with it; one Relay lent it comes back', { skip }, async () => {
  const id = create(), sdk = randomUUID(), at = Date.now() + FAR;
  sessions.update(id, { sdk_session_id: sdk });
  writeFileSync(join(tmp, 'projects/p', `${sdk}.jsonl`), '');
  const running = join(tmp, 'running', '1.json');
  writeFileSync(running, JSON.stringify({ sessionId: sdk, pid: process.pid, entrypoint: 'cli' }));
  const lines = [
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'a', name: 'ScheduleWakeup', input: { prompt: '/loop watch CI' } }] } },
    { type: 'user', toolUseResult: { scheduledFor: at }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a', content: 'ok' }] } },
  ].map((o) => JSON.stringify(o)).join('\n');
  for (const e of transcriptEvents(lines, sdk)) emit(id, e.type, e.data);
  assert.deepEqual([list(id)[0].text, list(id)[0].there], ['watch CI', 'theirs']);
  assert.match((await loops.act(id, 'wakeup', 'stop'))!, /without the Relay mod/);
  const wake = transcriptEvents(JSON.stringify({ type: 'user', wakeupSource: 'loop_wakeup', message: { role: 'user', content: '<command-name>/loop</command-name>' } }), sdk);
  assert.deepEqual(wake.map((e) => e.type), ['relay_wake'], 'not a prompt of the user');
  // Its mod takes the Stop.
  const cmds = async () => (await bridge.poll({ session: sdk, surface: 'terminal', v: 8, now: false }, AbortSignal.abort())).cmds as any[];
  await cmds();
  assert.equal(await loops.act(id, 'wakeup', 'stop'), null);
  assert.deepEqual((await cmds()).map((c) => [c.kind, c.loop]), [['endloop', 'wakeup']]);
  loops.endedThere(id, 'wakeup', false, 'busy');
  assert.equal(list(id)[0].state, 'waiting');
  rmSync(running);
  await loops.tick();
  assert.equal(list(id).length, 1, 'one look is not enough');
  await loops.tick(Date.now() + 11_000);
  assert.deepEqual(list(id), []);
  assert.match(said(id), /Ended with Claude Code on your computer/);
  // Relay's own job while a computer has the session: it runs there, and here again after.
  const own = await say(create(), 'job 3600000'), osdk = sessions.get(own)!.sdk_session_id!;
  writeFileSync(running, JSON.stringify({ sessionId: osdk, pid: process.pid, entrypoint: 'cli' }));
  await loops.tick();
  assert.deepEqual([isLive(own), list(own)[0].there], [false, 'lent']);
  rmSync(running);
  await loops.tick(); await loops.tick(Date.now() + 11_000);
  assert.deepEqual([isLive(own), list(own)[0].there], [true, undefined]);
  await drop(own);
});

test('a plan limit: jobs wait for the reset with their process closed, then go on', { skip }, async () => {
  const id = await say(create(), 'job 3600000'), reset = Math.floor(Date.now() / 1000) + 600;
  await say(id, `limit ${reset}`);
  assert.deepEqual([list(id)[0].state, list(id)[0].at! >= reset * 1000], ['limited', true]);
  await loops.tick();
  assert.equal(isLive(id), false);
  await loops.tick();
  assert.equal(isLive(id), false, 'not before the reset');
  await loops.tick((reset + 120) * 1000);
  assert.deepEqual([isLive(id), list(id)[0].state], [true, 'waiting']);
  await drop(id);
});

test('making room: a session with nothing scheduled closes first, and one that was closed comes back in time', { skip }, async () => {
  const loop = await say(create(), 'job 3600000'), plain = await say(create(), 'ask');
  const third = await say(create(), 'job 7200000');
  assert.deepEqual([isLive(loop), isLive(plain), isLive(third)], [true, false, true]);
  const fourth = await say(create(), 'ask');
  assert.deepEqual([isLive(loop), isLive(third)], [true, false], 'the one whose next run is furthest');
  await loops.tick();
  assert.equal(isLive(third), false, 'no room, and not due');
  await loops.tick(Date.now() + 7_200_000);
  assert.equal(isLive(third), true);
  await drop(loop, plain, third, fourth);
});

test('a rewind takes back what was scheduled after its point, and archiving ends everything', { skip }, async () => {
  const id = await say(create(), 'job 3600000');
  const from = events.after(id, 0).at(-1)!.seq + 1;
  await say(id, 'job 3600000');
  assert.equal(list(id).length, 2);
  release(id); // rewind.ts closeOwn
  emit(id, 'relay_rewind', { from, at: 'kept', text: '' });
  assert.equal(list(id).length, 1);
  assert.equal(events.after(id, 0).at(-1)!.type, 'relay_loops', 'told again: the chat dropped the range');
  assert.equal(pendingRewind(id), 'kept');
  emit(id, 'assistant', { message: { content: [] } });
  assert.equal(pendingRewind(id), null, 'a job ran since: that is kept');
  await loops.tick();
  sessions.archive(id);
  await interrupt(id);
  assert.deepEqual(list(id), []);
  await loops.tick(Date.now() + 60_000);
  assert.equal(isLive(id), false);
});

test('Claude Code that will not start for a job: three tries, then the phone hears', { skip }, async () => {
  const id = await say(create(), 'job 3600000');
  release(id);
  writeFileSync(bin, 'process.exit(1)');
  let now = Date.now();
  for (let i = 0; i < 4; i++) { await loops.tick(now += 600_000); await until('failed', () => !isLive(id)); }
  assert.deepEqual(list(id), []);
  assert.match(of(id, 'relay_error').at(-1).message, /no longer runs: check the build/);
});
