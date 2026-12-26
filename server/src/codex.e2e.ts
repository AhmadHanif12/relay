// End to end: a throwaway Relay (own data dir and port) running real Codex sessions, driven through Relay's HTTP API
// as the phone would: the / menu lists Codex's skills, picking one runs it, rewind drops a turn, /review reviews,
// a wait has its row and names go both ways. Costs a few calls on
// the cheapest Codex model; opt-in:
//   RELAY_E2E=1 npm run test:e2e        (CODEX_BIN / CODEX_HOME pick another Codex install or login)
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import WebSocket from 'ws';

const ON = process.env.RELAY_E2E === '1';
const SERVER = resolve(import.meta.dirname, '..');
const OWNER = 'e2e@example.com';
const data = mkdtempSync(join(tmpdir(), 'relay-e2e-data-'));
chmodSync(data, 0o775); // as a real install's folder is under umask 002: Codex refuses its socket there unless Relay tightens it
const work = mkdtempSync(join(SERVER, '.e2e-')); // under home, as Relay wants
const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(RELAY_|CLAUDE|INVOCATION_ID$)/.test(k)));
const freePort = () => new Promise<number>((ok) => { const s = createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as { port: number }).port; s.close(() => ok(p)); }); });

let server: ChildProcess | undefined, log = '', port = 0, id = '';
after(async () => {
  if (id) await api('DELETE', `/api/sessions/${id}`).catch(() => {}); // deletes the Codex thread too
  server?.kill('SIGKILL');
  try { execFileSync('pkill', ['-KILL', '-f', join(data, 'codex.sock')]); } catch { /* already gone */ }
  for (const d of [work, data]) rmSync(d, { recursive: true, force: true });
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
    const v = await f();
    if (v) return v;
  }
  throw new Error(`timed out: ${what}\n--- server log (tail)\n${log.slice(-3000)}`);
}
const results = async () => (await api('GET', `/api/sessions/${id}/events?limit=500`)).json.events.filter((e: any) => e.type === 'result');
/** Sends a prompt (or starts the session with it) and returns Codex's answer. */
async function ask(text: string, start?: object): Promise<string> {
  const n = id ? (await results()).length : 0;
  if (start) id = (await api('POST', '/api/sessions', { ...start, prompt: text })).json.id;
  else assert.equal((await api('POST', `/api/sessions/${id}/prompt`, { text })).status, 200);
  const r = await until(`answer to ${text}`, async () => (await results())[n]);
  return String(r.data.result);
}

async function relayUp() {
  port = await freePort();
  server = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    cwd: SERVER, env: { ...env, RELAY_DATA: data, PORT: String(port), RELAY_OWNER: OWNER, RELAY_HOLD_MS: '1000', RELAY_TS_BIN: 'false', RELAY_CODEX_SHARED: '0' }, // not the user's own Codex server
  });
  server.stdout!.on('data', (d) => { log += d; });
  server.stderr!.on('data', (d) => { log += d; });
  await until('server up', async () => (await api('GET', '/api/recent-folders').catch(() => null))?.status === 200, 30_000);
}
/** The cheapest model there is, at low effort. */
async function cheapest() {
  const models: any[] = (await api('GET', '/api/models?agent=codex')).json;
  const m = models.find((x) => /luna|mini|nano/.test(x.value)) ?? models.find((x) => x.isDefault);
  return { model: m.value, effort: m.efforts.includes('low') ? 'low' : null };
}

