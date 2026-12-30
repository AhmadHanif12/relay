// End to end: one Codex conversation in a real `codex` terminal and in a throwaway Relay at once, whoever started it, over
// Codex's shared background server. The model is a stand-in and Codex has a home of its own, so this needs no login, costs
// nothing and leaves ~/.codex alone. Needs codex and tmux; opt-in:
//   RELAY_E2E=1 node --import tsx --test src/codex-live.e2e.ts
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile, execFileSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Duplex } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import WebSocket from 'ws';

const BIN = process.env.CODEX_BIN ?? 'codex', SERVER = resolve(import.meta.dirname, '..'), OWNER = 'e2e@example.com';
const has = (cmd: string, ...args: string[]) => { try { execFileSync(cmd, args, { stdio: 'ignore' }); return true; } catch { return false; } };
const skip = process.env.RELAY_E2E !== '1' ? 'set RELAY_E2E=1 (runs a real Codex on a stand-in model)' : !has(BIN, '--version') || !has('tmux', '-V') ? 'needs codex and tmux' : false;
const root = mkdtempSync(join(tmpdir(), 'relay-live-')), data = join(root, 'data'), home = join(root, 'codex'), TMUX = `relay-live-${process.pid}`;
const work = mkdtempSync(join(SERVER, '.e2e-')); // under home, as Relay wants
const env: NodeJS.ProcessEnv = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(RELAY_|CLAUDE|CODEX_|TMUX|INVOCATION_ID$)/.test(k))), CODEX_HOME: home, SHELL: '/bin/sh' };

