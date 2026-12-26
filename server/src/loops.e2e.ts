// End to end: a throwaway Relay (own data dir and port) with a real Claude Code loop and scheduled job, and a real Codex
// goal, each through a kill of Relay in the middle. Costs a few Haiku calls and some of the cheapest Codex model; opt-in:
//   RELAY_E2E=1 npm run test:e2e
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import WebSocket from 'ws';

const skip = process.env.RELAY_E2E !== '1' && 'set RELAY_E2E=1 (runs a real Claude Code and Codex, costs a few calls)';
const SERVER = resolve(import.meta.dirname, '..');
const OWNER = 'e2e@example.com';
const data = mkdtempSync(join(tmpdir(), 'relay-e2e-data-'));
const work = mkdtempSync(join(process.env.E2E_WORK ?? SERVER, '.e2e-')); // under home, as Relay wants
const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(RELAY_|CLAUDE|INVOCATION_ID$)/.test(k)));
const freePort = () => new Promise<number>((ok) => { const s = createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as { port: number }).port; s.close(() => ok(p)); }); });

let server: ChildProcess | undefined, log = '', port = 0;
const ids: string[] = [], notices: any[] = [];
after(async () => {
  for (const id of ids) await api('DELETE', `/api/sessions/${id}`).catch(() => {}); // deletes the Codex thread too
  server?.kill('SIGKILL');
  try { execFileSync('pkill', ['-KILL', '-f', join(data, 'codex.sock')]); } catch { /* already gone */ }
  for (const d of [work, data, join(homedir(), '.claude', 'projects', work.replace(/[^a-zA-Z0-9]/g, '-'))]) rmSync(d, { recursive: true, force: true });
});

const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(`http://127.0.0.1:${port}${path}`, {
    method, headers: { 'tailscale-user-login': OWNER, ...(body !== undefined && { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, json: await r.json().catch(() => null) as any };
};
async function until<T>(what: string, f: () => Promise<T | undefined | null | false>, ms = 120_000): Promise<T> {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 300))) {
    const v = await f().catch(() => null);
    if (v) return v;
  }
  throw new Error(`timed out: ${what}\n--- server log (tail)\n${log.slice(-1500)}\n--- chat (tail)\n${(await Promise.all(ids.map(chat))).join('\n').slice(-3000)}`);
}
const events = async (id: string): Promise<any[]> => (await api('GET', `/api/sessions/${id}/events?limit=500`)).json.events;
/** What the chat shows: quiet lines, answers, prompts, errors. */
const chat = async (id: string) => (await events(id)).flatMap((e) => {
  const c = e.data?.message?.content;
  return e.type === 'relay_prompt' ? [`> ${e.data.text}`] : e.type === 'relay_error' ? [`! ${e.data.message}`] : typeof c === 'string' ? [c] : Array.isArray(c) ? c.flatMap((b: any) => (b.type === 'text' ? [b.text] : b.type === 'tool_use' ? [`* ${b.name}`] : [])) : [];
}).join('\n');
const session = async (id: string) => (await api('GET', `/api/sessions/${id}`)).json;
const idle = (id: string) => until('idle', async () => { const s = await session(id); return s.status === 'idle' && s; });
const count = (s: string, what: string) => s.split(what).length - 1;

