// End to end: a throwaway Relay (own data dir and port) and a real interactive `claude` with the bridge mod loaded
// from this checkout, driven through Relay's HTTP API as the phone would. Costs a few Haiku calls; opt-in:
//   RELAY_E2E=1 npm run test:e2e
// Needs `claude` (logged in) and util-linux `script` for the terminal. ponytail: Linux only (`script` flags differ on macOS).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';

const ON = process.env.RELAY_E2E === '1';
const SERVER = resolve(import.meta.dirname, '..');
const MOD = resolve(SERVER, '..', 'mod', 'relay-bridge');
const OWNER = 'e2e@example.com';
const SDK = randomUUID();
const data = mkdtempSync(join(tmpdir(), 'relay-e2e-data-'));
// Under this checkout, so `claude` finds the folder already trusted (no trust dialog to click through).
const work = mkdtempSync(join(SERVER, '.e2e-'));
const transcriptDir = join(homedir(), '.claude', 'projects', work.replace(/[^a-zA-Z0-9]/g, '-'));
const transcript = join(transcriptDir, `${SDK}.jsonl`);
// The mod installed as a user has it (a --plugin-dir copy reloads by itself when its files change, so it couldn't show
// Relay's reload): this run's own plugins folder, a marketplace offering this checkout's mod from a git repo (one in a
// folder would load in place), installed into the plugins folder's cache and loaded from there.
const mods = mkdtempSync(join(tmpdir(), 'relay-e2e-mod-'));
const plugins = join(mods, 'plugins');

// Nothing of the Relay or Claude Code this may run inside: never the live server's sockets, data or session.
const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
  !/^(RELAY_|CLAUDE|INVOCATION_ID$)/.test(k)));
const freePort = () => new Promise<number>((ok) => { const s = createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as { port: number }).port; s.close(() => ok(p)); }); });

let server: ChildProcess | undefined, term: ChildProcess | undefined, screen = '', log = '', port = 0;
after(() => {
  term?.kill('SIGKILL');
  try { execFileSync('pkill', ['-KILL', '-f', `session-id ${SDK}`]); } catch { /* already gone */ }
  server?.kill('SIGKILL');
  for (const d of [work, data, transcriptDir, mods]) rmSync(d, { recursive: true, force: true });
});

const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(`http://127.0.0.1:${port}${path}`, {
    method, headers: { 'tailscale-user-login': OWNER, ...(body !== undefined && { 'content-type': 'application/json' }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, json: await r.json().catch(() => null) as any };
};
async function until<T>(what: string, f: () => Promise<T | undefined | null | false> | T | undefined | null | false, ms = 90_000): Promise<T> {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 300))) {
    const v = await f();
    if (v) return v;
  }
  throw new Error(`timed out: ${what}\n--- server log (tail)\n${log.slice(-3000)}\n--- screen (tail)\n${screen.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '').slice(-3000)}`);
}
const session = (id: string) => api('GET', `/api/sessions/${id}`).then((r) => r.json);
const idle = (id: string) => until('idle', async () => { const s = await session(id); return s.status === 'idle' && !s.bridge?.running && s; });
const running = (id: string) => until('running', async () => (await session(id)).bridge?.running);
/** The terminal's text, without escapes or spaces (it moves the cursor instead of printing some). */
const plain = (t: string) => t.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '').replace(/\s/g, '');
/** All assistant text in the chat so far. */
const said = async (id: string) => JSON.stringify((await api('GET', `/api/sessions/${id}/events?limit=500`)).json).toLowerCase();
/** Answers the phone's approval card for the next tool call. */
const approve = async (id: string) => {
  const aid: string = await until('approval', async () => (await session(id)).waiting?.[0]);
  assert.equal((await api('POST', `/api/sessions/${id}/approvals/${aid}`, { decision: 'allow' })).status, 200);
};