/** The stand-in model: says "echo: <prompt>"; RUN x runs x, ESC x asks to run x outside the sandbox, SLOW takes 12 s. */
function model(): Promise<Server> {
  let n = 0;
  const srv = createServer(async (q, r) => {
    let body = ''; for await (const c of q) body += c;
    if (q.method === 'GET') return void r.setHeader('content-type', 'application/json').end('{"models":[],"data":[]}');
    const j = JSON.parse(body), input: any[] = j.input ?? [], id = `r${++n}`;
    const text = input.filter((x) => x.role === 'user').map((x) => (x.content ?? []).map((c: any) => c.text).join('')).at(-1) ?? '';
    const say = (type: string, o: object) => r.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...o })}\n\n`);
    r.writeHead(200, { 'content-type': 'text/event-stream' });
    say('response.created', { response: { id } });
    const run = /(?:RUN|ESC) (.+)/.exec(text), asks = /ASK (\w+)/.exec(text), out = `echo: ${text.slice(0, 80)}`;
    let item: any = { type: 'message', role: 'assistant', id: `m${n}`, content: [{ type: 'output_text', text: out }] };
    if (asks && !String(input.at(-1)?.type).includes('call_output'))
      item = { type: 'function_call', id: `f${n}`, call_id: `c${n}`, name: 'request_user_input', arguments: JSON.stringify({ questions: [{ id: 'q', header: 'Colour', question: `Which ${asks[1]}?`, options: [{ label: 'Red', description: 'warm' }, { label: 'Blue', description: 'cold' }] }] }) };
    else if (run && !String(input.at(-1)?.type).includes('call_output'))
      item = { type: 'function_call', id: `f${n}`, call_id: `c${n}`, name: 'exec_command', arguments: JSON.stringify({ cmd: run[1], ...(text.includes('ESC ') && { sandbox_permissions: 'require_escalated', justification: 'needs it' }) }) };
    else {
      say('response.output_item.added', { item: { ...item, content: [] } });
      for (let i = 0; i < (text.includes('SLOW') ? 12 : 0); i++) { say('response.output_text.delta', { item_id: item.id, delta: `t${i} ` }); await sleep(1000); }
    }
    say('response.output_item.done', { item });
    say('response.completed', { response: { id, usage: { input_tokens: 10, input_tokens_details: null, output_tokens: 5, output_tokens_details: null, total_tokens: 15 } } });
    r.end();
  });
  return new Promise((ok) => srv.listen(0, '127.0.0.1', () => ok(srv)));
}

let relay: ChildProcess | undefined, log = '', port = 0, mock: Server | undefined;
const codex = (...args: string[]) => execFileSync(BIN, args, { env, cwd: work, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const tmux = (...args: string[]) => execFileSync('tmux', ['-L', TMUX, ...args], { env, encoding: 'utf8' });
after(async () => {
  relay?.kill('SIGKILL');
  if (skip) return void rmSync(root, { recursive: true, force: true });
  try { tmux('kill-server'); } catch { /* none open */ }
  try { codex('app-server', 'daemon', 'stop'); } catch { /* never started */ }
  mock?.closeAllConnections(); mock?.close();
  try { execFileSync('pkill', ['-KILL', '-f', root]); } catch { /* all gone */ } // its updater, a private server
  for (const d of [work, root]) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});
if (skip) rmSync(work, { recursive: true, force: true });

const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(`http://127.0.0.1:${port}/api${path}`, { method, headers: { 'tailscale-user-login': OWNER, ...(body !== undefined && { 'content-type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, json: await r.json().catch(() => null) as any };
};
async function until<T>(what: string, f: () => Promise<T | undefined | null | false> | T | undefined | null | false, ms = 20_000): Promise<T> {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) { const v = await f(); if (v) return v; }
  let screens = '';
  try { for (const w of tmux('list-sessions', '-F', '#S').trim().split('\n')) screens += `\n--- ${w}\n${screen(w)}`; } catch { /* none */ }
  throw new Error(`timed out: ${what}${screens}\n--- relay\n${log.slice(-2500)}`);
}
async function relayUp() {
  relay = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], { cwd: SERVER, env: { ...env, RELAY_DATA: data, PORT: String(port), RELAY_OWNER: OWNER, RELAY_TS_BIN: 'false', CODEX_BIN: BIN } });
  for (const s of [relay.stdout!, relay.stderr!]) s.on('data', (d) => { log += d; });
  await until('Relay up', async () => (await api('GET', '/recent-folders').catch(() => null))?.status === 200, 30_000);
}
const screen = (w: string) => tmux('capture-pane', '-p', '-S', '-200', '-t', `=${w}:`).split('\n').filter((l) => l.trim()).join('\n');
const key = (w: string, k: string) => tmux('send-keys', '-t', `=${w}:`, k);
async function terminal(w: string, cmd: string) {
  tmux('new-session', '-d', '-s', w, '-x', '130', '-y', '40', '-c', work, cmd);
  await until(`${w} opens`, () => /Ask Codex|\? for shortcuts/.test(screen(w)));
}
/** Enter straight after the text would be part of a paste. */
async function type(w: string, text: string) {
  tmux('send-keys', '-t', `=${w}:`, '-l', text);
  await until(`"${text}" typed`, () => screen(w).includes(text.slice(0, 40)));
  await sleep(800); key(w, 'Enter');
}
const close = (w: string) => tmux('kill-session', '-t', `=${w}`);

const rows = async (): Promise<any[]> => (await api('GET', '/sessions')).json;
const events = async (id: string): Promise<any[]> => (await api('GET', `/sessions/${id}/events?limit=500`)).json.events;
const get = async (id: string) => (await api('GET', `/sessions/${id}`)).json;
const prompts = async (id: string) => (await events(id)).filter((e) => e.type === 'relay_prompt').map((e) => e.data.text as string);
const times = async (id: string, text: string) => (await prompts(id)).filter((p) => p === text).length;
const answers = async (id: string, text: string) => (await events(id)).filter((e) => e.type === 'assistant' && JSON.stringify(e.data).includes(`echo: ${text}`)).length;
const send = async (id: string, text: string) => assert.equal((await api('POST', `/sessions/${id}/prompt`, { text })).status, 200);
const idle = (id: string) => until('the turn ends', async () => (await get(id)).status !== 'running');
const live = (id: string, on = true) => until(on ? 'shown as live' : 'no longer shown as live', async () => !!(await get(id)).bridge === on);
const inChat = (text: string) => until(`a chat with "${text}"`, async () => { for (const s of await rows()) if ((await prompts(s.id)).includes(text)) return s; });
const approval = (id: string) => until('an approval', async () => (await get(id)).waiting[0]) as Promise<string>;