test('Codex: skills in the / menu run, and rewind drops a turn', { skip: !ON && 'set RELAY_E2E=1 (runs a real Codex, costs a few calls)', timeout: 600_000 }, async () => {
  // Not logged in, every turn ends empty on a 401: say so instead.
  try { execFileSync(process.env.CODEX_BIN ?? 'codex', ['login', 'status'], { env, stdio: 'ignore' }); } catch { assert.fail('codex is not logged in (codex login, or CODEX_HOME=<a logged-in home>)'); }
  mkdirSync(join(work, '.agents', 'skills', 'fruit-word'), { recursive: true });
  writeFileSync(join(work, '.agents', 'skills', 'fruit-word', 'SKILL.md'),
    '---\nname: fruit-word\ndescription: Answers with the fruit word. Use only when the user explicitly invokes it.\n---\nReply with exactly this and nothing else: PINEAPPLE-42\n');
  await relayUp();

  // The / menu: the repo's skill, Codex's own, and /compact.
  const menu = (await api('GET', `/api/commands?agent=codex&cwd=${encodeURIComponent(work)}`)).json;
  assert.ok(menu.find((c: any) => c.name === 'fruit-word' && !c.builtin), JSON.stringify(menu));
  assert.ok(menu.find((c: any) => c.name === 'compact' && c.builtin));

  // auto, not default: the model may cat the SKILL.md on its own, and an
  // approval nobody answers would hang the turn.
  const start = { cwd: work, agent: 'codex', permission_mode: 'auto', ...await cheapest() };

  await ask('Remember the word APPLE. Reply only: ok', start);
  await ask('Remember the word BANANA. Reply only: ok');
  const prompts: any[] = (await api('GET', `/api/sessions/${id}/prompts`)).json;
  const banana = prompts.find((p) => p.text.includes('BANANA'));
  assert.equal((await api('POST', `/api/sessions/${id}/rewind`, { seq: banana.seq, code: true })).status, 400, 'no file backups in Codex');
  const rw = await api('POST', `/api/sessions/${id}/rewind`, { seq: banana.seq });
  assert.equal(rw.status, 200, JSON.stringify(rw.json));
  assert.match(rw.json.text, /BANANA/);
  const words = await ask('List every word I asked you to remember, comma separated, nothing else.');
  assert.match(words, /APPLE/i);
  assert.doesNotMatch(words, /BANANA/i);

  assert.match(await ask('/fruit-word'), /PINEAPPLE-42/);

  // Its own review: started by /review, its findings the answer, nothing of what it asks its reviewer in the chat. Stop ends one.
  const events = async (): Promise<any[]> => (await api('GET', `/api/sessions/${id}/events?limit=500`)).json.events;
  const session = async () => (await api('GET', `/api/sessions/${id}`)).json;
  execFileSync('git', ['init', '-q'], { cwd: work });
  writeFileSync(join(work, 'sum.js'), 'export const sum = (a, b) => a - b; // adds a and b\n');
  const shown = (await events()).filter((e) => e.type === 'relay_prompt').length;
  assert.match(await ask('/review sum.js: does it do what its comment says?'), /add|subtract/i);
  assert.equal((await events()).filter((e) => e.type === 'relay_prompt').length, shown + 1);
  assert.equal((await session()).status, 'idle');
  const n = (await results()).length;
  await api('POST', `/api/sessions/${id}/prompt`, { text: '/review' });
  await until('second review begun', async () => (await events()).filter((e) => JSON.stringify(e.data).includes('Review started')).length === 2);
  assert.equal((await api('POST', `/api/sessions/${id}/interrupt`)).status, 200);
  assert.equal((await until('stopped', async () => (await results())[n], 15_000)).data.subtype, 'error_during_execution');

  // A wait says until when. Renamed on a laptop meanwhile: the phone shows it.
  const waited = ask('Use your clock.sleep tool to wait 4 seconds, then reply ok.');
  const row = await until('the wait', async () => (await events()).flatMap((e) => (e.type === 'assistant' ? e.data.message.content : [])).find((b: any) => b.name === 'Wait'));
  assert.match(row.input.description, /^until .*\(4 s\)$/);
  const laptop = new WebSocket(`ws+unix://${join(data, 'codex.sock')}:/`);
  await new Promise((r) => laptop.once('open', r));
  laptop.send(JSON.stringify({ id: 1, method: 'initialize', params: { clientInfo: { name: 'laptop', title: 'Laptop', version: '1' }, capabilities: { experimentalApi: true } } }));
  await new Promise((r) => laptop.once('message', r));
  laptop.send(JSON.stringify({ method: 'initialized' }));
  laptop.send(JSON.stringify({ id: 2, method: 'thread/name/set', params: { threadId: (await session()).sdk_session_id, name: 'Named on the laptop' } }));
  await until('the new name', async () => (await session()).title === 'Named on the laptop', 10_000);
  laptop.close();
  await waited;
  assert.ok((await events()).some((e) => e.type === 'user' && JSON.stringify(e.data).includes('Waited 4 s')));
  assert.equal((await api('PATCH', `/api/sessions/${id}`, { title: 'Named on the phone' })).status, 200);
  await new Promise((r) => setTimeout(r, 1000));
  assert.equal((await session()).title, 'Named on the phone');

  // A command's output shows while it runs, before its result. Not tick-1: Codex never sends what came before it announced the command.
  const seen: string[] = [];
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/sessions/${id}?limit=1`, { headers: { 'tailscale-user-login': OWNER } });
  ws.on('message', (d) => {
    const e = JSON.parse(String(d));
    if (e.type === 'partial' && e.data.type === 'tool_output') seen.push(e.data.text);
    else if (e.type === 'user' && JSON.stringify(e.data).includes('tick-5')) seen.push('RESULT');
  });
  await ask('Run exactly this shell command once and wait for it to finish, then reply ok: for i in 1 2 3 4 5; do echo tick-$i; sleep 1; done');
  ws.close();
  assert.ok(seen.findIndex((x) => x.includes('tick-2') && !x.includes('tick-5')) >= 0, `nothing while it ran: ${JSON.stringify(seen)}`);
  assert.equal(seen.at(-1), 'RESULT', JSON.stringify(seen));
});

test('Codex: work that outlives its turn is listed, survives a Relay restart, and stops', { skip: !ON && 'set RELAY_E2E=1 (runs a real Codex, costs a few calls)', timeout: 400_000 }, async () => {
  if (id) await api('DELETE', `/api/sessions/${id}`);
  id = '';
  if (!server) await relayUp();
  const tasks = async (): Promise<any[]> => (await api('GET', `/api/sessions/${id}/tasks`)).json;
  const task = async (command: string) => (await tasks()).find((t) => t.description.includes(command));
  const row = async () => (await api('GET', '/api/sessions')).json.find((s: any) => s.id === id);
  const ended = async (rid: string) => (await api('GET', `/api/sessions/${id}/events?limit=500`)).json.events.filter((e: any) => e.type === 'user').map((e: any) => e.data.message.content[0]).filter((b: any) => b?.tool_use_id === rid);
  const stop = async (t: any) => (await api('POST', `/api/sessions/${id}/tasks/${t.id}/stop`, {})).status;

  await ask('Start these two shell commands, each as its own command with a yield time of 1000 ms. Leave both running in the background, do not wait for them or stop them, then reply ok.\n1: for i in $(seq 1 600); do echo tick-$i; sleep 1; done\n2: sleep 45; echo woke',
    { cwd: work, agent: 'codex', permission_mode: 'bypassPermissions', ...await cheapest() });
  await until('both listed', async () => (await row()).bg === 2);
  assert.equal((await row()).status, 'idle');
  const long = await task('tick-'), short = await task('woke');
  const out = await until('live output', async () => { const r = await api('GET', `/api/sessions/${id}/tasks/${long.id}/output`); return /tick-\d+\n/.test(r.json?.text) && r.json; });
  assert.match(out.text, /^\$ for i in/);

  server!.kill('SIGKILL'); // only Relay: its Codex lives on
  await relayUp();
  await until('still listed', async () => (await row()).live && (await row()).bg === 2);
  await until('the short one ends by itself', async () => (await task('woke')).status === 'completed');
  assert.match((await ended(short.toolUseId))[0].content, /woke/);
  assert.equal(await stop(long), 200);
  assert.equal((await task('tick-')).status, 'killed');
  assert.equal((await ended(long.toolUseId)).length, 1);
  assert.equal((await row()).bg, 0);

  // Named: asked for just a sub-agent, it now and then starts a Relay session (start_session) instead.
  await ask('With your own spawn_agent tool, not start_session, spawn one sub-agent with this task: "Run the shell command: sleep 500 ; wait for it to finish, then reply done." Do NOT wait for it: right after spawning it, end your turn by replying ok.');
  const agent = await until('the sub-agent is listed', async () => (await tasks()).find((t) => t.type === 'local_agent' && t.status === 'running'));
  await until('its command runs', async () => (await api('GET', `/api/sessions/${id}/tasks/${agent.id}/output`)).json?.entries?.length);
  assert.equal(await stop(agent), 200);
  assert.deepEqual((await tasks()).filter((t) => t.status === 'running'), []);

  // Relay and Codex both gone: nothing can still run.
  await ask('Run this shell command with a yield time of 1000 ms, leave it running in the background, then reply ok: sleep 501');
  await until('listed', async () => (await row()).bg === 1);
  const last = await task('sleep 501');
  server!.kill('SIGKILL');
  try { execFileSync('pkill', ['-KILL', '-f', join(data, 'codex.sock')]); } catch { /* already gone */ }
  await relayUp();
  await until('it ended', async () => (await row()).bg === 0);
  assert.equal((await task('sleep 501')).status, 'killed');
  assert.equal((await ended(last.toolUseId)).length, 1);
});