test('a real terminal session, driven from the phone', { skip: !ON && 'set RELAY_E2E=1 (runs a real claude, costs a few Haiku calls)', timeout: 600_000 }, async () => {
  port = await freePort();
  server = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
    cwd: SERVER, env: { ...env, RELAY_DATA: data, PORT: String(port), RELAY_OWNER: OWNER, RELAY_HOLD_MS: '1000', RELAY_TS_BIN: 'false', CODEX_BIN: 'false', RELAY_MOD_CACHE: join(plugins, 'cache', 'relay', 'relay-bridge') },
  });
  server.stdout!.on('data', (d) => { log += d; });
  server.stderr!.on('data', (d) => { log += d; });
  await until('bridge.json', () => existsSync(join(data, 'bridge.json')), 30_000);

  // Installed from the work folder (a git root for a moment, so `--scope local` writes there and not in this checkout),
  // enabled with --settings (local settings in a folder of its own would ask for trust). No user settings: the user's
  // own install stays off, and the user's hooks and allow rules don't answer the permission prompts the phone should get.
  const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=e2e', '-c', `user.email=${OWNER}`, ...a], { cwd });
  cpSync(MOD, join(mods, 'mod'), { recursive: true });
  for (const a of [['init', '-q'], ['add', '-A'], ['commit', '-qm', 'mod']]) git(join(mods, 'mod'), ...a);
  mkdirSync(join(mods, 'market', '.claude-plugin'), { recursive: true });
  writeFileSync(join(mods, 'market', '.claude-plugin', 'marketplace.json'), JSON.stringify({
    name: 'relay', owner: { name: 'e2e' }, plugins: [{ name: 'relay-bridge', source: { source: 'url', url: `file://${join(mods, 'mod', '.git')}` } }],
  }));
  git(work, 'init', '-q');
  const cc = { ...env, CLAUDE_CODE_PLUGIN_CACHE_DIR: plugins };
  execFileSync('claude', ['plugin', 'marketplace', 'add', join(mods, 'market'), '--scope', 'local'], { cwd: work, env: cc, stdio: 'ignore' });
  execFileSync('claude', ['plugin', 'install', 'relay-bridge@relay', '--scope', 'local'], { cwd: work, env: cc, stdio: 'ignore' });
  rmSync(join(work, '.git'), { recursive: true });
  const installed = JSON.parse(readFileSync(join(plugins, 'installed_plugins.json'), 'utf8')).plugins['relay-bridge@relay'][0].installPath;
  const cmd = ['claude', '--model', 'haiku', '--permission-mode', 'default', '--setting-sources', 'project,local', '--session-id', SDK, '--settings', join(work, '.claude', 'settings.local.json'), '"Reply with only the word: apple"'].join(' ');
  term = spawn('script', ['-q', '-f', '-c', cmd, '/dev/null'], { cwd: work, env: { ...cc, RELAY_DATA: data, COLUMNS: '120', LINES: '40', TERM: 'xterm-256color' }, stdio: ['pipe', 'pipe', 'pipe'] });
  term.stdout!.on('data', (d) => { screen += d; });

  // The mod connects, and Relay brings the session in.
  const s = await until('session in Relay', async () => (await api('GET', '/api/sessions')).json?.find((x: any) => x.sdk_session_id === SDK));
  const id: string = s.id;
  await until('first reply', async () => (await said(id)).includes('apple'));
  await idle(id);

  // A prompt from the phone runs in the terminal session, and the phone hears it's done.
  const notices: any[] = [];
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/notices`, { headers: { 'tailscale-user-login': OWNER } });
  ws.on('message', (m) => notices.push(JSON.parse(String(m))));
  await new Promise((ok) => ws.once('open', ok));
  assert.deepEqual((await api('POST', `/api/sessions/${id}/prompt`, { text: 'Reply with only the word: banana' })).json, { ok: true, bridged: true });
  await until('banana', async () => (await said(id)).includes('banana'));
  await idle(id);
  await until('done on the phone', () => notices.some((n) => n.kind === 'done' && n.sessionId === id));

  // A local release of the mod (scripts/local-release.sh: the installed copy's file replaced, its BUILD higher): Relay
  // has the idle session run /reload-plugins, Claude Code loads the new file, and its polls say the new build. Quietly:
  // no "done" on the phone for it.
  assert.equal((await session(id)).bridge?.oldMod, undefined, 'the installed mod is the one running');
  const heard = notices.length;
  const file = join(installed, 'hooks', 'register.tsx');
  const build = Number(readFileSync(file, 'utf8').match(/^const BUILD = (\d+)/m)![1]);
  writeFileSync(file, readFileSync(file, 'utf8').replace(/^const BUILD = \d+/m, `const BUILD = ${build + 1}`));
  await until('Relay sees the older mod', async () => (await session(id)).bridge?.oldMod, 10_000);
  await until('reloaded to the new build', async () => { const b = (await session(id)).bridge; return b && !b.oldMod && !b.offline; }, 60_000);
  assert.match(plain(screen), /Reloaded:1plugin/, 'by /reload-plugins');
  await idle(id);
  await new Promise((r) => setTimeout(r, 2000)); // a turn's end is told 0.7 s on
  ws.close();
  assert.deepEqual(notices.slice(heard), [], 'nothing on the phone for it');

  // A file attached on the phone: uploaded, named by path in the prompt, and read by Claude there (Read asks: outside
  // the folder, so the phone approves it).
  const up = await fetch(`http://127.0.0.1:${port}/api/uploads?name=note.txt`, { method: 'POST', headers: { 'tailscale-user-login': OWNER, 'content-type': 'application/octet-stream' }, body: 'The secret word is: quokka\n' });
  assert.equal(up.status, 200);
  const { path: notePath } = await up.json() as { path: string };
  assert.equal((await api('POST', `/api/sessions/${id}/prompt`, { text: 'Read the attached file and reply with only its secret word.', files: [notePath] })).json.bridged, true);
  await until('quokka', async () => {
    const s = await session(id);
    if (s.waiting?.[0]) await api('POST', `/api/sessions/${id}/approvals/${s.waiting[0]}`, { decision: 'allow' });
    return (await said(id)).includes('quokka') && s.status === 'idle' && !s.bridge?.running;
  }, 120_000);

  // Approval on the phone, then a prompt sent mid-turn joins it.
  await api('POST', `/api/sessions/${id}/prompt`, { text: 'Use the Bash tool to run exactly `sleep 6 && touch done.txt`, then reply with only the word: cherry' });
  await approve(id);
  await running(id);
  assert.equal((await api('POST', `/api/sessions/${id}/prompt`, { text: 'Also, at the very end, reply with the word: damson' })).json.bridged, true);
  await until('cherry and damson', async () => { const t = await said(id); return t.includes('cherry') && t.includes('damson'); }, 120_000);
  await idle(id);
  assert.ok(existsSync(join(work, 'done.txt')), 'the approved command ran');

  // Stop from the phone ends a long command well before it would finish.
  // Not `sleep 120`: Claude Code sometimes refuses a long bare sleep (`Blocked: sleep 120 followed by ...`).
  await api('POST', `/api/sessions/${id}/prompt`, { text: 'Use the Bash tool to run exactly `node -e "setTimeout(() => {}, 120000)" && touch late.txt`, then reply with only the word: elder' });
  await approve(id);
  await running(id);
  // A long command: the mod beats (every 10 s while a turn runs) beside its poll, and the phone still shows running.
  await until('a beat mid-turn', () => log.includes('/api/bridge/beat'), 25_000);
  assert.equal((await session(id)).bridge?.running, true);
  const stopped = Date.now();
  assert.equal((await api('POST', `/api/sessions/${id}/interrupt`)).status, 200);
  await idle(id);
  assert.ok(Date.now() - stopped < 60_000, 'stopped, not run to the end');
  assert.ok(!existsSync(join(work, 'late.txt')), 'the command after the sleep never ran');

  // Rename on the phone: the terminal session takes the title (its transcript has it).
  assert.equal((await api('PATCH', `/api/sessions/${id}`, { title: 'E2E renamed' })).status, 200);
  await until('title in transcript', () => readFileSync(transcript, 'utf8').includes('E2E renamed'));

  // Rewind to the "banana" prompt: the terminal's conversation goes back to just before it.
  const prompts = (await api('GET', `/api/sessions/${id}/prompts`)).json as { seq: number; text: string }[];
  const banana = prompts.find((p) => p.text.includes('banana'))!;
  const rw = await api('POST', `/api/sessions/${id}/rewind`, { seq: banana.seq });
  assert.equal(rw.status, 200, JSON.stringify(rw.json));
  assert.match(rw.json.text, /banana/);
  await api('POST', `/api/sessions/${id}/prompt`, { text: 'Which fruit words have you said in this conversation? Reply with only those words.' });
  await until('answer after rewind', async () => (await api('GET', `/api/sessions/${id}/prompts`)).json.some((p: any) => p.text.startsWith('Which fruit')));
  await idle(id);
  const left = (await api('GET', `/api/sessions/${id}/prompts`)).json.map((p: any) => p.text).join('\n');
  assert.match(left, /apple/);
  assert.doesNotMatch(left, /banana|cherry|damson|elder/, 'the prompts from banana on are gone');

  // A loop and a scheduled job set up there show on the phone, and its Stop ends each while the session is idle, no turn needed.
  const loops = async () => ((await session(id)).loops as any[]);
  await api('POST', `/api/sessions/${id}/prompt`, { text: "Call CronCreate with cron '*/30 * * * *', recurring true and prompt 'Reply only: TICK'. Then call ScheduleWakeup with delaySeconds 600, noop false, reason 'test' and prompt '/loop Reply only: PEAR'. Then reply with only: ok" });
  await until('both on the phone', async () => {
    const s = await session(id);
    if (s.waiting?.[0]) await api('POST', `/api/sessions/${id}/approvals/${s.waiting[0]}`, { decision: 'allow' });
    return s.loops.length === 2;
  });
  await idle(id);
  const turns = async () => (await api('GET', `/api/sessions/${id}/events?limit=500`)).json.events.filter((e: any) => e.type === 'assistant').length;
  const answers = await turns();
  for (const l of await loops()) {
    assert.equal(l.there, 'theirs');
    assert.equal((await api('POST', `/api/sessions/${id}/loops/${l.id}/stop`, {})).status, 200);
  }
  await until('both ended', async () => !(await loops()).length);
  assert.equal(await turns(), answers);
  assert.doesNotMatch(await said(id), /couldn't stop it/);

  // /clear from the phone mid-turn: asked about first, then the turn stops, Claude Code clears, and the same chat goes on
  // in the conversation that starts there. The old prompts can't be rewound to.
  await api('POST', `/api/sessions/${id}/prompt`, { text: 'Use the Bash tool to run exactly `node -e "setTimeout(() => {}, 120001)"`, then reply with only the word: fig' });
  await approve(id);
  await running(id);
  const asked = await api('POST', `/api/sessions/${id}/prompt`, { text: '/clear' });
  assert.deepEqual([asked.status, asked.json.fix], [409, 'clear'], JSON.stringify(asked.json));
  const clear = await api('POST', `/api/sessions/${id}/prompt`, { text: '/clear', stop: true });
  assert.deepEqual([clear.status, clear.json], [200, { ok: true, bridged: true }]);
  const now = await until('moved on', async () => { const s = await session(id); return s.sdk_session_id !== SDK && s; }, 30_000);
  assert.match(await said(id), /context cleared/);
  await until('live there', async () => { const b = (await session(id)).bridge; return b && !b.offline; }, 30_000);
  assert.equal((await api('POST', `/api/sessions/${id}/prompt`, { text: 'Which fruit words were said before this message? Reply with only those words, or with only NOTHING if there are none.' })).json.bridged, true);
  await until('nothing', async () => (await said(id)).includes('"text":"nothing'));
  await idle(id);
  assert.equal((await session(id)).sdk_session_id, now.sdk_session_id);
  assert.equal((await api('GET', '/api/sessions')).json.length, 1, 'no second chat');
  assert.deepEqual((await api('GET', `/api/sessions/${id}/prompts`)).json.map((p: any) => p.text.slice(0, 11)), ['Which fruit']);

  // Plan mode picked on the phone: the terminal switches (the mod runs /plan), and its report keeps the phone on plan.
  assert.equal((await api('PATCH', `/api/sessions/${id}`, { permission_mode: 'plan' })).status, 200);
  await until('plan mode in the terminal', () => /plan mode on/i.test(screen.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, ' ')), 30_000);
  assert.equal((await session(id)).permission_mode, 'plan');
  assert.doesNotMatch(await said(id), /reload/, 'the reload left nothing in the chat (no refusal)');
});