/** A client of its own on the shared server, for what the thread's settings really are. */
async function thread(threadId: string) {
  const ws = new WebSocket(`ws+unix://${home}/app-server-control/app-server-control.sock:/`);
  await new Promise((ok, no) => { ws.once('open', ok); ws.once('error', no); });
  const call = (id: number, method: string, params: object) => new Promise<any>((ok) => {
    ws.on('message', (d) => { const m = JSON.parse(String(d)); if (m.id === id && !m.method) ok(m.result ?? m.error); });
    ws.send(JSON.stringify({ id, method, params }));
  });
  await call(1, 'initialize', { clientInfo: { name: 'test', version: '1' }, capabilities: { experimentalApi: true, requestAttestation: false } });
  try { const r = await call(2, 'thread/resume', { threadId, excludeTurns: true }); return [r.sandbox?.type, r.approvalPolicy, r.approvalsReviewer, r.model]; } finally { ws.terminate(); }
}

test('a Codex session is live in a terminal and in Relay, whoever started it', { skip, timeout: 600_000 }, async (t) => {
  mock = await model();
  const p = createServer(); await new Promise<void>((ok) => p.listen(0, '127.0.0.1', ok)); port = (p.address() as AddressInfo).port; p.close();
  for (const d of [data, home]) mkdirSync(d, { mode: 0o700 });
  execFileSync('git', ['init', '-q', work]);
  writeFileSync(join(home, 'config.toml'), `check_for_update_on_startup = false
model = "mock"
model_provider = "mock"
approval_policy = "on-request"
sandbox_mode = "workspace-write"
[features]
daemon_updates = false
[model_providers.mock]
name = "mock"
base_url = "http://127.0.0.1:${(mock.address() as AddressInfo).port}/v1"
wire_api = "responses"
[projects."${work}"]
trust_level = "trusted"
[tui]
screen_reader_detection_done = true
`);
  await relayUp();
  let id = '', sdk = '';

  await t.test('started in a terminal: it shows up by itself, live, with its title and settings', async () => {
    await terminal('one', `${BIN} -s read-only`);
    await type('one', 'hello from the terminal');
    const s = await inChat('hello from the terminal');
    id = s.id; sdk = s.sdk_session_id;
    await until('its answer', () => answers(id, 'hello from the terminal'));
    await live(id);
    const now = await get(id);
    assert.deepEqual([now.bridge.surface, now.model, now.permission_mode, now.cwd, now.resume], ['terminal', 'mock', 'default', work, `cd '${work}'; codex resume ${sdk}`]);
    await until('its title', async () => /hello from the terminal/.test((await get(id)).title));
    assert.equal((await rows()).length, 1, 'one session, not the one that thinks up the title');
  });

  await t.test('sent from the phone: the terminal shows it, and its settings stay', async () => {
    await send(id, 'hello from the phone');
    await until('the terminal shows it', () => /echo: hello from the phone/.test(screen('one')));
    await idle(id);
    assert.deepEqual([await times(id, 'hello from the phone'), await answers(id, 'hello from the phone'), await times(id, 'hello from the terminal')], [1, 1, 1]);
    assert.deepEqual(await thread(sdk), ['readOnly', 'on-request', 'user', 'mock']);
  });

  await t.test('settings follow each other', async () => {
    assert.equal((await api('PATCH', `/sessions/${id}`, { permission_mode: 'acceptEdits' })).status, 200);
    assert.deepEqual((await thread(sdk)).slice(0, 3), ['workspaceWrite', 'on-request', 'user']);
    assert.equal((await get(id)).permission_mode, 'acceptEdits');
    await type('one', '/permissions');
    await until('the menu', () => /Read Only/.test(screen('one')));
    await type('one', '4');
    await until('the phone follows', async () => (await get(id)).permission_mode === 'default');
    await sleep(500);
    if (/enter select|press enter/i.test(screen('one'))) key('one', 'Escape');
    assert.equal((await thread(sdk))[0], 'readOnly');
    await api('PATCH', `/sessions/${id}`, { permission_mode: 'acceptEdits' });
  });

  await t.test('an approval is answered on either side, and clears on the other', async () => {
    await type('one', `ESC touch ${work}/a`);
    const a = await approval(id);
    await until('the terminal asks too', () => /Would you like to run|Yes, proceed/.test(screen('one')));
    assert.equal((await api('POST', `/sessions/${id}/approvals/${a}`, { decision: 'allow' })).status, 200);
    await until('it ran', () => existsSync(join(work, 'a')));
    await idle(id);
    await until('the terminal goes on', () => /echo: ESC touch/.test(screen('one')));

    await send(id, `ESC touch ${work}/b`);
    await approval(id);
    await until('the terminal asks', () => screen('one').split('\n').slice(-14).some((l) => /Yes, proceed/.test(l)));
    key('one', 'y');
    await until('it ran', () => existsSync(join(work, 'b')));
    await until('the card is gone', async () => !(await get(id)).waiting.length);
    await idle(id);
  });

  await t.test('a question is answered on either side, and clears on the other', async () => {
    await api('PATCH', `/sessions/${id}`, { permission_mode: 'plan' }); // Codex asks in plan mode only
    await type('one', 'ASK first');
    const q = await approval(id);
    await until('the terminal asks too', () => /Which first\?/.test(screen('one')));
    assert.equal((await api('POST', `/sessions/${id}/approvals/${q}`, { decision: 'allow', answers: { 'Which first?': 'Blue' } })).status, 200);
    await until('the terminal goes on', () => /echo: ASK first/.test(screen('one')));
    await idle(id);

    await send(id, 'ASK second');
    await approval(id);
    await until('the terminal asks', () => /Which second\?/.test(screen('one')));
    await sleep(500); key('one', 'Enter');
    await until('the card is gone', async () => !(await get(id)).waiting.length);
    await until('it goes on', () => answers(id, 'ASK second'));
    await idle(id);
    await api('PATCH', `/sessions/${id}`, { permission_mode: 'acceptEdits' });
  });

  await t.test('the phone hears of a turn it began and of any approval, not of a turn typed in the terminal', async () => {
    const heard: any[] = [], ws = new WebSocket(`ws://127.0.0.1:${port}/ws/notices`, { headers: { 'tailscale-user-login': OWNER } });
    ws.on('message', (d) => heard.push(JSON.parse(String(d))));
    await new Promise((ok, no) => { ws.once('open', ok); ws.once('error', no); });
    const kinds = () => heard.splice(0).map((n) => n.kind);
    await type('one', 'typed here'); await until('answered', () => answers(id, 'typed here')); await idle(id);
    assert.deepEqual(kinds(), []);
    await send(id, 'sent from the phone'); await until('answered', () => answers(id, 'sent from the phone')); await idle(id);
    assert.deepEqual(kinds(), ['done']);
    await type('one', `ESC touch ${work}/c`); await approval(id);
    assert.deepEqual(kinds(), ['approval']);
    await until('the terminal asks', () => screen('one').split('\n').slice(-14).some((l) => /Yes, proceed/.test(l)));
    key('one', 'y'); await idle(id);
    assert.deepEqual(kinds(), ['approval_done']);
    await type('one', 'SLOW joined'); await until('it runs', async () => (await get(id)).bridge?.running);
    await send(id, 'me too'); await idle(id);
    assert.deepEqual(kinds(), ['done'], 'the phone joined in');
    ws.close();
  });

  await t.test('Stop works from both sides', async () => {
    const stopped = async () => (await events(id)).filter((e) => e.type === 'result' && e.data.subtype === 'error_during_execution').length;
    await type('one', 'SLOW one');
    await until('it runs', async () => (await get(id)).bridge?.running);
    assert.equal((await get(id)).bridge.by, 'computer');
    await api('POST', `/sessions/${id}/interrupt`);
    await until('stopped', async () => (await stopped()) === 1, 5000);
    await until('the terminal says so', () => /interrupted/i.test(screen('one')));

    await send(id, 'SLOW two');
    await until('it runs', async () => (await get(id)).bridge?.running);
    assert.equal((await get(id)).bridge.by, 'phone');
    await until('the terminal shows it', () => /SLOW two/.test(screen('one')));
    await sleep(1000);
    key('one', 'Escape');
    await until('stopped', async () => (await stopped()) === 2, 5000);
    await idle(id);
  });

  await t.test('both sides at once: each message once, on both', async () => {
    tmux('send-keys', '-t', '=one:', '-l', 'both, terminal'); await sleep(500);
    await Promise.all([send(id, 'both, phone'), (async () => key('one', 'Enter'))()]);
    await until('both are in', async () => (await times(id, 'both, terminal')) === 1 && (await times(id, 'both, phone')) === 1);
    await idle(id);
    await until('and in the terminal', () => /both, terminal/.test(screen('one')) && /both, phone/.test(screen('one')));
  });

  await t.test('rewound on the phone while it is open there: it goes on from before that prompt', async () => {
    await send(id, 'a mistake');
    await until('answered', () => answers(id, 'a mistake'));
    await idle(id);
    const at = (await events(id)).find((e) => e.type === 'relay_prompt' && e.data.text === 'a mistake').seq;
    const r = await api('POST', `/sessions/${id}/rewind`, { seq: at });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    await type('one', 'after the rewind');
    await until('the chat has it', () => answers(id, 'after the rewind'));
    assert.equal(await times(id, 'after the rewind'), 1);
    await live(id);
  });

  await t.test('two terminals on one session; closed one by one', async () => {
    await terminal('two', `${BIN} resume ${sdk}`);
    await type('two', 'from the second');
    await until('the chat has it', () => answers(id, 'from the second'));
    await until('the first terminal too', () => /echo: from the second/.test(screen('one')));
    assert.equal(await times(id, 'from the second'), 1);
    close('two');
    await sleep(5000);
    assert.ok((await get(id)).bridge, 'still open in the first');
  });

  let phone = '';
  await t.test('started on the phone, then continued in a terminal', async () => {
    const m = (await api('GET', '/models?agent=codex')).json;
    const made = await api('POST', '/sessions', { agent: 'codex', cwd: work, model: m[0]?.value, prompt: 'begun on the phone' });
    assert.equal(made.status, 200, JSON.stringify(made.json));
    phone = made.json.id;
    await until('answered', () => answers(phone, 'begun on the phone'));
    await sleep(4500);
    assert.equal((await get(phone)).bridge, null, 'open in no terminal');
    assert.ok((await get(id)).bridge, 'the other still is');
    const { resume, model: chosen } = await get(phone);
    await terminal('three', resume.replace(/^cd .*?; codex/, BIN));
    await live(phone);
    await type('three', 'gone on in the terminal');
    await until('the chat has it', () => answers(phone, 'gone on in the terminal'));
    assert.equal(await times(phone, 'gone on in the terminal'), 1);
    assert.equal((await get(phone)).model, chosen);
  });

  await t.test('a terminal closed in the middle of a turn: it goes on, and stops being live', async () => {
    await type('three', 'SLOW closing');
    await until('it runs', async () => (await get(phone)).bridge?.running);
    close('three');
    await live(phone, false);
    await until('it finishes', () => answers(phone, 'SLOW closing'));
    await idle(phone);
    assert.ok((await get(id)).bridge);
  });

  await t.test('Relay killed in the middle of a turn: it goes on, and what was said meanwhile is there afterwards', async () => {
    await type('one', 'SLOW restart');
    await until('it runs', async () => (await get(id)).bridge?.running);
    relay!.kill('SIGKILL');
    await until('the terminal finishes it', () => /echo: SLOW restart/.test(screen('one')));
    await type('one', 'while Relay was off');
    await until('answered', () => /echo: while Relay was off/.test(screen('one')));
    await type('one', 'SLOW still going');
    await sleep(1500);
    await relayUp();
    await until('caught up', () => answers(id, 'SLOW still going'));
    await live(id);
    await idle(id);
    for (const x of ['SLOW restart', 'while Relay was off', 'SLOW still going']) assert.deepEqual([x, await times(id, x), await answers(id, x)], [x, 1, 1]);
    const order = (await prompts(id)).slice(-3);
    assert.deepEqual(order, ['SLOW restart', 'while Relay was off', 'SLOW still going']);
    assert.ok(!(await events(id)).some((e) => e.type === 'relay_error'), 'nothing went wrong');
  });

  await t.test('stopped properly, Relay leaves the shared server and its turn alone', async () => {
    await type('one', 'SLOW term');
    await until('it runs', async () => (await get(id)).bridge?.running);
    const gone = new Promise((ok) => relay!.once('exit', ok));
    relay!.kill('SIGTERM');
    await gone;
    await relayUp();
    await until('it finishes', () => answers(id, 'SLOW term'));
    await idle(id);
    assert.deepEqual([await times(id, 'SLOW term'), await answers(id, 'SLOW term')], [1, 1]);
  });

  await t.test('the shared server restarts in the middle of a turn: both sides are back', async () => {
    await type('one', 'SLOW server');
    await until('it runs', async () => (await get(id)).bridge?.running);
    await promisify(execFile)(BIN, ['app-server', 'daemon', 'restart'], { env }); // waits for the turn; not in the way of the stand-in model, which runs here
    await idle(id);
    assert.equal(await answers(id, 'SLOW server'), 1, 'the turn was let finish');
    await until('live again', async () => (await get(id)).bridge, 30_000);
    await type('one', 'after the restart');
    await until('the chat has it', () => answers(id, 'after the restart'), 40_000);
    await send(id, 'and from the phone');
    await until('the terminal too', () => /echo: and from the phone/.test(screen('one')));
    assert.deepEqual([await times(id, 'SLOW server'), await times(id, 'after the restart'), await times(id, 'and from the phone')], [1, 1, 1]);
  });

  await t.test('the shared server dies in the middle of a turn: the chat says so, and the next message starts it again for both', async () => {
    await type('one', 'SLOW crash');
    await until('it runs', async () => (await get(id)).bridge?.running);
    process.kill(JSON.parse(readFileSync(join(home, 'app-server-daemon', readdirSync(join(home, 'app-server-daemon')).find((f) => /^(daemon|app-server)\.pid$/.test(f))!), 'utf8')).pid, 'SIGKILL');
    await until('the chat says so', async () => (await events(id)).some((e) => e.type === 'relay_error' && /stopped or updated itself/.test(e.data.message)), 30_000);
    await idle(id);
    await send(id, 'back again');
    await until('answered', () => answers(id, 'back again'), 40_000);
    await until('the terminal is back too', () => /echo: back again/.test(screen('one')), 60_000);
    await live(id);
  });

  await t.test('/clear on the phone: the chat goes on in a new thread, the terminal keeps the old one', async () => {
    await terminal('five', BIN);
    await type('five', 'to be forgotten');
    const s = await inChat('to be forgotten'), old = s.sdk_session_id;
    await until('answered', () => answers(s.id, 'to be forgotten')); await idle(s.id);
    await send(s.id, 'SLOW clearing');
    await until('it runs', async () => (await get(s.id)).bridge?.running);
    const no = await api('POST', `/sessions/${s.id}/prompt`, { text: '/clear' });
    assert.deepEqual([no.status, no.json.fix], [409, 'clear'], JSON.stringify(no.json));
    assert.equal((await api('POST', `/sessions/${s.id}/prompt`, { text: '/clear', stop: true })).status, 200);
    await send(s.id, 'a fresh start');
    await until('answered', () => answers(s.id, 'a fresh start')); await idle(s.id);
    const now = await get(s.id);
    assert.ok(now.sdk_session_id && now.sdk_session_id !== old);
    assert.equal(now.bridge, null, 'open in no terminal');
    // The terminal's own goes on as a chat of its own.
    await type('five', 'still in the old one');
    const other = await until('a chat for the terminal', async () => (await rows()).find((x) => x.sdk_session_id === old));
    assert.notEqual(other.id, s.id);
    await until('it has both', async () => await times(other.id, 'to be forgotten') === 1 && await times(other.id, 'still in the old one') === 1);
    assert.equal(await times(s.id, 'still in the old one'), 0);
    close('five');
  });

  await t.test('one that runs its own Codex: open there, and only a copy goes on here', async () => {
    await terminal('apart', `${BIN} --no-daemon`);
    await type('apart', 'on my own');
    await until('answered', () => /echo: on my own/.test(screen('apart')));
    const out = await until('listed', async () => (await api('GET', '/outside-sessions')).json.find((x: any) => /on my own/.test(x.title)));
    assert.match(out.open_in, /^terminal, which runs it apart/);
    const no = await api('POST', `/outside-sessions/${out.id}/resume`, {});
    assert.equal(no.status, 409); assert.match(no.json.error, /still open.*--no-daemon/);
    const copy = await api('POST', `/outside-sessions/${out.id}/resume`, { copy: true });
    assert.equal(copy.status, 200, JSON.stringify(copy.json));
    await send(copy.json.id, 'in the copy');
    await until('answered', () => answers(copy.json.id, 'in the copy'));
    assert.equal((await get(copy.json.id)).bridge, null);
    close('apart');
  });

  await t.test('started in the desktop app, which connects through `codex app-server proxy`: it shows up, live, until that closes', async (t) => {
    const proxy = spawn(BIN, ['app-server', 'proxy'], { env, cwd: root, stdio: ['pipe', 'pipe', 'ignore'] });
    t.after(() => proxy.kill()); // also when this fails: it would keep the test running
    const ws = new WebSocket('ws://localhost/', { createConnection: () => Duplex.from({ readable: proxy.stdout, writable: proxy.stdin }) as any });
    await new Promise((ok, no) => { ws.once('open', ok); ws.once('error', no); });
    let n = 0;
    const call = (method: string, params: object) => new Promise<any>((ok) => {
      const id = ++n;
      ws.on('message', (d) => { const m = JSON.parse(String(d)); if (m.id === id && !m.method) ok(m.result ?? m.error); });
      ws.send(JSON.stringify({ id, method, params }));
    });
    await call('initialize', { clientInfo: { name: 'Codex Desktop', version: '1' }, capabilities: { experimentalApi: true, requestAttestation: false } });
    const before = (await rows()).length;
    const { thread: th } = await call('thread/start', { cwd: work, threadSource: 'user' });
    await call('turn/start', { threadId: th.id, input: [{ type: 'text', text: 'hello from the desktop app', text_elements: [] }] });
    const s = await inChat('hello from the desktop app');
    assert.equal(s.sdk_session_id, th.id);
    await until('its answer', () => answers(s.id, 'hello from the desktop app'));
    await live(s.id);
    assert.equal((await get(s.id)).bridge.surface, 'desktop');
    await send(s.id, 'and from the phone');
    await until('answered', () => answers(s.id, 'and from the phone'));
    await idle(s.id);
    assert.equal((await rows()).length, before + 1, 'nothing else came in');
    ws.terminate(); proxy.kill();
    await live(s.id, false);
    await send(s.id, 'still going');
    await until('answered', () => answers(s.id, 'still going'));
    assert.equal((await get(s.id)).bridge, null);
  });

  await t.test('and so does one started with -c', async () => {
    await terminal('config', `${BIN} -c model_reasoning_effort=low`);
    await type('config', 'with my own settings');
    await until('answered', () => /echo: with my own settings/.test(screen('config')));
    const out = await until('listed', async () => (await api('GET', '/outside-sessions')).json.find((x: any) => /with my own settings/.test(x.title)));
    assert.match(out.open_in, /^terminal, which runs it apart/);
    assert.equal((await api('POST', `/outside-sessions/${out.id}/resume`, {})).status, 409);
    close('config');
  });

  await t.test('archived or deleted while it is open there: it stays so', async () => {
    assert.equal((await api('POST', `/sessions/${phone}/archive`)).status, 200);
    await terminal('four', `${BIN} resume ${(await get(phone)).sdk_session_id}`);
    await type('four', 'archived, still typing');
    await until('answered', () => /echo: archived, still typing/.test(screen('four')));
    await sleep(5000);
    assert.ok(!(await rows()).some((s) => s.id === phone), 'still archived');
    close('four');
    assert.equal((await api('DELETE', `/sessions/${id}`)).status, 200);
    await type('one', 'after the end');
    await until('the terminal says it is gone', () => /not found/.test(screen('one')));
    await sleep(5000);
    assert.ok(!(await rows()).some((s) => s.id === id || s.sdk_session_id === sdk), 'not brought back');
  });
});