async function relayUp() {
  port = await freePort();
  server = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    cwd: SERVER, env: { ...env, RELAY_DATA: data, PORT: String(port), RELAY_OWNER: OWNER, RELAY_HOLD_MS: '1000', RELAY_TS_BIN: 'false' },
  });
  server.stdout!.on('data', (d) => { log += d; });
  server.stderr!.on('data', (d) => { log += d; });
  await until('server up', async () => (await api('GET', '/api/recent-folders')).status === 200, 30_000);
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/notices`, { headers: { 'tailscale-user-login': OWNER } });
  ws.on('message', (m) => notices.push(JSON.parse(String(m)))).on('error', () => {});
}
const killed = async () => { const s = server!, gone = new Promise((r) => s.once('exit', r)); s.kill('SIGKILL'); await gone; };
async function begin(prompt: string, more: object) {
  const r = await api('POST', '/api/sessions', { cwd: work, permission_mode: 'bypassPermissions', prompt, ...more });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  ids.push(r.json.id);
  return r.json.id as string;
}

test('Claude Code: a job and a loop outlive Relay, and each has a Stop that works', { skip, timeout: 600_000 }, async () => {
  await relayUp();
  const id = await begin("Call CronCreate with cron '* * * * *', recurring true and prompt 'Reply only: TICK'. Then call ScheduleWakeup with delaySeconds 60, noop false, reason 'test' and prompt '/loop Reply only the word PEAR and call no tool'. Then reply only: ok", { model: 'haiku' });
  await until('both listed', async () => (await session(id)).loops.length === 2);
  const s = await idle(id);
  assert.deepEqual(s.loops.map((l: any) => l.kind).sort(), ['cron', 'wakeup']);
  assert.equal((await api('GET', '/api/sessions')).json[0].loops.length, 2);

  await killed();
  await relayUp();
  assert.equal((await session(id)).loops.find((l: any) => l.kind === 'wakeup')?.held, true);
  // The job ticks again in a Claude Code nobody had to start; the lost wakeup comes from Relay, once.
  await until('the job runs again', async () => (await chat(id)).includes('Every minute: Reply only: TICK'), 150_000);
  await until('the loop runs', async () => /run by Relay[^]*^PEAR$/m.test(await chat(id)), 150_000);
  await until('the loop is over', async () => !(await session(id)).loops.some((l: any) => l.kind === 'wakeup'));
  assert.equal(count(await chat(id), '> /loop'), 1);

  const job = (await session(id)).loops[0];
  await idle(id);
  const before = notices.filter((n) => n.sessionId === id).length;
  assert.equal((await api('POST', `/api/sessions/${id}/loops/${job.id}/stop`, {})).status, 200);
  await until('the job is off', async () => !(await session(id)).loops.length);
  await idle(id);
  assert.equal(notices.filter((n) => n.sessionId === id).length, before);
  console.log(await chat(id));
});

test('Codex: a goal works turn after turn, through a kill of Relay; Stop pauses it, and the phone hears once', { skip, timeout: 600_000 }, async () => {
  if (server?.exitCode !== null || server.killed) await relayUp();
  const models: any[] = (await api('GET', '/api/models?agent=codex')).json;
  const m = models.find((x) => /luna|mini|nano/.test(x.value)) ?? models.find((x) => x.isDefault);
  const file = join(work, 'count.txt'), lines = () => (existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').length : 0);
  const id = await begin('/goal In each turn do exactly one thing: append one line "x" to count.txt and print its number of lines, with one shell command: echo x >> count.txt; wc -l count.txt. Then end the turn at once. Never append more than one line per turn. The goal is complete once count.txt has 7 lines or more.',
    { agent: 'codex', model: m.value, effort: m.efforts.includes('low') ? 'low' : null });
  await until('the goal shows', async () => (await session(id)).loops[0]?.state === 'working');
  await until('its second turn', async () => (await chat(id)).includes('Goes on with the goal'));

  await killed(); // Codex is a server of its own here: it works on
  try { execFileSync('pkill', ['-KILL', '-f', join(data, 'codex.sock')]); } catch { /* */ } // as after a reboot
  const had = lines();
  await relayUp();
  await until('it goes on by itself', async () => lines() > had);
  assert.doesNotMatch(await chat(id), /Send a message to carry on/);

  assert.equal((await api('POST', `/api/sessions/${id}/interrupt`)).status, 200);
  await idle(id);
  assert.equal((await session(id)).loops[0].state, 'paused');
  const at = lines();
  await new Promise((r) => setTimeout(r, 6000));
  assert.equal(lines(), at, 'nothing runs');
  notices.length = 0;
  assert.equal((await api('POST', `/api/sessions/${id}/prompt`, { text: '/compact' })).status, 200);
  await until('compacted', async () => (await events(id)).some((e) => e.type === 'relay_compact'));
  await idle(id);
  notices.length = 0;
  assert.equal((await api('POST', `/api/sessions/${id}/loops/goal/resume`, {})).status, 200);
  await until('reached', async () => (await chat(id)).includes('Goal reached'), 180_000);
  await idle(id);
  assert.deepEqual((await session(id)).loops, []);
  assert.equal(notices.filter((n) => n.sessionId === id && n.kind === 'done').length, 1);
  console.log(await chat(id));
});
