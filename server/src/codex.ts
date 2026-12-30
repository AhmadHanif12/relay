// Codex sessions: one `codex app-server` per machine, spoken to over its JSON-RPC WebSocket. That's the shared background
// server Codex's own terminals use (`codex app-server daemon`), so a session is live here and in a terminal, whoever
// started it. Relay never stops that one: it isn't Relay's.
// Codex's thread items are written into the session log in the same shapes Claude Code produces
// (assistant text, tool_use / tool_result, result), so the apps draw both agents with one reducer.
// Where that one can't be used (Windows, an older Codex, switched off), Relay runs a server of its own on SOCKET.
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify, stripVTControlCharacters } from 'node:util';
import WebSocket from 'ws';
import type { Command, Tier } from './commands.js';
import { db, sessions, events, dir as dataDir, uploadPath, IMAGE_TYPES, type Session } from './db.js';
import { insideRoot, mimeOf } from './fsguard.js';
import { entriesOf, tasksOf, type Task } from './tasks.js';
import { git } from './git.js';
import * as loops from './loops.js';
import { emit, partial, setStatus, turnEnded, ask, askInput, cancelAsk, sendPrompt, relayTool, codexTools, saveImages, RELAY_INSTRUCTIONS, RANK, type Image, type Answer } from './runner.js';

const BIN = process.env.CODEX_BIN ?? 'codex';
const UNIX = process.platform !== 'win32';
const CODEX_HOME = process.env.CODEX_HOME || join(homedir(), '.codex');
const SHARED = join(CODEX_HOME, 'app-server-control', 'app-server-control.sock'); // Codex's own
export const SOCKET = join(dataDir, 'codex.sock');                                // Relay's, when that one can't be used
const PORT = Number(process.env.RELAY_CODEX_PORT) || 8790;
const TOKEN_FILE = join(dataDir, 'codex.token');
// ponytail: Windows gets loopback TCP + a token, as Relay itself does there; another local account could squat the port first.
const LISTEN = UNIX ? ['--listen', `unix://${SOCKET}`] : ['--listen', `ws://127.0.0.1:${PORT}`, '--ws-auth', 'capability-token', '--ws-token-file', TOKEN_FILE];

// Relay's permission modes as Codex sandbox + approval policy. Sent with every turn, so a looser mode waits for the next one;
// a stricter one stops the turn that runs (changed).
// approvalsReviewer is always stated: left out, the user's Codex config could let Codex's own reviewer approve without asking the phone.
const WRITE = { type: 'workspaceWrite', writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false };
const POLICY: Record<string, { sandbox: string; sandboxPolicy: object; approvalPolicy: string; approvalsReviewer: string }> = {
  plan: { sandbox: 'read-only', sandboxPolicy: { type: 'readOnly', networkAccess: false }, approvalPolicy: 'on-request', approvalsReviewer: 'user' },
  default: { sandbox: 'workspace-write', sandboxPolicy: WRITE, approvalPolicy: 'untrusted', approvalsReviewer: 'user' },
  acceptEdits: { sandbox: 'workspace-write', sandboxPolicy: WRITE, approvalPolicy: 'on-request', approvalsReviewer: 'user' },
  auto: { sandbox: 'workspace-write', sandboxPolicy: WRITE, approvalPolicy: 'on-request', approvalsReviewer: 'auto_review' },
  bypassPermissions: { sandbox: 'danger-full-access', sandboxPolicy: { type: 'dangerFullAccess' }, approvalPolicy: 'never', approvalsReviewer: 'user' },
};
const policy = (mode: string) => POLICY[mode] ?? POLICY.default;
/** Whether work begun under `from` may do more, or do it with fewer questions, than `to` allows. Each mode is its own
 *  sandbox, approval policy or reviewer in POLICY, so every step down in RANK counts. */
export const stricter = (from: string, to: string) => (RANK[to] ?? 0) < (RANK[from] ?? 9);

// ---------------------------------------------------------------- connection
export type Rpc = { call: (method: string, params?: unknown) => Promise<any>; reply: (id: unknown, result?: unknown, error?: { code: number; message: string }) => void };
let conn: Promise<Rpc> | undefined;
let child: ChildProcess | undefined;
let stderrTail = '', stderrAt = 0;
let closed: Promise<void> = Promise.resolve(), closedAt = 0; // the current connection's end
let quitting = false;

/** What Codex said as it went down: its last stderr line, without its log's (old, coloured and usually unrelated). */
export const lastWords = (tail: string) =>
  stripVTControlCharacters(tail).split('\n').map((l) => l.trim()).filter((l) => l && !/^\d{4}-\d\d-\d\dT\S+\s+(TRACE|DEBUG|INFO|WARN|ERROR)\b/.test(l)).pop() ?? '';

/** Codex got a stop signal: it finishes the turns it runs, refuses anything new, then exits. */
const draining = (e: unknown) => (e as { reason?: string })?.reason === 'serverShuttingDown';
// ponytail: 2 min, then the message fails with a reason; a draining Codex that waits on an approval nobody can see never exits.
const drained = () => Promise.race([closed.then(() => true), sleep(120_000, false, { ref: false })]);

/** Windows only: the token a client needs for the loopback port. Created once, readable only by this user. */
function token(): string {
  if (!existsSync(TOKEN_FILE)) writeFileSync(TOKEN_FILE, randomBytes(24).toString('hex'), { mode: 0o600 });
  return readFileSync(TOKEN_FILE, 'utf8').trim();
}

const dial = (socket = SOCKET) => new Promise<WebSocket | null>((res) => {
  const ws = UNIX ? new WebSocket(`ws+unix://${socket}:/`) : new WebSocket(`ws://127.0.0.1:${PORT}`, { headers: { Authorization: `Bearer ${token()}` } });
  ws.once('open', () => res(ws));
  ws.once('error', () => res(null));
});
const exec = promisify(execFile);
let shared = false; // the connection (or the last one) is to Codex's shared server
/** Codex's shared server has the threads: it, their turns and the terminals on it go on without Relay. */
export const isShared = () => shared;
/** Why Codex's shared server can't be used; null = it can. RELAY_CODEX_SHARED=0 keeps Relay on its own. */
const whyNotShared = () => (Date.now() - askedAt < 30_000 && why ? why : (askedAt = Date.now(), why = askShared()));
let askedAt = 0, why: Promise<'off' | 'old' | null> | undefined;
async function askShared(): Promise<'off' | 'old' | null> {
  if (!UNIX || process.env.RELAY_CODEX_SHARED === '0') return 'off';
  const list = await exec(BIN, ['features', 'list'], { timeout: 10_000 }).then((r) => r.stdout, (e) => (e.code === 'ENOENT' ? null : ''));
  if (list === null) return 'off'; // not installed: open() says so
  // Switched off, a plain `codex` wouldn't join it, so Relay doesn't start one either.
  const on = /^daemon_auto_start\s.*\b(true|false)\s*$/m.exec(list)?.[1];
  return on === 'true' ? null : on ? 'off' : 'old';
}
/** Starts Codex's shared server as a terminal would: every session on it runs with the environment it was started in, so it
 *  gets the user's login shell's and nothing of Relay's. Under systemd it goes in a scope of its own, or it would be
 *  stopped along with Relay; on macOS its own session (Codex's doing) is enough. */
async function startShared() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(RELAY_|CLAUDE|SYSTEMD_|NODE_|XPC_|npm_|(INVOCATION_ID|JOURNAL_STREAM|NOTIFY_SOCKET|MANAGERPID|PORT|CODEX_BIN)$)/.test(k)));
  const cmd = [process.env.SHELL || '/bin/sh', '-lc', `env -u INVOCATION_ID '${BIN.replaceAll("'", `'\\''`)}' app-server daemon start`];
  if (process.env.INVOCATION_ID) cmd.unshift('systemd-run', '--user', '--scope', '--quiet', '--collect', '--');
  await exec(cmd[0], cmd.slice(1), { env, cwd: homedir(), timeout: 60_000 });
}
const connect = () => (conn ??= open().catch((e) => { conn = undefined; throw e; }));

async function open(): Promise<Rpc> {
  // The one that just went away removes its socket file as it exits: not the next one's.
  await sleep(Math.max(0, closedAt + 500 - Date.now()));
  // On a unix socket, a server that answers is this user's own (left by a dev run or a restart): reuse it.
  const why = await whyNotShared();
  let ws: WebSocket | null = null;
  if (!why) {
    ws = await dial(SHARED);
    if (!ws) { await startShared().catch((e) => console.error('codex shared server:', String(e.stderr || e.message).trim().slice(-500))); ws = await dial(SHARED); }
  }
  shared = !!ws;
  const version = why === 'old' && await exec(BIN, ['--version'], { timeout: 10_000 }).then((r) => /\d+\.\d+\.\d+/.exec(r.stdout)?.[0], () => undefined);
  if (version) warn(undefined, `Codex ${version} on this computer is too old to share its sessions with a terminal: each is live either here or there. Update it there (npm install -g @openai/codex) to have them in both`);
  if (!why && !ws) warn(undefined, "Codex's shared server didn't start on this computer, so sessions open in a terminal aren't live here for now");
  if (UNIX) ws ??= await dial();
  if (!ws) {
    if (UNIX) rmSync(SOCKET, { force: true });
    if (!UNIX) token();
    stderrTail = '';
    let missing = false;
    const p = spawn(BIN, ['app-server', ...LISTEN], { stdio: ['ignore', 'ignore', 'pipe'] });
    child = p;
    p.stderr!.on('data', (d) => { stderrTail = (stderrTail + d).slice(-2000); stderrAt = Date.now(); });
    // Not installed / not on PATH: fail now, not after the 15 s start-up wait.
    p.once('error', (e: NodeJS.ErrnoException) => { stderrTail += String(e); if (child === p) child = undefined; if (e.code === 'ENOENT') missing = true; });
    p.once('exit', () => { if (child === p) child = undefined; });
    for (let i = 0; i < 60 && !ws && child === p; i++) { await new Promise((r) => setTimeout(r, 250)); ws = await dial(); }
    if (missing) throw new Error(`Codex isn't installed on this computer (Relay looked for "${BIN}" on its PATH). Install it with npm install -g @openai/codex, run codex login, then try again.`);
    if (!ws) { p.kill(); throw new Error(`Codex didn't start (${BIN} app-server). ${lastWords(stderrTail)}`.trim()); }
  }
  const sock = ws;
  let over!: () => void;
  closed = new Promise((r) => { over = r; });
  let next = 0;
  const waiting = new Map<number, { res: (v: any) => void; rej: (e: Error) => void }>();
  const rpc: Rpc = {
    call: (method, params) => new Promise((res, rej) => {
      if (sock.readyState !== WebSocket.OPEN) return rej(new Error('Codex connection closed'));
      const id = ++next; waiting.set(id, { res, rej }); sock.send(JSON.stringify({ id, method, params }));
    }),
    reply: (id, result, error) => { if (sock.readyState === WebSocket.OPEN) sock.send(JSON.stringify(error ? { id, error } : { id, result })); },
  };
  sock.on('message', (data) => {
    let m: any;
    try { m = JSON.parse(String(data)); } catch { return; }
    if (m.id !== undefined && !m.method) {
      const w = waiting.get(m.id); waiting.delete(m.id);
      return m.error ? w?.rej(Object.assign(new Error(m.error.message ?? 'Codex error'), { reason: m.error.data?.reason })) : w?.res(m.result);
    }
    if (m.id !== undefined) return onRequest(rpc, m.id, m.method, m.params ?? {});
    onNotify(m.method, m.params ?? {});
  });
  sock.on('close', () => {
    conn = undefined; closedAt = Date.now();
    for (const w of waiting.values()) w.rej(new Error('Codex connection closed'));
    waiting.clear();
    lost();
    over();
  });
  await rpc.call('initialize', { clientInfo: { name: 'relay', title: 'Relay', version: '1' }, capabilities: { experimentalApi: true, requestAttestation: false } });
  sock.send(JSON.stringify({ method: 'initialized' }));
  return rpc;
}

// ---------------------------------------------------------------- threads
type Thread = { sessionId: string; threadId: string; agent?: string; turnId?: string; lastText?: string; usage?: any; usageAtStart?: any; mine: Set<string>; items: Map<string, any>; used: Set<string>;
  mode?: string;                              // the mode the running (or last) turn began with; unknown for one begun elsewhere
  next?: { mode?: string; stops: number };    // a turn asked for that Codex hasn't begun
  began?: () => void; done?: string; later?: string[]; goOn?: boolean; retrying?: boolean; // done: the last turn that ended; later: a /compact or /review waiting for this one to end; goOn: its goal, paused for those, goes on after them
  root?: string; reviewing?: boolean;         // a review's items and end name the turn it was asked for as, not the one it runs as
  effort?: string | null; plan?: string; noReviewer?: boolean; toldNoNetwork?: boolean;
  own?: Own; foreign?: boolean;               // own: its settings, as Codex says they are; foreign: someone else began the running turn (a terminal)
  output?: Map<string, { raw: string; timer?: NodeJS.Timeout }> }; // what commands still running have printed (the end of it)
const threads = new Map<string, Thread>();          // threadId -> loaded thread
const kids = new Map<string, Thread>();             // threadId -> a sub-agent's thread; its `agent` is the tool_use that started it
const loading = new Map<string, Promise<Thread>>();  // sessionId -> thread being started/resumed
const asks = new Map<unknown, string>();             // JSON-RPC request id -> Relay approval id
const cards = new Map<string, string>();             // Relay approval id -> sessionId: cards answered with a message (a plan, an async question)

const threadOf = (sessionId: string) => { const t = sessions.get(sessionId)?.sdk_session_id; return t ? threads.get(t) : undefined; };
export const isLive = (sessionId: string) => !!threadOf(sessionId);
/** A thread's settings as Codex names them (thread/settings/updated; a resume's answer has two of them by other names). */
type Own = { model?: string; modelProvider?: string; effort?: string | null; serviceTier?: string | null; approvalPolicy: unknown; approvalsReviewer?: string; sandboxPolicy: { type: string }; collaborationMode?: { mode: string; settings?: { developer_instructions?: string | null } } };
const ownOf = (r: any): Own | undefined => (r.approvalPolicy && r.sandbox && r.collaborationMode ? { ...r, sandboxPolicy: r.sandbox, effort: r.reasoningEffort } : undefined);
type View = Pick<Session, 'model' | 'permission_mode' | 'effort' | 'speed'>;
/** Codex no longer has that model: a session on it goes on with the default one. */
const retired = (o: Own, list: CodexModel[]) => o.modelProvider === 'openai' && list.length > 0 && !list.some((x) => x.value === o.model);
/** Those as Relay's settings. A terminal can have a mix no mode stands for: it shows as the nearest one that doesn't promise
 *  more safety than there is, and stays as it is until the user picks another (changes). */
export function viewOf(o: Own, list: CodexModel[]): View {
  const m = list.find((x) => x.value === o.model), box = o.sandboxPolicy.type;
  const mode = box !== 'readOnly' && box !== 'workspaceWrite' ? 'bypassPermissions' : o.collaborationMode?.mode === 'plan' ? 'plan'
    : box === 'readOnly' || o.approvalPolicy === 'untrusted' ? 'default' : (o.approvalsReviewer ?? 'user') !== 'user' ? 'auto' : 'acceptEdits';
  return { model: o.model ?? '', permission_mode: mode, effort: o.effort && o.effort !== m?.defaultEffort ? o.effort : null, speed: m?.tiers.some((x) => x.id === o.serviceTier) ? o.serviceTier! : null };
}
const settling = new Map<string, number>(); // sessions whose settings are on their way to Codex: what it says of them meanwhile is older
/** Shows a session with the settings its thread has. quiet: it was only just made. */
async function showOwn(t: Thread, quiet = false, stricterOnly = false) {
  const list = await modelList().catch(() => []), s = sessions.get(t.sessionId);
  if (!t.own || !s || settling.has(s.id)) return;
  const v = viewOf(t.own, list);
  if ((t.noReviewer && v.permission_mode === 'acceptEdits' && s.permission_mode === 'auto') || (stricterOnly && stricter(v.permission_mode, s.permission_mode))) v.permission_mode = s.permission_mode;
  if (retired(t.own, list) && list.some((x) => x.value === s.model)) { v.model = s.model; v.effort = s.effort; }
  const diff = Object.fromEntries(Object.entries(v).filter(([k, x]) => x !== s[k as keyof View] && !(k === 'model' && !x))) as Partial<View>;
  if (!Object.keys(diff).length) return;
  sessions.update(s.id, diff);
  // Loosened there: that's the user's word for the running turn too, as in the terminal.
  if (t.turnId && t.mode && diff.permission_mode && !stricter(t.mode, diff.permission_mode)) t.mode = diff.permission_mode;
  if (!quiet) emit(s.id, 'relay_settings', diff.speed !== undefined ? { model: v.model, ...diff } : diff);
}
/** Only what the user changed in Relay goes to a thread whose settings are known: the rest may have been set in a terminal,
 *  in ways Relay has no mode for. */
function changes(t: Thread, now: Session, list: CodexModel[]): Record<string, unknown> {
  const all = settingsOf(t, now, list), o = t.own;
  if (!o) return all;
  const v = viewOf(o, list), mode = now.permission_mode !== v.permission_mode, model = now.model !== v.model, effort = model || now.effort !== v.effort;
  return { threadId: t.threadId,
    ...(mode && { approvalPolicy: all.approvalPolicy, sandboxPolicy: all.sandboxPolicy, approvalsReviewer: all.approvalsReviewer }),
    ...(model && { model: all.model }), ...(effort && all.effort && { effort: all.effort }), ...((model || now.speed !== v.speed) && { serviceTier: all.serviceTier }),
    // Its settings win over model and effort, so they go along with either.
    ...((mode || effort) && { collaborationMode: { mode: mode ? all.collaborationMode.mode : o.collaborationMode?.mode, settings: { ...all.collaborationMode.settings,
      ...(!effort && { model: o.model, reasoning_effort: o.effort ?? null }), developer_instructions: mode ? null : o.collaborationMode?.settings?.developer_instructions ?? null } } }) };
}
/** Sends settings along with `call`, and takes them for the thread's from then on. */
async function withSettings<T>(t: Thread, sent: Record<string, unknown>, call: () => Promise<T>): Promise<T> {
  const id = t.sessionId;
  settling.set(id, (settling.get(id) ?? 0) + 1);
  try {
    const r = await call();
    if (t.own) t.own = { ...t.own, ...sent };
    return r;
  } finally { const n = settling.get(id)! - 1; if (n) settling.set(id, n); else settling.delete(id); }
}
export const isWorking = (sessionId: string) => !!threadOf(sessionId)?.turnId;

/** What a new thread starts with. The user reviews until a turn says otherwise (send): it states the mode's reviewer, and can
 *  fall back if that's refused. */
const baseOf = (s: Pick<Session, 'cwd' | 'model' | 'permission_mode'>) => {
  const { sandbox, approvalPolicy } = policy(s.permission_mode);
  return { cwd: s.cwd, runtimeWorkspaceRoots: [s.cwd], model: s.model, sandbox, approvalPolicy, approvalsReviewer: 'user', config: TODO };
};
// update_plan: Codex's to-do list, off by default for some models; the apps pin it (turn/plan/updated).
const TODO = { 'tools.update_plan.enabled': true };
/** Loads a thread with the settings it has. Codex lets one process at a time have it open: its refusal, in words that say what
 *  to do. loaded: this server had it already. */
const resume = async (rpc: Rpc, threadId: string, again = shared): Promise<any> => {
  const loaded = (await loadedIds(rpc)).includes(threadId);
  // Given a config, Codex loads a thread it already has afresh, which ends the commands left running in it.
  const r = await rpc.call('thread/resume', { threadId, excludeTurns: true, ...(!loaded && { config: TODO }) }).catch(async (e: Error) => {
    // A terminal loading it on the same server at the same moment (both are back after it restarted).
    if (again && !loaded && /active writer/i.test(e.message)) { await sleep(1000); return resume(rpc, threadId, false); }
    if (/no rollout found|thread not found/i.test(e.message)) throw new Error('Codex no longer has this conversation: it was deleted on the computer.');
    if (!/active writer/i.test(e.message)) throw e;
    throw Object.assign(new Error(`This conversation is still open in Codex somewhere else on this computer${shared ? ', which runs it apart from the others (started with -c or --no-daemon, or by another app)' : ''}. Close it there, wait about two minutes (Codex keeps it a little longer), then try again.`), { statusCode: 409 });
  });
  return { loaded, ...r };
};
const fresh = new Set<string>(); // sessions just made from a thread: its settings are theirs

function load(rpc: Rpc, s: Session): Promise<Thread> {
  let p = loading.get(s.id);
  const have = threadOf(s.id);
  if (have && !p) return Promise.resolve(have);
  if (!p) {
    // Followed before it's resumed: one with a turn still running sends that turn's items and waiting approvals along.
    const old = s.sdk_session_id ? track(s.id, s.sdk_session_id) : undefined;
    if (old) for (const b of blocksIn(events.after(s.id, 0))) if (b.type === 'tool_use') old.used.add(itemOf(b.id));
    p = (s.sdk_session_id
      ? resume(rpc, s.sdk_session_id)
      // ponytail: dynamic tools are set at thread/start only (resume has no field for them); threads made before this keep none.
      : rpc.call('thread/start', { ...baseOf(s), serviceName: 'relay', threadSource: 'relay', dynamicTools: codexTools(), developerInstructions: RELAY_INSTRUCTIONS })
    ).then(async (r) => {
      if (unnamed.delete(s.id)) void rename(s.id, sessions.get(s.id)?.title ?? s.title, r.thread.id);
      if (old) old.effort = r.reasoningEffort;
      if (!old) { sessions.update(s.id, { sdk_session_id: r.thread.id }); return Object.assign(track(s.id, r.thread.id), { effort: r.reasoningEffort }); }
      old.own = ownOf(r);
      // Loaded in the shared server, a terminal may have changed them since. Else the stricter of both: neither side gets more than it chose.
      await showOwn(old, fresh.has(s.id), !(fresh.has(s.id) || (shared && r.loaded)));
      await catchUp(rpc, old);
      if (r.thread?.status?.type !== 'active') return old;
      // Still running (only Relay went away, or a laptop started it), under the settings it began with.
      const turn = await lastTurn(rpc, old.threadId);
      if (turn?.status !== 'inProgress' || old.done === turn.id) return old;
      old.turnId ??= turn.id; old.root ??= turn.rootTurnId;
      old.mode ??= old.own ? viewOf(old.own, []).permission_mode : Object.keys(POLICY).find((m) => (POLICY[m].sandboxPolicy as { type: string }).type === r.sandbox?.type && POLICY[m].approvalPolicy === r.approvalPolicy && POLICY[m].approvalsReviewer === r.approvalsReviewer);
      const now = sessions.get(s.id)?.permission_mode;
      if (old.mode && now && stricter(old.mode, now)) await tighten(old);
      return old;
    }).catch((e) => { if (old && threads.get(old.threadId) === old) threads.delete(old.threadId); throw e; })
      .finally(() => loading.delete(s.id));
    loading.set(s.id, p);
  }
  return p;
}

/** Starts following a loaded Codex thread for a session. */
export function track(sessionId: string, threadId: string): Thread {
  const t: Thread = { sessionId, threadId, mine: new Set(), items: new Map(), used: new Set() };
  threads.set(threadId, t);
  return t;
}

const lastSeen = new Map<string, string>(); // sessionId -> the turn Relay last heard begin or end
/** Writes down the turns that ran while Relay wasn't following the thread (it was off, and a terminal went on). One that still
 *  runs: only its prompts, the rest is follow's. */
async function catchUp(rpc: Rpc, t: Thread) {
  if (!shared || fresh.has(t.sessionId) || loops.goalOn(t.sessionId)) return; // ponytail: a goal's turns name no message, so one Relay saw half of can't be told from a missed one
  const log = events.after(t.sessionId, 0) as { data: any }[];
  const known = new Set<unknown>([lastSeen.get(t.sessionId), ...log.flatMap(({ data: d }) => [d?.turn_id, d?.cid])].filter(Boolean));
  const turns = await lastTurns(rpc, t.threadId, 100);
  const n = turns.findIndex((x) => known.has(x.id) || x.items?.some((i: any) => i.type === 'userMessage' && known.has(i.clientId ?? i.id)));
  if (n < 1) return; // nothing new, or a chat from before Relay kept those ids
  if (!log.some(({ data: d }) => d?.turn_id === turns[n].id)) { missed(t, turns[n], false); finish(t, turns[n]); } // the one Relay saw begin
  writeHistory(t.sessionId, t.threadId, turns.slice(0, n).reverse());
  if (turns[0].status !== 'inProgress') t.done = turns[0].id;
}

/** Loads a session's thread, so what a terminal joined to this server says in it reaches the chat too. */
export const loadThread = async (s: Session) => { await load(await connect(), s); };

/** One thing at a time per session: messages reach Codex in the order they were sent, each once the turn before it is known. */
const lines = new Map<string, Promise<unknown>>();
function inLine<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
  const p = (lines.get(sessionId) ?? Promise.resolve()).then(fn);
  const end: Promise<unknown> = p.catch(() => {}).then(() => { if (lines.get(sessionId) === end) lines.delete(sessionId); });
  lines.set(sessionId, end);
  return p;
}
// Stops pressed per session: one pressed after a message was sent is for that message too, even before its turn exists.
const stops = new Map<string, number>();
const stopsOf = (sessionId: string) => stops.get(sessionId) ?? 0;

const setRunning = (sessionId: string) => { if (sessions.get(sessionId)?.status !== 'running') setStatus(sessionId, 'running'); };
const blocksIn = (list: { data: unknown }[]): any[] => list.flatMap((e) => { const c = (e.data as any)?.message?.content; return Array.isArray(c) ? c : []; });
const itemOf = (id: unknown) => String(id).replace(/:\d+$/, ''); // a file change has a row per file: <item>:<n>
const lastTurns = async (rpc: Rpc, threadId: string, limit: number): Promise<any[]> =>
  (await rpc.call('thread/turns/list', { threadId, limit, sortDirection: 'desc', itemsView: 'full' })).data ?? [];
const lastTurn = async (rpc: Rpc, threadId: string) => (await lastTurns(rpc, threadId, 1))[0];

/**
 * Runs a prompt: a new turn, or steered into the running one. Failures land in the chat, never thrown.
 * cid: the message's id in Codex's history, the same however often it takes (rewindTo).
 * typed: the user's own message, which takes a looser mode picked meanwhile into effect at once (a new turn).
 */
export async function send(sessionId: string, text: string, images: Image[], cid: string = randomUUID(), typed = true) {
  const asOf = stopsOf(sessionId);
  await inLine(sessionId, () => attempt(sessionId, { text, images, cid, typed }, asOf));
}
export type Message = { text: string; images: Image[]; cid: string; typed: boolean };
/** Codex has calls of its own for these, between turns only: a review asked for during a turn would cut it off. */
const GOAL = /^\s*\/goal(?:\s+([^]*))?$/;
const COMPACT = /^\s*\/compact\s*$/, REVIEW = /^\s*\/review(?:\s+([^]*))?$/;
/** What /review looks at: by itself, what isn't committed; a branch git knows, the changes against it; a commit, that one;
 *  anything else is what to look for, in the user's words. */
async function reviewTarget(cwd: string, arg: string) {
  if (!arg) return { type: 'uncommittedChanges' };
  const find = (ref: string) => git(cwd, ['rev-parse', '-q', '--verify', ref]).then((s) => s.trim(), () => '');
  if (/^[^\s-]\S*$/.test(arg)) {
    if (await find(`refs/heads/${arg}`) || await find(`refs/remotes/${arg}`)) return { type: 'baseBranch', branch: arg };
    const sha = await find(`${arg}^{commit}`);
    if (sha) return { type: 'commit', sha, title: null };
  }
  return { type: 'custom', instructions: arg };
}
async function attempt(sessionId: string, { text, images, cid, typed }: Message, asOf: number) {
  for (;;) try { return await deliver(sessionId, text, images, cid, typed, asOf); }
  catch (e) {
    if (quitting) return; // still marked running: the next Relay says what became of it, and sends what didn't get through
    const down = draining(e);
    if (down && await drained()) { setRunning(sessionId); continue; }
    emit(sessionId, 'relay_error', { cid, message: down ? "Codex is shutting down and hasn't finished yet, so your message didn't go through. Send it again in a moment." : (e as Error).message });
    if (!threadOf(sessionId)?.turnId) setStatus(sessionId, 'idle');
    goesOn(threadOf(sessionId));
    return;
  }
}

async function deliver(sessionId: string, text: string, images: Image[], clientUserMessageId: string, typed: boolean, asOf: number) {
  const s = sessions.get(sessionId);
  if (!s || quitting) return;
  const rpc = await connect();
  const t = await load(rpc, s);
  for (const w of general) { general.delete(w); note(sessionId, w); }
  const stopped = () => stopsOf(sessionId) !== asOf;
  const wait = (what: string) => {
    if (stopped()) return;
    if (!t.later?.includes(text)) (t.later ??= []).push(text);
    note(sessionId, `Codex is working: it ${what} when this turn ends`);
  };
  // The apps' "Compact conversation" sends /compact, a Claude Code command.
  const goal = images.length ? null : GOAL.exec(text);
  if (goal) return stopped() ? (t.turnId ? undefined : finish(t, { status: 'interrupted' })) : goalCommand(rpc, t, goal[1]?.trim() ?? '', asOf);
  // Codex starts a goal's next turn as soon as one ends, so nothing would ever get in between: the goal waits for these.
  const goalWaits = async () => { if (loops.goalOn(sessionId)) { t.goOn = true; await loops.holdGoal(sessionId); } };
  if (COMPACT.test(text) && !images.length) {
    if (!stopped()) await goalWaits();
    if (t.turnId) return wait('compacts the conversation');
    if (stopped()) return finish(t, { status: 'interrupted' });
    return begin(t, { stops: asOf }, () => rpc.call('thread/compact/start', { threadId: t.threadId }));
  }
  // A /skill named anywhere in the message goes along as a skill input, as Codex's own $skill does.
  const named = new Set([...text.matchAll(/(?:^|\s)\/([\w.:-]+)(?=\s|$)/g)].map((m) => m[1]));
  const picked = named.size ? (await skillsIn(rpc, s.cwd).catch(() => [])).filter((k) => named.has(k.name)) : [];
  const input = [
    ...images.map((i) => ({ type: 'localImage', path: uploadPath(i) })),
    ...(text ? [{ type: 'text', text, text_elements: [] }] : []),
    ...picked.map((k) => ({ type: 'skill', name: k.name, path: k.path })),
  ];
  // Codex keeps a thread's last effort when none is sent: "Model default" has to name it.
  const list = await modelList().catch(() => []);
  const review = images.length ? null : REVIEW.exec(text);
  const target = review && await reviewTarget(s.cwd, review[1]?.trim() ?? '');
  if (review && !stopped()) await goalWaits();
  if (review && t.turnId) return wait('starts the review');
  if (!review) t.mine.add(clientUserMessageId);
  const mode = sessions.get(sessionId)?.permission_mode;
  const turn = t.turnId;
  if (turn && stopped()) return; // it was for the turn being stopped
  if (turn && t.mode && mode && t.mode !== mode && (typed || stricter(t.mode, mode))) {
    // A running turn keeps the mode it began with, and a steered message would run under that one.
    if (await halt(t, true) === 'failed') throw new Error(`${STUCK} Your message wasn't sent.`);
    if (!stricter(t.mode, mode)) note(sessionId, 'Stopped the running turn: your message starts a new one in the mode you picked');
  } else if (turn) {
    try { await rpc.call('turn/steer', { threadId: t.threadId, input, expectedTurnId: turn, clientUserMessageId }); t.foreign = false; emit(sessionId, 'relay_steered', { cid: clientUserMessageId }); return; }
    catch (e) {
      if (draining(e)) throw e;
      // It just ended, or takes no messages (compacting): a new turn, once this one is over.
      while (t.turnId === turn && threads.get(t.threadId) === t) await sleep(100);
    }
  }
  if (stopped()) return finish(t, { status: 'interrupted' });
  // Settings as they are now, not as they were before all the waiting above.
  const now = sessions.get(sessionId);
  if (!now) return;
  const { approvalsReviewer } = policy(now.permission_mode);
  const start = async () => {
    const settings = changes(t, now, list);
    if (!target) return withSettings(t, settings, () => rpc.call('turn/start', { ...settings, input, clientUserMessageId }));
    await withSettings(t, settings, () => rpc.call('thread/settings/update', settings)); // a review takes the thread's
    return rpc.call('review/start', { threadId: t.threadId, target });
  };
  await begin(t, { mode: now.permission_mode, stops: asOf }, () => start().catch((e: Error) => {
    if (approvalsReviewer === 'user' || t.noReviewer || !/review/i.test(e.message)) throw e;
    noReviewer(t, e.message); // not allowed for this account, or a Codex without it
    return start();
  }));
}

/** /goal, as in Codex's own terminal: words set one, and it works on that turn after turn until it's reached. */
async function goalCommand(rpc: Rpc, t: Thread, arg: string, asOf: number) {
  const id = t.sessionId, now = loops.listOf(id).find((l) => l.kind === 'goal');
  const what = /^(pause|resume|clear)$/i.exec(arg)?.[0].toLowerCase() as 'pause' | 'resume' | 'clear' | undefined;
  t.goOn = false;
  if (!arg) note(id, now ? `Goal (${now.state}): ${now.text}` : 'No goal set. /goal and what to reach sets one; /goal pause, resume or clear changes it');
  else if (what && !now) note(id, `There is no goal to ${what}`);
  else if (what === 'pause' || what === 'clear') await setGoal(rpc, t, what);
  else {
    const go = () => setGoal(rpc, t, what ?? { objective: arg });
    if (t.turnId) await go(); else await begin(t, { mode: sessions.get(id)?.permission_mode, stops: asOf }, go);
    if (!t.turnId) t.next = undefined;
  }
  if (!t.turnId && sessions.get(id)?.status === 'running') setStatus(id, 'idle'); // no turn came of it
}
async function setGoal(rpc: Rpc, t: Thread, to: 'pause' | 'resume' | 'clear' | { objective: string }) {
  if (to === 'clear') { await rpc.call('thread/goal/clear', { threadId: t.threadId, origin: 'user' }); return loops.goal(t.sessionId, null); }
  if (to !== 'pause') await settle(rpc, t).catch(() => {});
  const r = await rpc.call('thread/goal/set', { threadId: t.threadId, origin: 'user', status: to === 'pause' ? 'paused' : 'active', ...(typeof to === 'object' && to) });
  if (r?.goal) loops.goal(t.sessionId, r.goal);
}
/** ours: Relay pauses it for a while, not the user. */
export async function goal(sessionId: string, what: 'pause' | 'resume' | 'clear', ours = false) {
  const s = sessions.get(sessionId);
  if (!s) return;
  if (!ours) { loops.letGo(sessionId); const t = threadOf(sessionId); if (t) t.goOn = false; }
  const rpc = await connect();
  await setGoal(rpc, await load(rpc, s), what);
}
/** After the /compact or /review the goal waited for. */
function goesOn(t?: Thread) {
  if (!t?.goOn || t.turnId || t.later?.length) return;
  goal(t.sessionId, 'resume').catch((e: Error) => emit(t.sessionId, 'relay_error', { message: `The goal is still paused: ${e.message}` }));
}

/** What a turn runs with, as the session is set now. */
function settingsOf(t: Thread, now: Session, list: CodexModel[]) {
  const { sandboxPolicy, approvalPolicy, approvalsReviewer } = policy(now.permission_mode);
  const effort = now.effort ?? list.find((m) => m.value === now.model)?.defaultEffort ?? t.effort ?? null;
  // Codex keeps a thread's last speed too, even on a model without it: null puts it back to standard, whatever its config says.
  const serviceTier = list.find((m) => m.value === now.model)?.tiers.some((x) => x.id === now.speed) ? now.speed : null;
  // Codex's own plan mode gives a real plan item and blocking questions. It sticks to the thread, so every turn says which
  // mode it is; its settings win over model and effort.
  const collaborationMode = { mode: now.permission_mode === 'plan' ? 'plan' : 'default', settings: { model: now.model, reasoning_effort: effort, developer_instructions: null } };
  // summary: what it was thinking, in short. Models that have none leave it out.
  return { threadId: t.threadId, model: now.model, approvalPolicy, sandboxPolicy, collaborationMode, approvalsReviewer: t.noReviewer ? 'user' : approvalsReviewer, summary: 'auto', serviceTier, ...(effort ? { effort } : {}) };
}

/** Starts a turn and waits until it runs: before that Codex can neither steer nor stop it. */
async function begin(t: Thread, next: NonNullable<Thread['next']>, start: () => Promise<unknown>) {
  t.next = next;
  const began = new Promise<void>((r) => { t.began = r; });
  try { await start(); } catch (e) { t.next = undefined; throw e; }
  await Promise.race([began, sleep(10_000, undefined, { ref: false })]);
}

const STUCK = "Codex didn't stop: what it was doing may still be running, with the permissions it started with.";

/**
 * Stops what the session's Codex is doing. turn/interrupt alone leaves two things running: the turn's command and the
 * turns of its sub-agents (threads of their own). all: also commands still running from earlier turns; otherwise
 * those stay (a dev server the user had it start). failed = something may still run.
 */
const halt = (t: Thread, all: boolean) => quietly(t.sessionId, () => haltNow(t, all));
async function haltNow(t: Thread, all: boolean): Promise<'idle' | 'stopped' | 'failed'> {
  const turn = t.turnId, end = Date.now() + 8000;
  const work = async () => {
    const rpc = await connect();
    const stop = (threadId: string, turnId: string) => rpc.call('turn/interrupt', { threadId, turnId }).catch(() => {});
    let did = false, family: any[];
    for (;; await sleep(100)) {
      const mine = !!turn && t.turnId === turn; // not a turn begun since, by the next message
      if (mine) { did = true; await stop(t.threadId, turn); }
      family = await familyOf(rpc, t.threadId);
      const busy = family.filter((x) => x.id !== t.threadId && x.status?.type === 'active');
      if (!busy.length && !(turn && t.turnId === turn)) break;
      did = true;
      if (Date.now() > end) return 'failed';
      await Promise.all(busy.map((x) => stop(x.id, ''))); // '' = whichever turn it runs
    }
    if (!did) return 'idle';
    return await terminate(rpc, family.map((x) => x.id), (c, id) => all || id !== t.threadId || t.items.get(c.itemId)?.turnId === turn, end) ? 'stopped' : 'failed';
  };
  return Promise.race([work(), sleep(10_000, 'failed' as const, { ref: false })]).catch(() => 'failed' as const);
}

const terminalsOf = async (rpc: Rpc, threadId: string): Promise<{ itemId: string; processId: string; command: string }[]> =>
  (await rpc.call('thread/backgroundTerminals/list', { threadId })).data ?? [];
/** Ends the running commands of these threads that `which` picks. false = some were still there at `end`. */
async function terminate(rpc: Rpc, threadIds: string[], which: (c: { itemId: string }, threadId: string) => boolean, end: number): Promise<boolean> {
  for (;; await sleep(100)) {
    const left = (await Promise.all(threadIds.map(async (threadId) =>
      (await terminalsOf(rpc, threadId)).filter((c) => which(c, threadId)).map(({ processId }) => ({ threadId, processId }))))).flat();
    if (!left.length) return true;
    if (Date.now() > end) return false;
    await Promise.all(left.map((c) => rpc.call('thread/backgroundTerminals/terminate', c).catch(() => {})));
  }
}

/** The thread and its sub-agents', as far as Codex has them loaded (only those can be running). */
async function familyOf(rpc: Rpc, root: string): Promise<any[]> {
  const all = (await Promise.all((await loadedIds(rpc)).map((threadId) => rpc.call('thread/read', { threadId }).then((r) => r.thread, () => null)))).filter(Boolean);
  const tree = all.find((x) => x.id === root)?.sessionId ?? root; // shared by a thread and its sub-agents
  return all.filter((x) => x.id === root || (x.parentThreadId && x.sessionId === tree));
}
async function loadedIds(rpc: Rpc): Promise<string[]> {
  const ids: string[] = [];
  let cursor: string | null = null;
  do {
    const page: any = await rpc.call('thread/loaded/list', { cursor });
    ids.push(...(page.data ?? []));
    cursor = page.nextCursor ?? null;
  } while (cursor);
  return ids;
}

export async function interrupt(sessionId: string) {
  stops.set(sessionId, stopsOf(sessionId) + 1);
  if (sessions.get(sessionId)?.status === 'running') emit(sessionId, 'relay_stop', {}); // a restart before it took effect must not carry on (leftOver)
  const t = threadOf(sessionId);
  if (loops.listOf(sessionId).some((l) => l.kind === 'goal' && (l.state === 'working' || l.held))) {
    // Before the turn ends: Codex would start the goal's next one right after.
    note(sessionId, 'Stopped, and the goal is paused. /goal resume goes on with it');
    await Promise.race([goal(sessionId, 'pause'), sleep(3000, undefined, { ref: false })])
      .catch((e: Error) => emit(sessionId, 'relay_error', { message: `The goal couldn't be paused: ${e.message}` }));
  }
  if (t) await stopTurn(t);
  // Archived: nobody sees what it left running anymore.
  if (sessions.get(sessionId)?.archived) await Promise.all(tasksOf(sessionId).filter(runs).map((x) => stopTask(sessionId, x.id).catch(() => {})));
}
async function stopTurn(t: Thread) {
  t.later = undefined; t.goOn = false;
  if (await halt(t, false) === 'failed') emit(t.sessionId, 'relay_error', { message: STUCK });
}

/** /clear: the session lets go of its thread, what still runs in it stopped. Its next message starts a new one. A terminal on
 *  the old thread goes on in it. */
export async function forget(sessionId: string) {
  stops.set(sessionId, stopsOf(sessionId) + 1);
  await inLine(sessionId, async () => {
    const s = sessions.get(sessionId), threadId = s?.sdk_session_id;
    if (!s || !threadId) return;
    const t = threadOf(sessionId) ?? (tasksOf(sessionId).some(runs) ? await load(await connect(), s) : undefined);
    if (t && await halt(t, true) === 'failed') throw Object.assign(new Error(`${STUCK} Nothing was cleared.`), { statusCode: 409 });
    if (t) { t.later = undefined; t.goOn = false; }
    // Their ends are told just after: once the thread is let go of, nobody would hear them.
    for (let i = 0; t && i < 40 && tasksOf(sessionId).some(runs); i++) await sleep(50);
    for (const x of tasksOf(sessionId).filter(runs)) { working.add(x.id); ended(sessionId, x.id, 'stopped'); }
    const gone = [threadId, ...[...kids.values()].filter((k) => k.sessionId === sessionId).map((k) => k.threadId)];
    for (const id of gone) { threads.delete(id); kids.delete(id); }
    dropCards(sessionId);
    lastSeen.delete(sessionId);
    unnamed.add(sessionId); // the new thread takes the chat's name
    if (conn) await conn.then((rpc) => Promise.all(gone.map((id) => rpc.call('thread/unsubscribe', { threadId: id })))).catch(() => {});
  });
}

/** The user picked other settings: the thread takes them at once, so a terminal on it goes by them too. A stricter mode can't
 *  wait for the next turn either: Codex can't change a running turn's sandbox, so that stops. */
export async function changed(sessionId: string, p: Partial<View>) {
  const s = sessions.get(sessionId);
  if (!s?.sdk_session_id) return; // its first turn brings them
  let t = threadOf(sessionId);
  if (!t) t = await Promise.race([connect().then((rpc) => load(rpc, s)), sleep(10_000, undefined, { ref: false })]).catch(() => undefined);
  if (!t) return;
  sessions.update(sessionId, p); // loading it showed the ones it had
  if (p.permission_mode && stricter(t.mode ?? 'bypassPermissions', p.permission_mode)) await tighten(t);
  else await connect().then((rpc) => settle(rpc, t)).catch(() => {});
}
/** Turns nobody here starts (a goal's, a sub-agent reporting back, a laptop) take the thread's settings, not Relay's. */
async function settle(rpc: Rpc, t: Thread) {
  const list = await modelList().catch(() => []), s = sessions.get(t.sessionId);
  const settings = s && changes(t, s, list);
  if (settings && Object.keys(settings).length > 1) await withSettings(t, settings, () => rpc.call('thread/settings/update', settings));
}
async function tighten(t: Thread) {
  void connect().then((rpc) => settle(rpc, t)).catch(() => {});
  const r = await halt(t, true);
  if (r === 'stopped') note(t.sessionId, 'Stopped what Codex was doing: it began in a looser mode. Your next message runs in the new one');
  if (r === 'failed') emit(t.sessionId, 'relay_error', { message: `${STUCK} Press Stop to try again.` });
}

/** After Relay lost sight of a turn (it restarted): follows it on if it still runs, or tells how it ended, with what it
 *  said meanwhile. false = it was cut off, or never began. */
export function pickUp(sessionId: string, goOn?: (left: LeftOver) => Message[]): Promise<boolean> {
  const log = events.after(sessionId, 0), asOf = stopsOf(sessionId); // as the restart left it
  return inLine(sessionId, async () => {
    const ok = await follow(sessionId);
    await regain(sessionId);
    // In the same place in line: what the user sends meanwhile comes after what was left.
    if (goOn && !quitting) for (const m of goOn(await leftOver(sessionId, log, ok))) await attempt(sessionId, m, asOf);
    return ok;
  });
}

/** ok: its turn was followed on, or its end told. cut: the restart ended a turn that may go on. unsent: prompts Codex never
 *  got. tries: how often a restart already cut this same work off. */
export type LeftOver = { ok: boolean; cut: boolean; unsent: any[]; tries: number; error?: string };
async function leftOver(sessionId: string, log: { type: string; data: any }[], ok: boolean): Promise<LeftOver> {
  const after = (l: typeof log, last: (e: (typeof log)[number]) => unknown) => l.slice(l.findLastIndex((e) => last(e)) + 1);
  const since = after(log, (e) => e.type === 'relay_stop'); // Stop is for everything sent before it
  const tries = after(since, (e) => e.type === 'result' || (e.type === 'relay_prompt' && e.data.from === 'user')).filter((e) => e.type === 'relay_error' && e.data.restart && e.data.cid).length;
  // Up to a turn's end, a rewind, or a restart nothing went on after: over and done with. A message that failed, and said so: only that one.
  const open = after(since, (e) => e.type === 'result' || e.type === 'relay_rewind' || (e.type === 'relay_error' && (e.data.turn_id || (e.data.restart && !e.data.cid))));
  const failed = open.filter((e) => e.type === 'relay_error' && !e.data.restart && e.data.cid).map((e) => e.data.cid);
  const sent = open.filter((e) => e.type === 'relay_prompt' && e.data.own && (e.data.images || !(COMPACT.test(e.data.text) || GOAL.test(e.data.text) || REVIEW.test(e.data.text)))).map((e) => e.data).filter((p) => !failed.includes(p.cid));
  const s = sessions.get(sessionId);
  if (!s?.sdk_session_id) return { ok, cut: false, unsent: sent, tries };
  let turns: any[]; // the last one, and those that earlier restarts cut and went on from
  try { turns = await lastTurns(await connect(), s.sdk_session_id, 1 + open.filter((e) => e.data?.restart).length); }
  catch (e) { return { ok, cut: false, unsent: ok ? [] : sent, tries, error: (e as Error).message }; }
  const turn = turns[0], [got = [], ...older] = turns.map((x): string[] => (x.items ?? []).filter((i: any) => i.type === 'userMessage').map((i: any) => i.clientId ?? i.id));
  // Whose turn it was goes by the message that began it. One whose end was told was stopped before the restart.
  const cut = !ok && !!turn && !['completed', 'failed'].includes(turn.status) && !log.some((e) => e.data?.turn_id === turn.id)
    && since.some((e) => e.data?.cid === got[0] && got[0] && (e.type === 'relay_prompt' || e.data.restart));
  // A message steered in shows in the history only once the model reads it: the running turn still will, a cut one never did.
  const taken = threadOf(sessionId)?.turnId ? open.filter((e) => e.type === 'relay_steered').map((e) => e.data.cid) : [];
  return { ok, cut, unsent: sent.filter((p) => ![...got, ...older.flat(), ...taken].includes(p.cid)), tries };
}

/** What a turn did that the chat doesn't have yet. */
function missed(t: Thread, turn: any, runs: boolean) {
  const log = events.after(t.sessionId, 0);
  const said = new Set(blocksIn(log.slice(log.findLastIndex((e) => e.type === 'result') + 1)).map((b) => (b.type === 'text' ? b.text : b.type === 'thinking' ? b.thinking : b.type === 'tool_result' ? itemOf(b.tool_use_id) : '')));
  for (const i of turn.items ?? []) {
    const item = { ...i, turnId: turn.id };
    if (item.type === 'userMessage') continue;
    const text = item.type === 'agentMessage' || item.type === 'plan' ? item.text : undefined;
    if (said.has(text ?? (item.type === 'reasoning' ? thought(item) : item.id))) { if (text) t.lastText = text; if (item.type === 'plan') t.plan = text.trim(); continue; }
    if (item.status === 'inProgress' || (runs && item.type === 'sleep' && !item.completedAtMs)) started(t, item); else completed(t, item);
  }
}

async function follow(sessionId: string): Promise<boolean> {
  const s = sessions.get(sessionId);
  if (!s?.sdk_session_id) return false;
  for (;;) try {
    const rpc = await connect();
    const t = await load(rpc, s);
    const turn = await lastTurn(rpc, t.threadId);
    if (turn && t.done === turn.id) return true; // ended while we looked, and was told
    const runs = !!turn && t.turnId === turn.id;
    // Cut off, or the turn before the one we lost (updated_at: when the prompt set the session running).
    if (!turn || (!runs && (!['completed', 'failed'].includes(turn.status) || (turn.completedAt + 1) * 1000 <= s.updated_at))) return false;
    missed(t, turn, runs);
    if (runs) setRunning(sessionId); else finish(t, turn);
    return true;
  } catch (e) {
    if (draining(e) && await drained()) continue;
    return false;
  }
}

// ---------------------------------------------------------------- work that outlives its turn
// Commands a turn left running, and sub-agents, are told to the log as Claude Code tells its background tasks (tasks.ts):
// the apps' list, the session list's count and the update drain go by that. A task's id is the command's item, or the
// sub-agent's thread.
const working = new Set<string>(); // those Relay follows
const runs = (x: Task) => x.status === 'running' || x.status === 'pending';
const threadsOf = (sessionId: string) => [...threads.values(), ...kids.values()].filter((x) => x.sessionId === sessionId);

function begun(sessionId: string, id: string, tool_use_id: string | undefined, task_type: 'local_bash' | 'local_agent', what: string) {
  if (working.has(id)) return;
  working.add(id);
  emit(sessionId, 'system', { type: 'system', subtype: 'task_started', task_id: id, tool_use_id, task_type, is_backgrounded: true, description: what.replace(/\s+/g, ' ').trim().slice(0, 200) });
}
function ended(sessionId: string, id: string, status: 'completed' | 'failed' | 'stopped', summary?: string) {
  if (working.delete(id)) emit(sessionId, 'system', { type: 'system', subtype: 'task_notification', task_id: id, status, ...(summary && { summary }) });
}
// -1: Codex ended it itself, as it was told to.
const commandEnded = (t: Thread, item: any) => ended(t.sessionId, item.id, item.exitCode === -1 ? 'stopped' : item.status === 'completed' && !item.exitCode ? 'completed' : 'failed');

/** The commands a thread still runs that aren't its running turn's. */
function outlived(t: Thread) {
  if (halting.has(t.sessionId)) return;
  for (const [id, item] of t.items)
    if (item.type === 'commandExecution' && item.status === 'inProgress' && !(t.turnId && item.turnId === t.turnId)) begun(t.sessionId, id, id, 'local_bash', unwrapShell(item.command ?? ''));
}
/** While something is being stopped, a turn's end leaves its commands for a moment: they aren't listed for that. */
const halting = new Set<string>();
async function quietly<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
  halting.add(sessionId);
  try { return await fn(); }
  finally { halting.delete(sessionId); threadsOf(sessionId).forEach(outlived); }
}

/** Stops one of them. false = Relay has no hold of it (Codex is gone, or not looked at yet since a restart). */
export async function stopTask(sessionId: string, id: string): Promise<boolean> {
  if (!working.has(id)) return !tasksOf(sessionId).some((x) => x.id === id && runs(x)); // it just ended by itself
  if (!threadOf(sessionId)) return false;
  const rpc = await connect(), kid = kids.has(id);
  const gone = await quietly(sessionId, async () => {
    if (kid) await rpc.call('turn/interrupt', { threadId: id, turnId: '' }).catch(() => {}); // its command goes on without it: stopped too
    const ok = await terminate(rpc, kid ? [id] : threadsOf(sessionId).map((x) => x.threadId), (c) => kid || c.itemId === id, Date.now() + 5000);
    for (let i = 0; ok && i < 40 && working.has(id); i++) await sleep(50); // its end is told by Codex
    return ok;
  });
  if (gone && working.has(id)) await regain(sessionId); // it ended without a word
  if (working.has(id)) throw new Error("Codex didn't stop it: try again");
  return true;
}

/** What a task shows when opened: a command and what it printed (the end of it while it runs), or a sub-agent's calls. */
export function taskOutput(sessionId: string, id: string) {
  const task = tasksOf(sessionId).find((x) => x.id === id);
  if (!task) return null;
  const log = events.after(sessionId, 0);
  if (task.type === 'local_agent') {
    const entries = entriesOf(log.map((e) => e.data as any).filter((m) => m?.parent_tool_use_id && m.parent_tool_use_id === task.toolUseId)).filter((e) => e.text);
    return entries.length ? { kind: 'transcript' as const, entries, size: 0, truncated: false } : null;
  }
  const blocks = blocksIn(log), raw = threadOf(sessionId)?.output?.get(id)?.raw;
  const result = blocks.find((b) => b.type === 'tool_result' && b.tool_use_id === id)?.content ?? '';
  const text = `$ ${blocks.find((b) => b.type === 'tool_use' && b.id === id)?.input?.command ?? task.description}\n${raw === undefined ? result : outputTail(raw)}`;
  return { kind: 'text' as const, text, size: text.length, truncated: (raw?.length ?? 0) > 4000 };
}

/** Whether a Codex runs that a new connection would reach. */
async function answers() {
  return (!(await whyNotShared()) && await there(SHARED)) || await there(SOCKET);
}
async function there(socket: string) { const ws = UNIX ? await dial(socket) : null; ws?.close(); return !!ws; }

/** After Relay lost sight of them (it restarted, or the connection broke): what still runs is followed on, and stays
 *  listed; what doesn't gets its ending, in the list and on its row in the chat. Codex isn't started for it. */
async function regain(sessionId: string) {
  const s = sessions.get(sessionId), root = s?.sdk_session_id;
  if (!root || quitting) return;
  const open = () => { // rows without a result; parent: the row they're under
    const rows = new Map<string, { name: string; parent: string | null }>();
    for (const { data } of events.after(sessionId, 0) as { data: any }[]) for (const b of blocksIn([{ data }])) {
      if (b.type === 'tool_use' && /^(Bash|Agent|Wait)$/.test(b.name)) rows.set(b.id, { name: b.name, parent: data.parent_tool_use_id ?? null });
      else if (b.type === 'tool_result') rows.delete(b.tool_use_id);
    }
    return rows;
  };
  const known = tasksOf(sessionId);
  if (!known.some(runs) && !open().size) return;
  const alive = new Set<string>(), past = new Map<string, any>(); // past: how Codex's history says they ended
  let t: Thread | undefined;
  try {
    if (conn || await answers()) {
      const rpc = await connect();
      const family = await familyOf(rpc, root);
      if (family.some((x) => x.id === root)) t = await load(rpc, s);
      for (const x of t ? family : []) {
        const commands = await terminalsOf(rpc, x.id);
        let active = x.status?.type === 'active';
        let own: Thread = t!;
        if (x.id !== root) {
          const task = known.find((k) => k.id === x.id);
          if (!task?.toolUseId || !(active || commands.length)) continue;
          own = kids.get(x.id) ?? { sessionId, threadId: x.id, agent: task.toolUseId, mine: new Set(), items: new Map(), used: new Set() };
          if (!own.turnId) { // not heard from yet
            for (const id of open().keys()) own.used.add(id);
            if (active && runs(task)) working.add(x.id); // now, so that its end counts if it comes while Relay is asking
            kids.set(x.id, own); // before it's resumed, as in load(): its waiting approvals come along
            await rpc.call('thread/resume', { threadId: x.id, excludeTurns: true });
            if (active) {
              const turn = await lastTurn(rpc, x.id);
              if (turn?.status !== 'inProgress' || (runs(task) && !working.has(x.id))) active = false; // over since it was listed
              else own.turnId ??= turn.id;
            }
          }
          if (active) {
            alive.add(x.id).add(task.toolUseId);
            if (runs(task)) working.add(x.id); else begun(sessionId, x.id, task.toolUseId, 'local_agent', task.description);
          }
        }
        for (const c of commands) {
          alive.add(c.itemId);
          if (known.some((k) => k.id === c.itemId && runs(k))) working.add(c.itemId);
          if (!own.items.has(c.itemId)) own.items.set(c.itemId, { id: c.itemId, type: 'commandExecution', status: 'inProgress', command: c.command });
        }
        outlived(own);
      }
      for (const turn of await lastTurns(rpc, root, 20)) for (const i of turn.items ?? []) if (i.status !== 'inProgress') past.set(i.id, i);
      for (const k of known) if (k.type === 'local_agent' && runs(k) && !alive.has(k.id)) {
        const turn = await lastTurn(rpc, k.id).catch(() => null);
        if (turn?.status === 'completed') past.set(k.id, turn.items?.findLast((i: any) => i.type === 'agentMessage') ?? {});
      }
    }
  } catch { /* what couldn't be looked at can't be followed or stopped either: over, as far as Relay goes */ }
  if (quitting || !sessions.get(sessionId)) return;
  const over = (id: string) => !alive.has(id) && !(t?.turnId && t.items.get(id)?.turnId === t.turnId);
  const GONE = "Ended while Relay wasn't following it";
  const rows = open(), at = t ?? { sessionId, threadId: root, mine: new Set<string>(), items: new Map(), used: new Set<string>() };
  for (const k of tasksOf(sessionId)) if (runs(k) && over(k.id)) {
    const end = past.get(k.id);
    working.add(k.id);
    if (k.type === 'local_agent') {
      if (rows.delete(k.toolUseId!)) toolResult(at, k.toolUseId!, end ? end.text ?? '' : GONE, !end, null);
      ended(sessionId, k.id, end ? 'completed' : 'stopped', end ? end.text : GONE);
    } else if (end) commandEnded(at, end); else ended(sessionId, k.id, 'stopped', GONE);
  }
  for (const [id, { name, parent }] of rows) if (over(id) && !alive.has(parent ?? '')) {
    const end = past.get(id);
    if (end?.type === 'commandExecution' || end?.completedAtMs) { at.used.add(id); completed(at, end); }
    else if (name === 'Wait') toolResult(at, id, 'Stopped waiting', false, parent); // as finish() says it
    else toolResult(at, id, GONE, true, parent);
  }
}
/** At startup, for the chats no turn was running in (pickUp has the others). */
export async function regainAll() {
  for (const s of sessions.list()) if (s.agent === 'codex') await inLine(s.id, () => regain(s.id)).catch(() => {});
}

/** Relay is being stopped, and its own Codex server with it. Codex would finish its turns first, holding up the restart, with nobody
 *  to answer it: they end now, and the next Relay tells the chats. */
export async function quit() {
  const busy = [...threads.values(), ...kids.values()].some((t) => t.turnId || t.next);
  quitting = true;
  if (!conn || !busy || shared) return; // the shared server goes on, and the next Relay follows its turns
  await Promise.race([sleep(3000), (async () => {
    const rpc = await conn!;
    const ids: string[] = (await rpc.call('thread/loaded/list', {})).data ?? [];
    await Promise.all(ids.map((threadId) => rpc.call('turn/interrupt', { threadId, turnId: '' }).catch(() => {})));
  })()]).catch(() => {});
}

/** Renamed in Relay: Codex's own list too. Codex isn't started for it: then it hears when the thread is next loaded. */
// ponytail: that wait is in memory, so a Relay restart before then leaves Codex with the old name.
const unnamed = new Set<string>();
export async function rename(sessionId: string, name: string, threadId = sessions.get(sessionId)?.sdk_session_id) {
  if (!conn || !threadId) { unnamed.add(sessionId); return; }
  const p = conn.then((rpc) => rpc.call('thread/name/set', { threadId, name })).catch(() => {});
  naming.set(sessionId, p);
  await p;
  if (naming.get(sessionId) === p) naming.delete(sessionId);
}
const naming = new Map<string, Promise<unknown>>(); // names on their way to Codex: what it says a thread is called meanwhile is older
/** Renamed in Codex (a laptop on the same thread). */
function renamed(sessionId: string, name: unknown) {
  const title = String(name ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
  if (title && !naming.has(sessionId) && !unnamed.has(sessionId) && title !== sessions.get(sessionId)?.title) sessions.update(sessionId, { title });
}

/** A side question: one answer from the model over the thread as it is, mid-turn too. Nothing is added to the thread, and
 *  Codex runs no tool for it: an answer that asks for one comes back empty. */
export async function sideAnswer(s: Session, prompt: string): Promise<string> {
  const rpc = await connect();
  const { threadId } = await load(rpc, s);
  for (let more = 2; ; more--) {
    const turn = (await rpc.call('thread/turns/list', { threadId, limit: 1, sortDirection: 'desc', itemsView: 'summary' })).data?.[0];
    if (!turn) throw new Error('Nothing to ask about yet: send a first message in this session');
    try {
      const { text } = await rpc.call('thread/sample', { threadId, expectedTurnId: turn.id, allowInProgressTurn: true, prompt });
      if (text?.trim()) return text;
      if (!more) throw new Error('Codex wanted to look something up for that, which a side question can\'t. Ask it in the chat.');
    } catch (e) {
      if (/unknown variant|method not found/i.test((e as Error).message)) throw new Error('Side questions need a newer Codex: update it on your computer (npm install -g @openai/codex)');
      if (!more || !/source turn/i.test((e as Error).message)) throw e; // else another turn began just now
      await sleep(300);
    }
  }
}

/** Deletes the Codex thread for good (best effort: a missing Codex install or thread is fine). */
export async function remove(s: Session) {
  if (!s.sdk_session_id) return;
  deleted.add(s.sdk_session_id);
  threads.delete(s.sdk_session_id);
  for (const [id, k] of kids) if (k.sessionId === s.id) kids.delete(id);
  await connect().then((rpc) => rpc.call('thread/delete', { threadId: s.sdk_session_id })).catch(() => {});
}

export function contextUsage(sessionId: string) {
  const t = threadOf(sessionId), u = t?.usage;
  if (!u) return null;
  const total = u.last?.totalTokens ?? 0, max = u.modelContextWindow ?? 0;
  return { totalTokens: total, maxTokens: max, percentage: max ? Math.round((100 * total) / max) : 0, model: sessions.get(sessionId)?.model ?? '', categories: [] };
}

type Skill = { name: string; description: string; shortDescription?: string; interface?: { shortDescription?: string }; path: string; enabled: boolean };
const skillsIn = async (rpc: Rpc, cwd: string): Promise<Skill[]> =>
  ((await rpc.call('skills/list', { cwds: [cwd] })).data?.[0]?.skills ?? []).filter((k: Skill) => k.enabled);

/** The / menu for a Codex session in `cwd`: its skills (user, repo, system), and /compact, /clear, /review and /goal (Relay maps them onto Codex's). */
export async function commands(cwd: string): Promise<Command[]> {
  const list = (await skillsIn(await connect(), cwd)).map((k) => ({ name: k.name, description: k.interface?.shortDescription ?? k.shortDescription ?? k.description, argumentHint: '', builtin: false }));
  const own = [{ name: 'compact', description: 'Summarize the conversation so far to free up context', argumentHint: '', builtin: true },
    { name: 'clear', description: 'Start over with an empty context; the chat stays', argumentHint: '', builtin: true },
    { name: 'review', description: "Review what isn't committed yet, a branch, a commit, or what you describe", argumentHint: '[base branch, commit or instructions]', builtin: true },
    { name: 'goal', description: 'Work on something turn after turn until it is reached', argumentHint: '<what to reach> | pause | resume | clear', builtin: true }];
  return [...list.filter((k) => !own.some((o) => o.name === k.name)).sort((a, b) => a.name.localeCompare(b.name)), ...own];
}

/**
 * Takes the thread back to just before the turn that a prompt started, found by the id it was sent with (`cid`). Prompts
 * from before Relay kept that id go by their exact text: `alike` = prompts in the chat saying the same, `later` = those
 * after this one. Then every one of them must have started a turn, else one was steered and counting could cut the wrong turn.
 * false = no turn starts with it (sent mid-turn, steered into another). Codex keeps no file backups: history only.
 */
export async function rewindTo(sessionId: string, p: { cid?: string; text: string; later: number; alike: number }): Promise<boolean> {
  const s = sessions.get(sessionId);
  if (!s) return false;
  const rpc = await connect();
  const t = await load(rpc, s);
  const want = p.text.replace(/@\[([^\]\n]{1,120})\]\(session:[0-9a-f-]{36}\)/g, '@$1').trim(); // tagged sessions reach Codex as @title
  // Without what Relay puts around a prompt (runner.ts takeNotes, withMentions; attach.ts withFiles).
  const bare = (x: string) => x.replace(/^\[Relay: [^]*?\]\n\n/, '').replace(/(^|\n\n)(\[Files from my phone, |<relay_context>\n)[^]*$/, '').trim();
  const found: string[] = []; // turn ids, newest first
  let cursor: string | null = null;
  do {
    const page: any = await rpc.call('thread/turns/list', { threadId: t.threadId, cursor, limit: 50, sortDirection: 'desc', itemsView: 'summary' });
    for (const turn of page.data ?? []) {
      const first = turn.items?.find((i: any) => i.type === 'userMessage');
      if (!first) continue;
      const said = (first.content ?? []).filter((c: any) => c.type === 'text').map((c: any) => c.text).join('\n').trim();
      if (p.cid ? first.clientId === p.cid || first.id === p.cid : said === want || bare(said) === want) found.push(turn.id);
    }
    cursor = page.nextCursor ?? null;
  } while (cursor && !(p.cid && found.length));
  if (!found.length) return false;
  if (!p.cid && found.length !== p.alike) throw new Error("the same message was sent more than once, and Relay can't tell which one this is");
  // ponytail: thread/revert only (current Codex); threads from before paginated history can't be rewound.
  await rpc.call('thread/revert', { threadId: t.threadId, beforeTurnId: found[p.cid ? 0 : p.later] });
  dropCards(sessionId); // a plan or question from the part that's gone
  return true;
}

export type CodexModel = { value: string; displayName: string; description: string; efforts: string[]; isDefault: boolean; defaultEffort?: string; tiers: Tier[] };
let models: Promise<CodexModel[]> | undefined;
/** Models this Codex login can use. Cached for the life of the server. */
export function modelList(): Promise<CodexModel[]> {
  models ??= connect().then((rpc) => rpc.call('model/list', {})).then((r) => (r.data ?? []).filter((m: any) => !m.hidden).map((m: any) => ({
    value: m.id, displayName: m.displayName, description: m.description, isDefault: !!m.isDefault,
    efforts: (m.supportedReasoningEfforts ?? []).map((e: any) => e.reasoningEffort), defaultEffort: m.defaultReasoningEffort,
    tiers: (m.serviceTiers ?? []).map((t: any) => ({ id: t.id, name: t.name, description: `${String(t.description ?? '').replace(/\.$/, '')}. Uses your plan or credits faster`.replace(/^\. /, '') })),
  }))).catch((e) => { models = undefined; throw e; });
  return models;
}

/** ChatGPT plan limits for Codex, in the shape of Claude's plan usage. null = unknown (not a ChatGPT login, or Codex down). */
export async function planUsage() {
  try {
    const r = (await (await connect()).call('account/rateLimits/read')).rateLimits;
    const label = (mins: number) => (mins === 300 ? 'Current session (5 hours)' : mins === 10080 ? 'This week' : mins % 1440 ? `${mins / 60} hours` : `${mins / 1440} days`);
    const windows = [r?.primary, r?.secondary].filter((w) => w && w.usedPercent != null).map((w) => ({
      label: label(w.windowDurationMins), used: Math.round(w.usedPercent), resetsAt: w.resetsAt ? new Date(w.resetsAt * 1000).toISOString() : null,
    }));
    return { plan: r?.planType ?? null, windows };
  } catch { return null; }
}

/** When the plan limit that is used up resets (ms): the later one if several are. null = none is, or unknown. */
async function limitReset(): Promise<number | null> {
  const r = await (await connect()).call('account/rateLimits/read');
  for (const b of [r.rateLimits, ...Object.values<any>(r.rateLimitsByLimitId ?? {})]) { // the plan's own first, then per-model ones
    const at = Math.max(0, ...[b?.primary, b?.secondary].filter((w) => w?.usedPercent >= 100 && w.resetsAt).map((w) => w.resetsAt * 1000));
    if (at > Date.now()) return at;
  }
  return null;
}

// ---------------------------------------------------------------- Codex -> Relay events
const assistant = (t: Thread, content: unknown[]) =>
  emit(t.sessionId, 'assistant', { type: 'assistant', session_id: t.threadId, parent_tool_use_id: t.agent ?? null, message: { role: 'assistant', model: sessions.get(t.sessionId)?.model, content } });
const toolResult = (t: Thread, id: string, content: string | object[], isError: boolean, parent: string | null = t.agent ?? null) =>
  emit(t.sessionId, 'user', { type: 'user', session_id: t.threadId, parent_tool_use_id: parent, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, is_error: isError }] } });

/** A quiet grey line in the chat (relay_error is the red one), in a shape the apps already draw: a command's output. */
export const note = (sessionId: string, text: string) =>
  emit(sessionId, 'user', { type: 'user', parent_tool_use_id: null, message: { role: 'user', content: `<local-command-stdout>${text}</local-command-stdout>` } });
const told = new Set<string>(); // warnings already shown: Codex repeats them with every thread it loads
const general = new Set<string>(); // those about no thread in particular: shown once, in the next chat that runs something
function warn(sessionId: string | undefined, text: string) {
  const key = `${sessionId ?? ''}:${text}`;
  if (told.has(key)) return;
  told.add(key);
  if (sessionId) note(sessionId, text); else general.add(text);
}

// As Claude Code's: the apps get it as a picture from Relay's uploads (db.ts slim), not as base64.
const image = (media_type: string, data: string) => ({ type: 'image', source: { type: 'base64', media_type, data } });
/** What an MCP tool returned: its text, plus its images as images. */
function mcpContent(content: any[]): string | object[] {
  const text = (c: any): string => c?.text ?? (typeof c?.data === 'string' ? `[${c.mimeType ?? c.type}]` : JSON.stringify(c));
  const blocks = content.map((c) => (c?.type === 'image' && IMAGE_TYPES[c.mimeType] && typeof c.data === 'string' ? image(c.mimeType, c.data) : { type: 'text', text: text(c) }));
  return blocks.some((b) => b.type === 'image') ? blocks : content.map(text).join('\n');
}

/** An image file as a result block, or null (gone, too big, not an image the apps show). */
function imageFile(path: string) {
  try {
    const st = statSync(path);
    return st.isFile() && st.size < 20e6 && IMAGE_TYPES[mimeOf(path)] ? image(mimeOf(path), readFileSync(path).toString('base64')) : null;
  } catch { return null; }
}

/** Codex runs a script as `/bin/bash -lc '<script>'` and shows it shell-quoted: the script alone, when that wrapper is all
 *  there is and its quoting undoes exactly. Anything else comes back as it was: an approval card must not hide a word. */
export function unwrapShell(command: string): string {
  const m = /^(?:\/usr)?\/bin\/(?:ba|z)?sh -lc (.+)$/s.exec(command);
  let script = '';
  for (let rest = m?.[1] ?? ''; rest;) {
    const p = /^'([^']*)'|^"((?:[^"\\$`]|\\[\\"$`])*)"|^([\w@%+=:,./-]+)/.exec(rest);
    if (!p) return command;
    script += p[1] ?? p[2]?.replace(/\\(.)/g, '$1') ?? p[3];
    rest = rest.slice(p[0].length);
  }
  return script.trim() ? script : command;
}

type Change = { path: string; diff: string; kind?: { type: string; move_path?: string | null } };
const movedTo = (c: Change) => (c.kind?.move_path && c.kind.move_path !== c.path ? c.kind.move_path : undefined);

/** Changes as the old/new pair the apps' Edit view draws: removed lines, then added lines. */
export function patchInput(changes: Change[]) {
  const pick = (sign: '-' | '+') => changes.map((c) => {
    // A new or deleted file comes as its plain text, not as a diff.
    if (c.kind?.type === 'add' || c.kind?.type === 'delete') return (c.kind.type === 'add') === (sign === '+') ? c.diff.replace(/\n$/, '') : '';
    // Only what's before the first hunk is a header: a removed "-- note" is a "--- note" line inside one.
    const lines = c.diff.split('\n');
    return lines.slice(lines.findIndex((l) => l.startsWith('@@')) + 1).filter((l) => l.startsWith(sign)).map((l) => l.slice(1)).join('\n');
  }).join('\n');
  return { file_path: changes.map((c) => (movedTo(c) ? `${c.path} → ${movedTo(c)}` : c.path)).join(', '), old_string: pick('-'), new_string: pick('+') };
}

/** One file's change as the tool call that shows it. old_path / new_path: a rename's real paths, for trackCalls (runner.ts). */
function changeCall(c: Change): { name: string; input: Record<string, unknown> } {
  if (c.kind?.type === 'add') return { name: 'Write', input: { file_path: c.path, content: c.diff } };
  return { name: 'Edit', input: { ...(c.kind?.type === 'delete' && { title: `delete ${c.path}` }), ...patchInput([c]), ...(movedTo(c) && { old_path: c.path, new_path: movedTo(c) }) } };
}
const changeLine = (c: Change) => (movedTo(c) ? `rename ${c.path} to ${movedTo(c)}` : `${{ add: 'create', delete: 'delete' }[c.kind?.type ?? ''] ?? 'edit'} ${c.path}`);

/** The approval card for a patch: one file as its chat row, several as one diff each, with a line that says what happens to which. */
export function patchCard(changes: Change[]): { name: string; input: Record<string, unknown>; reason?: string } {
  if (!changes.length) return { name: 'Edit', input: patchInput([]), reason: "Codex didn't say which files this changes." };
  const [c] = changes;
  if (changes.length === 1) return { ...changeCall(c), ...((c.kind?.type === 'delete' || movedTo(c)) && { reason: `This will ${changeLine(c)}` }) };
  const { file_path } = patchInput(changes);
  return { name: 'MultiEdit', input: { file_path, edits: changes.map((x) => patchInput([x])) }, reason: `${changes.length} files, in this order: ${changes.map(changeLine).join('; ')}` };
}

const span = (ms: number) => {
  const min = Math.round(ms / 60_000);
  return ms < 60_000 ? `${Math.round(ms / 1000)} s` : [min >= 60 && `${Math.floor(min / 60)} h`, min % 60 && `${min % 60} min`].filter(Boolean).join(' ');
};
/** Until when Codex waits, by this computer's clock; for how long too, as the phone's may be another time zone. */
export function waitsUntil(item: { startedAtMs?: number | null; durationMs: number }, now = Date.now()) {
  const end = new Date((item.startedAtMs ?? now) + item.durationMs);
  const day = end.toDateString() !== new Date(now).toDateString() && { weekday: 'short', day: 'numeric', month: 'short' } as const;
  return `until ${end.toLocaleString('en-GB', { ...day, hour: '2-digit', minute: '2-digit' })} (${span(item.durationMs)})`;
}
const thought = (item: any) => (item.summary ?? []).filter((x: string) => x.trim()).join('\n\n');

/** tool_use blocks for a Codex item, once per item. */
function use(t: Thread, item: any) {
  if (t.used.has(item.id)) return;
  const block = (id: string, name: string, input: unknown) => ({ type: 'tool_use', id, name, input });
  let blocks: unknown[] = [];
  if (item.type === 'commandExecution') blocks = [block(item.id, 'Bash', { command: unwrapShell(item.command ?? '') })];
  else if (item.type === 'fileChange') blocks = (item.changes ?? []).map((c: Change, i: number) => { const u = changeCall(c); return block(`${item.id}:${i}`, u.name, u.input); });
  else if (item.type === 'mcpToolCall') blocks = [block(item.id, `mcp__${item.server}__${item.tool}`, item.arguments ?? {})];
  else if (item.type === 'webSearch') blocks = [block(item.id, 'WebSearch', { query: item.query || item.action?.query || item.action?.queries?.join(', ') || item.action?.url || item.results?.[0]?.url || '' })];
  else if (item.type === 'imageView') blocks = [block(item.id, 'Read', { file_path: item.path })];
  else if (item.type === 'sleep') blocks = [block(item.id, 'Wait', { description: waitsUntil(item) })];
  else if (item.type === 'imageGeneration') blocks = [block(item.id, 'GenerateImage', {})];
  else if (item.type === 'collabAgentToolCall' && item.tool === 'spawnAgent') blocks = [block(item.id, 'Agent', { description: String(item.prompt ?? '').split('\n')[0].slice(0, 200), prompt: item.prompt ?? '' })];
  else if (item.type === 'subAgentActivity' && item.kind === 'started') blocks = [block(item.id, 'Agent', { description: item.agentPath ?? '' })];
  else if (item.type === 'dynamicToolCall') blocks = [block(item.id, `mcp__relay__${item.tool}`, item.arguments ?? {})];
  if (!blocks.length) return;
  t.used.add(item.id);
  assistant(t, blocks);
}

/** A sub-agent started (either of the two ways Codex reports it): its thread belongs to this session from here on. Only a
 *  start counts: a sub-agent's own messages back name the parent's thread the same way. */
function spawned(t: Thread, item: any) {
  const ids: string[] = item.type === 'collabAgentToolCall' && item.tool === 'spawnAgent' ? item.receiverThreadIds ?? []
    : item.type === 'subAgentActivity' && item.kind === 'started' ? [item.agentThreadId] : [];
  for (const id of ids) if (!threads.has(id) && !kids.has(id)) {
    kids.set(id, { sessionId: t.sessionId, threadId: id, agent: item.id, mine: new Set(), items: new Map(), used: new Set() });
    begun(t.sessionId, id, item.id, 'local_agent', item.prompt?.split('\n')[0] || item.agentPath || 'Sub-agent');
  }
}

/** A turn's items, once it's over. A command can outlive its turn: its result still belongs to the row it already has. */
function forgetDone(t: Thread) {
  for (const [id, item] of t.items) if (item.status !== 'inProgress') { t.items.delete(id); t.used.delete(id); }
}

/** What a sub-agent does. Its calls are logged under the Agent row that started it, as Claude Code's are: the apps don't
 *  draw them, but its files aren't credited to the parent's commands. Its turn ending fills in that row, never ends the parent's. */
function kidNotify(t: Thread, method: string, p: any) {
  const item = p.item;
  if (method === 'item/started' || method === 'item/completed') {
    t.items.set(item.id, { ...item, turnId: p.turnId });
    spawned(t, item);
    if (method === 'item/completed' || (item.type !== 'fileChange' && item.type !== 'webSearch')) use(t, item); // an edit once it's made: it may wait long for an approval
    if (method === 'item/completed' && item.type === 'agentMessage' && item.text?.trim()) t.lastText = item.text;
    if (method === 'item/completed' && item.type === 'commandExecution') { toolResult(t, item.id, '', false); commandEnded(t, item); }
  } else if (method === 'turn/started') {
    t.turnId = p.turn?.id;
    begun(t.sessionId, t.threadId, t.agent, 'local_agent', tasksOf(t.sessionId).find((x) => x.id === t.threadId)?.description ?? 'Sub-agent'); // given more to do
  } else if (method === 'turn/completed') {
    const s = p.turn?.status;
    t.turnId = undefined;
    toolResult(t, t.agent!, s === 'completed' ? t.lastText ?? '' : p.turn?.error?.message ?? s ?? 'failed', s !== 'completed', null);
    ended(t.sessionId, t.threadId, s === 'completed' ? s : s === 'interrupted' ? 'stopped' : 'failed', t.lastText);
    forgetDone(t); outlived(t); t.lastText = undefined;
  }
}

/** What a running command shows: the end of its output, as a terminal would (a progress bar's last state, no colour codes). */
export const outputTail = (raw: string) => stripVTControlCharacters(raw).replace(/\r+\n/g, '\n').replace(/[^\n]*\r(?=[^\r\n])/g, '').slice(-4000);
const liveOutput = (id: string, raw: string) => ({ type: 'tool_output', id, text: outputTail(raw) });
/** Sent whole and never stored, a few times a second at most: the apps replace what they show, so a phone that was away misses nothing.
 *  Codex leaves out what a command printed before it was announced (its first moment); the result has it. */
function outputDelta(t: Thread, id: string, delta: string) {
  if ((t.items.get(id)?.status ?? 'inProgress') !== 'inProgress') return; // over: its result has it all
  const out = (t.output ??= new Map()).get(id) ?? { raw: '' };
  t.output.set(id, out);
  out.raw = (out.raw + delta).slice(-16_000);
  out.timer ??= setTimeout(() => { out.timer = undefined; partial(t.sessionId, liveOutput(id, out.raw)); }, 300).unref();
}
/** For a phone that opens the chat while commands run. */
export const liveOutputs = (sessionId: string) => [...(threadOf(sessionId)?.output ?? [])].map(([id, o]) => liveOutput(id, o.raw));

function started(t: Thread, item: any) {
  spawned(t, item);
  t.items.set(item.id, item);
  if (item.type === 'agentMessage' || item.type === 'plan') partial(t.sessionId, { type: 'message_start' });
  else if (item.type === 'contextCompaction') emit(t.sessionId, 'relay_compact', { state: 'running' });
  else if (item.type === 'enteredReviewMode') { t.reviewing = true; note(t.sessionId, `Review started: ${String(item.review).split('\n')[0].slice(0, 200)}`); }
  else if (item.type === 'exitedReviewMode') t.reviewing = false; // its result follows as an answer
  else if (item.type !== 'webSearch') use(t, item); // a search's query comes only with its results: its row too
}

const NO_NETWORK = /could ?n[o']t resolve host|name resolution|name or service not known|network is unreachable|ENOTFOUND|EAI_AGAIN|ENETUNREACH/i;
function completed(t: Thread, item: any) {
  t.items.set(item.id, item);
  spawned(t, item);
  switch (item.type) {
    case 'collabAgentToolCall':
      if (item.tool === 'spawnAgent' && item.status !== 'completed') { use(t, item); toolResult(t, item.id, "The sub-agent didn't start", true); } // else its own turn fills the row in
      return;
    case 'userMessage': {
      if (item.clientId && t.mine.delete(item.clientId)) return; // sent from here: relay_prompt already logged it
      if (t.reviewing) return; // what Codex asks its reviewer
      // Typed in a terminal on this thread.
      if (threads.get(t.threadId) === t) touch(t.threadId); // not one from its history
      const text = (item.content ?? []).filter((c: any) => c.type === 'text').map((c: any) => c.text).join('\n');
      const images = saveImages((item.content ?? []).flatMap((c: any) => {
        const src = c.type === 'localImage' ? imageFile(c.path)?.source : undefined;
        const [, media_type, data] = /^data:([\w/]+);base64,(.+)$/s.exec(c.type === 'image' ? c.url ?? '' : '') ?? [];
        return src ? [src] : data && IMAGE_TYPES[media_type] ? [{ media_type, data }] : [];
      }));
      dropCards(t.sessionId);
      if (text || images.length) emit(t.sessionId, 'relay_prompt', { text, from: 'user', cid: item.clientId ?? item.id, ...(images.length ? { images } : {}) });
      return;
    }
    case 'agentMessage':
      if (item.text?.trim()) { t.lastText = item.text; assistant(t, [{ type: 'text', text: item.text }]); }
      // Asked without waiting: the turn ends, or carries on meanwhile. The answer goes back as a message.
      if (item.questions?.length) card(t.sessionId, 'AskUserQuestion', { questions: item.questions.map((q: any) => ({ question: q.title, header: '', multiSelect: false, options: (q.options ?? []).map((label: string) => ({ label })) })) });
      return;
    case 'reasoning':
      if (thought(item)) assistant(t, [{ type: 'thinking', thinking: thought(item) }]);
      return;
    case 'sleep':
      use(t, item);
      t.items.delete(item.id);
      return toolResult(t, item.id, `Waited ${span(item.startedAtMs && item.completedAtMs ? item.completedAtMs - item.startedAtMs : item.durationMs)}`, false); // a message can wake it early
    case 'plan': // plan mode's answer; the card comes when the turn ends
      if (item.text?.trim()) { t.lastText = t.plan = item.text.trim(); assistant(t, [{ type: 'text', text: item.text }]); }
      return;
    case 'commandExecution':
      clearTimeout(t.output?.get(item.id)?.timer); t.output?.delete(item.id);
      use(t, item);
      if (item.exitCode && !t.toldNoNetwork && sessions.get(t.sessionId)?.permission_mode === 'default' && NO_NETWORK.test(item.aggregatedOutput ?? '')) {
        t.toldNoNetwork = true;
        emit(t.sessionId, 'relay_error', { message: "Codex's sandbox has no network in this mode, even for a command you allowed. In Auto edits or Auto, Codex can ask to run it outside the sandbox; Bypass has no sandbox." });
      }
      toolResult(t, item.id, item.aggregatedOutput ?? '', item.status !== 'completed' || (item.exitCode ?? 0) !== 0);
      return commandEnded(t, item);
    case 'fileChange':
      use(t, item);
      (item.changes ?? []).forEach((c: any, i: number) => toolResult(t, `${item.id}:${i}`, item.status === 'completed' ? changeLine(c) : item.status, item.status !== 'completed'));
      return;
    case 'mcpToolCall':
      use(t, item);
      return toolResult(t, item.id, item.error?.message ?? mcpContent(item.result?.content ?? []), !!item.error || item.status === 'failed'); // failed by the tool itself: no error, its words are the content
    case 'webSearch':
      use(t, item);
      return toolResult(t, item.id, (item.results ?? []).map((r: any) => [r?.title, r?.url, r?.snippet].filter(Boolean).join('\n')).join('\n\n'), false);
    case 'imageView': {
      use(t, item);
      const img = imageFile(item.path);
      return toolResult(t, item.id, img ? [img] : item.path, false);
    }
    case 'imageGeneration': {
      use(t, item);
      // Codex keeps the file in its own folder, which Relay doesn't share files from: the picture itself goes in the chat.
      const img = item.result ? image('image/png', item.result) : item.savedPath ? imageFile(item.savedPath) : null;
      const text = [item.failure?.type === 'usageLimitExceeded' ? 'The image limit of your plan is reached' : item.failure?.type, item.revisedPrompt, item.savedPath && `Saved as ${item.savedPath}`].filter(Boolean).join('\n\n');
      return toolResult(t, item.id, [...(img ? [img] : []), { type: 'text', text }], item.status !== 'completed' || !!item.failure);
    }
    case 'dynamicToolCall':
      use(t, item);
      return toolResult(t, item.id, (item.contentItems ?? []).map((c: any) => c?.text ?? '').join('\n'), item.success === false);
    case 'contextCompaction':
      return emit(t.sessionId, 'relay_compact', { state: 'success' });
  }
}

/** This turn's tokens in the shape of Claude's result usage: thread totals now minus at turn start. */
export function turnUsage(now: any, before: any) {
  if (!now) return undefined;
  const d = (k: string) => Math.max(0, (now[k] ?? 0) - (before?.[k] ?? 0));
  return { input_tokens: Math.max(0, d('inputTokens') - d('cachedInputTokens')), cache_read_input_tokens: d('cachedInputTokens'), output_tokens: d('outputTokens') };
}

const turnUsageBase = (u: any) => Object.fromEntries(['inputTokens', 'cachedInputTokens', 'outputTokens'].map((k) => [k, Math.max(0, (u?.total?.[k] ?? 0) - (u?.last?.[k] ?? 0))]));

function finish(t: Thread, turn: any) {
  t.turnId = undefined; t.done = turn.id; t.reviewing = false; lastSeen.set(t.sessionId, turn.id);
  for (const i of t.items.values()) if (i.type === 'sleep') toolResult(t, i.id, 'Stopped waiting', false); // Codex doesn't say when a stop ends one
  forgetDone(t); outlived(t);
  const failed = turn.status === 'failed';
  if (failed) emit(t.sessionId, 'relay_error', { message: turn.error?.message ?? 'Codex turn failed' });
  const usage = t.usageAtStart && turnUsage(t.usage?.total, t.usageAtStart);
  emit(t.sessionId, 'result', { type: 'result', session_id: t.threadId, turn_id: turn.id, subtype: turn.status === 'interrupted' ? 'error_during_execution' : 'success', is_error: false,
    result: t.lastText ?? '', ...(usage ? { usage } : {}), ...(turn.durationMs != null ? { duration_ms: turn.durationMs } : {}) });
  const planned = turn.status === 'completed' && ![...cards.values()].includes(t.sessionId) ? t.plan : undefined; // a question still open: no plan yet
  // Begun and still open in a terminal: whoever typed it sees it end there (bridge.ts turn, for Claude Code). Approvals still tell the phone.
  turnEnded(t.sessionId, t.lastText, failed, !!t.foreign && openOn.has(t.threadId));
  if (failed && turn.error?.codexErrorInfo === 'usageLimitExceeded')
    void limitReset().then((resetsAt) => { if (resetsAt && sessions.get(t.sessionId)?.status !== 'running') emit(t.sessionId, 'relay_limit', { resetsAt }); }).catch(() => {});
  t.lastText = t.plan = undefined; t.usageAtStart = undefined;
  const waiting = t.later?.splice(0);
  if (waiting?.length) for (const x of waiting) void send(t.sessionId, x, []); // the first runs, the next waits for it in turn
  else goesOn(t);
  if (planned) card(t.sessionId, 'ExitPlanMode', { plan: planned });
}

/** A card answered with a message, as Codex isn't waiting for a reply: its plan (the same "plan ready" card Claude's
 *  gets) or a question it asked in passing. id: one from before a restart, still in the chat. */
function card(sessionId: string, tool: string, input: Record<string, any>, id?: string) {
  const aid = ask(sessionId, tool, { ...input, async: true }, false, (a) => {
    cards.delete(aid);
    if (tool === 'AskUserQuestion') {
      const said = a.decision === 'deny' ? [] : input.questions.map((q: any) => a.answers?.[q.question]?.trim() && `${q.question}\n${a.answers[q.question].trim()}`).filter(Boolean);
      if (said.length) sendPrompt(sessionId, said.join('\n\n'));
      return;
    }
    if (a.decision === 'deny') { if (a.message?.trim()) sendPrompt(sessionId, a.message.trim()); return; } // keep planning, with the user's notes
    const mode = a.mode && a.mode !== 'plan' ? a.mode : 'acceptEdits';
    sessions.update(sessionId, { permission_mode: mode });
    emit(sessionId, 'relay_settings', { permission_mode: mode });
    sendPrompt(sessionId, 'The plan is approved. Go ahead and implement it.');
  }, undefined, id);
  cards.set(aid, sessionId);
}
/** Something the user typed answers a waiting plan or question by moving on (a sub-session's report doesn't). */
export function dropCards(sessionId: string) {
  for (const [aid, sid] of cards) if (sid === sessionId) { cards.delete(aid); cancelAsk(aid); }
}

/** At startup: the cards still open when Relay stopped can be answered again (nothing in Codex waits on them). */
export function restoreCards() {
  const open = db.prepare(`SELECT e.session_id AS sid, e.json FROM sessions s JOIN events e ON e.session_id = s.id AND e.type = 'relay_approval'
    WHERE s.agent = 'codex' AND s.archived = 0 AND json_extract(e.json, '$.input.async') = 1 AND NOT EXISTS (SELECT 1 FROM events x WHERE x.session_id = s.id AND x.seq > e.seq
      AND (x.type = 'relay_rewind' OR (x.type = 'relay_prompt' AND COALESCE(json_extract(x.json, '$.from'), '') <> 'child') OR (x.type = 'relay_approval_result' AND json_extract(x.json, '$.id') = json_extract(e.json, '$.id'))))`).all() as { sid: string; json: string }[];
  for (const r of open) { const d = JSON.parse(r.json); card(r.sid, d.tool, d.input, d.id); }
}

/** Codex's reviewer can't be used: Auto asks the user from here on, until this thread is loaded again. */
function noReviewer(t: Thread, why: string) {
  t.noReviewer = true;
  emit(t.sessionId, 'relay_error', { message: `Codex's automatic review isn't available, so Auto asks you instead. ${why}` });
}
/** A review that broke (not one that judged: that names a risk) refuses the action. This turn asks the user too, and Codex is told to try again. */
async function reviewFailed(t: Thread, turnId: string, why: string) {
  noReviewer(t, why);
  try {
    await (await connect()).call('turn/settings/update', { threadId: t.threadId, turnId, approvalsReviewer: 'user' });
    if (t.turnId === turnId) await send(t.sessionId, 'Automatic approval review is unavailable, so approval requests now go to the user. Request the refused action again if it is still needed.', [], undefined, false);
  } catch { /* the turn ended, or an older Codex: the next turn asks */ }
}

export function onNotify(method: string, p: any) {
  if (quitting) return; // the next Relay tells the chat what became of the turn
  const t = p.threadId ? threads.get(p.threadId) : undefined;
  if (method === 'serverRequest/resolved') { const aid = asks.get(p.requestId); if (aid) { asks.delete(p.requestId); cancelAsk(aid); } return; }
  if (/^thread\/(started|status\/changed|closed|archived|unarchived|deleted)$/.test(method)) threadNews(method, p, t);
  const kid = kids.get(p.threadId);
  if (kid) return kidNotify(kid, method, p);
  if (!p.threadId || t) switch (method) {
    case 'warning': return warn(t?.sessionId, `Codex: ${p.message}`);
    case 'configWarning': return warn(undefined, `Codex: ${p.summary}${p.details ? ` (${p.details})` : ''}`);
    case 'mcpServer/startupStatus/updated':
      if (p.status === 'failed') warn(t?.sessionId, `Codex couldn't start its MCP server ${p.name}, so its tools are missing${p.error ? `: ${p.error}` : ''}`);
      return;
  }
  if (!t) return;
  // A review's items go by the id it was asked for as: here they're the turn's that runs (the one Stop has to name).
  if (t.turnId && p.turnId && p.turnId === t.root) p = { ...p, turnId: t.turnId };
  switch (method) {
    case 'thread/settings/updated': if (!p.threadSettings?.sandboxPolicy) return; t.own = { ...t.own, ...p.threadSettings }; return void showOwn(t);
    case 'thread/name/updated': return renamed(t.sessionId, p.threadName);
    case 'turn/started': {
      const next = t.next;
      t.next = undefined; t.mode = next?.mode ?? (t.own && sessions.get(t.sessionId)?.permission_mode); t.retrying = false;
      t.turnId = p.turn?.id; lastSeen.set(t.sessionId, p.turn?.id); t.root = p.turn?.rootTurnId; t.lastText = t.plan = undefined; t.usageAtStart = undefined;
      if (sessions.get(t.sessionId)?.status !== 'running') setStatus(t.sessionId, 'running'); // started from another client
      t.began?.();
      const goal = !next && loops.listOf(t.sessionId).find((l) => l.kind === 'goal' && l.state === 'working');
      t.foreign = !next && !goal;
      if (goal) note(t.sessionId, `Goes on with the goal: ${goal.text}`);
      // Stopped, or made stricter, between asking for the turn and its start: Codex had no turn to stop until now.
      const mode = sessions.get(t.sessionId)?.permission_mode;
      if (next && next.stops !== stopsOf(t.sessionId)) void stopTurn(t);
      else if (next?.mode && mode && stricter(next.mode, mode)) void tighten(t);
      return;
    }
    // Codex says so at every attempt: once is enough, until something gets through again.
    case 'error':
      if (p.willRetry && !t.retrying) { t.retrying = true; note(t.sessionId, `Codex is having trouble reaching its model and keeps trying${p.error?.additionalDetails ? `: ${String(p.error.additionalDetails).slice(0, 200)}` : ''}`); }
      return; // the last one ends the turn as failed, which says why
    case 'model/rerouted': return void note(t.sessionId, `Codex answers this turn with ${p.toModel} instead of ${p.fromModel}`);
    case 'item/started': return started(t, { ...p.item, turnId: p.turnId });
    case 'item/plan/delta':
    case 'item/agentMessage/delta': return partial(t.sessionId, { type: 'content_block_delta', delta: { type: 'text_delta', text: p.delta } });
    case 'item/commandExecution/outputDelta': return outputDelta(t, p.itemId, p.delta);
    case 'item/completed': t.retrying = false; return completed(t, { ...p.item, turnId: p.turnId });
    case 'item/autoApprovalReview/completed':
      if (!t.noReviewer && ['denied', 'timedOut'].includes(p.review?.status) && !p.review.riskLevel) void reviewFailed(t, p.turnId, p.review.rationale ?? '');
      return;
    case 'thread/tokenUsage/updated':
      t.usage = p.tokenUsage;
      // Totals are the thread's, and a rewind or a resume moves them: the turn counts from just before its first request.
      // ponytail: a turn picked up after a restart counts from there, not from its real start.
      if (t.turnId && (p.turnId ?? t.turnId) === t.turnId) t.usageAtStart ??= turnUsageBase(p.tokenUsage);
      return;
    case 'turn/plan/updated': // the whole list each time
      emit(t.sessionId, 'relay_plan', { steps: (p.plan ?? []).map((x: any) => ({ content: x.step, status: x.status === 'inProgress' ? 'in_progress' : x.status })), n: 0 });
      return;
    case 'thread/goal/updated': return loops.goal(t.sessionId, p.goal);
    case 'thread/goal/cleared': return loops.goal(t.sessionId, null);
    case 'turn/completed': return finish(t, p.turn ?? {});
  }
}

// ---------------------------------------------------------------- approvals
const decision = (a: Answer) => (a.decision === 'deny' ? 'decline' : a.always ? 'acceptForSession' : 'accept');

export function onRequest(rpc: Rpc, id: unknown, method: string, p: any) {
  const t = threads.get(p.threadId) ?? kids.get(p.threadId);
  // On the shared server a request goes to everyone on the thread, and the first answer counts: what isn't Relay's is left alone.
  if (!t) return shared ? undefined : rpc.reply(id, undefined, { code: -32601, message: 'Relay does not handle this request' });
  const go = (tool: string, input: unknown, canAlways: boolean, answer: (a: Answer) => unknown, reason?: string) =>
    asks.set(id, ask(t.sessionId, tool, input as Record<string, unknown>, canAlways, (a) => {
      asks.delete(id);
      rpc.reply(id, answer(a));
      // Codex's decline carries no text: the reason the user typed goes in as a message to the running turn.
      if (a.decision === 'deny' && a.message?.trim() && tool !== 'AskUserQuestion') void send(t.sessionId, `I declined ${t.agent ? 'what the sub-agent asked for' : 'that'}. ${a.message.trim()}`, [], undefined, false);
    }, [t.agent && 'Asked by a sub-agent', reason].filter(Boolean).join(' · ') || undefined));
  switch (method) {
    case 'item/commandExecution/requestApproval':
      return go('Bash', { command: unwrapShell(p.command ?? ''), ...(p.reason ? { description: p.reason } : {}) }, true, (a) => ({ decision: decision(a) }));
    case 'item/fileChange/requestApproval': {
      const card = patchCard(t.items.get(p.itemId)?.changes ?? []);
      const why = [card.reason, p.reason, p.grantRoot && `It also asks to write anywhere under ${p.grantRoot} for the rest of the session.`].filter(Boolean).join(' · ');
      return go(card.name, card.input, true, (a) => ({ decision: decision(a) }), why || undefined);
    }
    case 'item/tool/requestUserInput': {
      const qs: any[] = p.questions ?? [];
      return go('AskUserQuestion', { questions: qs.map((q) => ({ question: q.question, header: q.header, multiSelect: false, options: q.options ?? [] })) }, false,
        (a) => ({ answers: Object.fromEntries(qs.map((q) => [q.id, { answers: a.decision === 'deny' || !a.answers?.[q.question] ? [] : [a.answers[q.question]] }])) }));
    }
    case 'item/permissions/requestApproval': {
      // Grant exactly what was asked (for this turn, or the session with "always"); deny = grant nothing.
      const want = p.permissions ?? {};
      const granted = Object.fromEntries(Object.entries(want).filter(([, v]) => v != null));
      return go('Permissions', { ...(p.reason ? { reason: p.reason } : {}), ...granted }, true,
        (a) => ({ permissions: a.decision === 'deny' ? {} : granted, scope: a.always ? 'session' : 'turn' }));
    }
    case 'item/tool/call':
      // Relay's own tools (start_session, message_session, read_session), run for this session.
      return void relayTool(t.sessionId, p.tool, p.arguments).catch((e) => ({ text: String((e as Error)?.message ?? e), isError: true }))
        .then((r) => rpc.reply(id, { contentItems: [{ type: 'inputText', text: r.text }], success: !r.isError }));
    case 'mcpServer/elicitation/request': {
      // Codex asks this way whether an MCP tool may run (an empty form, the call in _meta): an approval like any other.
      const m = p._meta;
      if (m?.codex_approval_kind === 'mcp_tool_call' && m.tool_name && !Object.keys(p.requestedSchema?.properties ?? {}).length)
        return go(`mcp__${p.serverName}__${m.tool_name}`, m.tool_params ?? {}, [m.persist].flat().includes('session'),
          (a) => (a.decision === 'deny' ? { action: 'decline', content: null, _meta: null } : { action: 'accept', content: {}, _meta: a.always ? { persist: 'session' } : null }));
      return askInput(t.sessionId, { ...p, message: [t.agent && 'Asked by a sub-agent', p.message].filter(Boolean).join(' · ') },
        (r) => { asks.delete(id); rpc.reply(id, { action: r.action, content: r.content ?? null, _meta: null }); }, (card) => asks.set(id, card));
    }
    default:
      if (openOn.has(p.threadId)) return; // the terminal or desktop app answers it
      emit(t.sessionId, 'relay_error', { message: `Codex asked for something Relay can't handle yet (${method}); it was refused.` });
      return rpc.reply(id, undefined, { code: -32601, message: `Relay does not handle ${method}` });
  }
}

/** The connection dropped (Codex exited): running turns end, waiting approvals expire. */
function lost() {
  if (quitting) return;
  for (const aid of asks.values()) cancelAsk(aid);
  asks.clear();
  const all = [...threads.values()];
  threads.clear();
  kids.clear();
  working.clear();
  const why = Date.now() - stderrAt < 2000 ? lastWords(stderrTail) : '';
  for (const t of all) {
    t.began?.();
    const turn_id = t.turnId;
    if (!turn_id && !tasksOf(t.sessionId).some(runs)) continue;
    t.turnId = undefined;
    // Only the connection broke and Codex is still there: its turn goes on, so Relay must keep following it.
    void inLine(t.sessionId, async () => {
      await sleep(500);
      // The shared server stops for its own updates, and is back in a moment.
      for (let i = 0; shared && i < 20 && !(await there(SHARED)); i++) await sleep(500);
      if (turn_id && !(await answers() && await follow(t.sessionId))) {
        emit(t.sessionId, 'relay_error', { message: shared ? "Codex's server on your computer stopped or updated itself, which ended this turn. Send a message to carry on." : `Codex stopped. ${why}`.trim(), turn_id });
        turnEnded(t.sessionId, t.lastText, true);
      }
      await regain(t.sessionId);
    });
  }
}

// ---------------------------------------------------------------- sessions started outside Relay (terminal, desktop app, IDE)
/** Nothing to list where Codex never ran, so it isn't started for it either. */
const everRan = () => existsSync(join(CODEX_HOME, 'sessions'));

/** Where a thread was started, as a label and in a sentence. */
const NAMES: [RegExp, string, string][] = [[/desktop/i, 'Desktop app', 'desktop app'], [/vscode/i, 'VS Code', 'editor'], [/tui|cli/i, 'Terminal', 'terminal']];
// On the shared server the originator is whoever connected to it first, so that's Relay for terminals too.
const nameOf = (t: any) => NAMES.find(([re]) => re.test(t.originator === 'relay' ? 'tui' : t.originator ?? String(t.source))) ?? [/./, 'Other app', 'other app'];

/** Another process has the thread open. Codex holds a lock file for it (seen in 0.179; an older one without says so on resume),
 *  which a crash leaves behind: only the lock itself counts, where the system lists those (Linux). */
function openIn(t: any): string | null {
  if (t.status?.type !== 'notLoaded') return null; // Relay's own Codex has it
  try {
    const { ino } = statSync(join(CODEX_HOME, 'thread-writer-locks', `${t.id}.lock`));
    let locks = '';
    try { locks = readFileSync('/proc/locks', 'utf8'); } catch { /* not Linux */ }
    return !locks || locks.includes(`:${ino} `) ? nameOf(t)[2] + (shared && nameOf(t)[2] === 'terminal' ? ', which runs it apart from the others (started with -c or --no-daemon)' : '') : null;
  } catch { return null; }
}

/** Not one Relay started, a sub-agent's or a throwaway, and in a folder Relay may work in. */
const ours = (t: any) => !t.ephemeral && !t.parentThreadId && !t.source?.subAgent && t.threadSource !== 'relay' && (t.originator !== 'relay' || t.threadSource === 'user') && !!insideRoot(t.cwd ?? '');
const titleOf = (t: any) => String(t.name || t.preview || 'Codex session').replace(/\s+/g, ' ').trim().slice(0, 80);

async function look(q: string, inRelay: Set<string>, limit: number) {
  const rpc = await connect();
  const needle = q.trim().toLowerCase();
  // Codex's text search leaves titles and folders out, so those are matched here. Without sourceKinds both give the
  // interactive sessions only, as Codex's own list does: no `codex exec` runs, no sub-agents.
  const hits = new Map<string, { t: any; snippet: string | null }>();
  const said = needle ? rpc.call('thread/search', { searchTerm: q.trim(), sortKey: 'updated_at', limit: 100 }).then((r) => r.data ?? [], () => []) : [];
  let cursor: string | null = null;
  // ponytail: titles and folders of the newest 1000 only
  for (let i = 0; i < 10 && hits.size < limit; i++) {
    const page: any = await rpc.call('thread/list', { cursor, limit: 100, sortKey: 'updated_at' });
    for (const t of page.data ?? []) if (!inRelay.has(t.id) && ours(t) && (!needle || `${titleOf(t)}\n${t.cwd}`.toLowerCase().includes(needle))) hits.set(t.id, { t, snippet: null });
    if (!(cursor = page.nextCursor ?? null)) break;
  }
  for (const { thread: t, snippet } of await said) {
    if (inRelay.has(t.id) || !ours(t) || /<environment_context>/.test(snippet)) continue; // what Codex told the model about the computer, not what was said
    hits.set(t.id, { t, snippet: String(snippet).replace(/\s+/g, ' ').trim() });
  }
  return [...hits.values()].map(({ t, snippet }) => ({ id: String(t.id), agent: 'codex' as const, title: titleOf(t), cwd: String(t.cwd), source: `Codex · ${nameOf(t)[1]}`,
    updated_at: t.updatedAt * 1000, snippet, open_in: openIn(t) })).sort((a, b) => b.updated_at - a.updated_at).slice(0, limit);
}
let late: Promise<unknown> | undefined;
/** Codex's own sessions, in the shape of terminal.ts outsideSessions. Never throws, and never holds Claude Code's up for long:
 *  a Codex that's slow is left out until it has answered. */
export async function outsideThreads(q: string, inRelay: Set<string>, limit = 60, wait = 3000): Promise<Awaited<ReturnType<typeof look>>> {
  if (late || !everRan()) return [];
  const p = look(q, inRelay, limit).catch((e) => { console.error('codex sessions:', (e as Error).message); return []; });
  const r = await Promise.race([p, sleep(wait, null, { ref: false })]);
  if (!r) { late = p; void p.then(() => { late = undefined; }); }
  return r ?? [];
}

const importing = new Map<string, Promise<Session | null>>();
/** The Relay session for a Codex thread from outside, made the first time. copy: a fork of it, which works while it's open
 *  elsewhere and leaves it as it is. null = no such session. */
export function bringIn(threadId: string, copy = false): Promise<Session | null> {
  const have = sessions.bySdk(threadId);
  if (have) return Promise.resolve(have);
  if (deleted.has(threadId) || !everRan()) return Promise.resolve(null);
  const key = `${threadId}:${copy}`;
  let p = importing.get(key);
  if (!p) importing.set(key, (p = take(threadId, copy).finally(() => importing.delete(key))));
  return p;
}
async function take(threadId: string, copy: boolean): Promise<Session | null> {
  const rpc = await connect();
  const t = await rpc.call('thread/read', { threadId }).then((r) => r.thread, () => null);
  if (!t || !ours(t)) return null;
  let id = threadId, r: any;
  if (copy) id = (r = await rpc.call('thread/fork', { threadId, threadSource: 'relay', config: TODO, excludeTurns: true })).thread.id;
  // First, so that nobody else writes to it from here on. One that's loaded here already is resumed by load(), once its
  // session exists: a turn may be running, whose approvals need one.
  else if (t.status?.type === 'notLoaded') r = await resume(rpc, threadId);
  // Its own settings. Until they're known: the strictest that can work, which load() replaces.
  const own = r && ownOf(r), list = await modelList().catch(() => []), v = own ? viewOf(own, list) : { model: String(t.model ?? ''), permission_mode: 'default', effort: null, speed: null };
  if (own && retired(own, list)) { v.model = list.find((m) => m.isDefault)?.value ?? v.model; v.effort = null; }
  try {
    const turns: any[] = [];
    let cursor: string | null = null;
    do {
      const page: any = await rpc.call('thread/turns/list', { threadId: id, cursor, limit: 50, sortDirection: 'asc', itemsView: 'full' });
      turns.push(...(page.data ?? []));
      cursor = page.nextCursor ?? null;
    } while (cursor);
    const rid = randomUUID();
    sessions.create({ id: rid, ...v, cwd: String(t.cwd), agent: 'codex', title: titleOf(t), compact_window: null });
    sessions.update(rid, { sdk_session_id: id });
    writeHistory(rid, id, turns);
    fresh.add(rid);
    void (turns.at(-1)?.status === 'inProgress' ? pickUp(rid) : load(rpc, sessions.get(rid)!)).catch(() => {}).finally(() => fresh.delete(rid)); // the next message tries again, and says why
    return sessions.get(rid)!;
  } catch (e) {
    void rpc.call(copy ? 'thread/delete' : 'thread/unsubscribe', { threadId: id }).catch(() => {});
    throw e;
  }
}

// ---------------------------------------------------------------- sessions open in a terminal or the desktop app
// Codex's shared server doesn't say who has a thread open, and Relay following one keeps it loaded. So Relay looks which
// Codex terminals run, and goes by which thread was used from outside Relay as one started, or since.
const openOn = new Map<string, 'terminal' | 'desktop'>(); // threads open on the computer, and in what
const touched = new Map<string, number>();        // threadId -> when it was last used from outside Relay, among those loaded
const deleted = new Set<string>();                // deleted in Relay: not brought in again while Codex lets go of them
const touch = (threadId: string) => { touched.set(threadId, Date.now()); lookSoon(); };

/** For the apps, in the shape of bridge.ts bridgeInfo: they draw both agents' the same. */
export const terminalInfo = (s: Session) => {
  const surface = s.agent === 'codex' && s.sdk_session_id ? openOn.get(s.sdk_session_id) : undefined;
  if (!surface) return null;
  const t = threads.get(s.sdk_session_id!), running = !!t?.turnId;
  return { surface, running, ...(running && { by: t!.foreign ? 'computer' as const : 'phone' as const }), away: false };
};
/** Relay's own socket, which a terminal has to be pointed at to join a session; null = plain `codex` does. */
export const ownSocket = () => (conn ? (shared ? null : SOCKET) : likelyShared ? null : SOCKET);
let likelyShared = false;

type Tui = { pid: string; cwd: string; args: string[]; since: number; desktop?: boolean };
/** The Codex terminals on this computer that use the shared server, and the desktop app's connections to it from another
 *  computer (`codex app-server proxy`, over SSH). */
async function tuis(): Promise<Tui[]> {
  const { stdout } = await exec('ps', ['-axo', 'pid=,lstart=,tty=,args='], { env: { ...process.env, LC_ALL: 'C' }, maxBuffer: 20e6 });
  const linux = process.platform === 'linux', out: Tui[] = [];
  for (const line of stdout.split('\n')) {
    const m = /^\s*(\d+)\s+(\w+ \w+ +\d+ [\d:]+ \d+)\s+(\S+)\s+(\S*\bcodex(?:\s.*)?)$/.exec(line);
    const desktop = !!m && /\sapp-server\s+proxy(\s|$)/.test(m[4]);
    if (!m || (!desktop && /^[?]+$/.test(m[3])) || !/(^|\/)codex$/.test(m[4].split(/\s/)[0])) continue;
    const pid = m[1];
    try {
      let args = m[4].split(/\s+/).slice(1), cwd: string;
      if (linux) {
        args = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').slice(1, -1);
        const home = /(?:^|\0)CODEX_HOME=([^\0]+)/.exec(readFileSync(`/proc/${pid}/environ`, 'utf8'))?.[1] ?? join(homedir(), '.codex');
        if (realpathSync(home) !== realpathSync(CODEX_HOME)) continue;
        cwd = readlinkSync(`/proc/${pid}/cwd`);
      } else cwd = desktop ? '' : /^n(.+)$/m.exec((await exec('lsof', ['-a', '-p', pid, '-d', 'cwd', '-Fn'])).stdout)?.[1] ?? '';
      if (desktop) {
        const sock = /--sock[= ](\S+)/.exec(args.join(' '))?.[1];
        if (!sock || sock === SHARED) out.push({ pid, cwd, args, since: Date.parse(m[2]) - 2000, desktop });
        continue;
      }
      if (args.some((a) => /^(-c|--config|--config=.*|-c.+=.*|--no-daemon|--remote|--remote=.*|app-server|exec|e|mcp-server)$/.test(a))) continue;
      const at = args.findIndex((a) => a === '-C' || a === '--cd');
      if (at >= 0 && args[at + 1]) cwd = resolve(cwd, args[at + 1]);
      out.push({ pid, cwd, args, since: Date.parse(m[2]) - 2000 }); // whole seconds, on both sides
    } catch { /* it just closed */ }
  }
  return out;
}
const has = new Map<string, string>();  // terminal -> the thread it has open, as far as Relay can tell
const seen = new Map<string, number>(); // threadId -> its last use when Relay last looked
/** Which of the loaded threads those have open. at: when it was last used from outside Relay. desktop: the desktop app is
 *  connected too, and what a terminal isn't known to have may be its: then a terminal keeps what it has. */
// ponytail: of two terminals in one folder, the one that moves on to another session is a guess, until the other is typed in.
export function opened(terminals: Tui[], loaded: { id: string; cwd: string; at: number }[], desktop = false): Set<string> {
  const at = new Map(loaded.map((t) => [t.id, t.at])), last = (p: Tui) => at.get(has.get(p.pid)!) ?? 0;
  for (const [pid, id] of has) if (!at.has(id) || !terminals.some((p) => p.pid === pid)) { has.delete(pid); seen.set(id, at.get(id) ?? 0); } // its last use was that terminal's
  const free = (t: { id: string }) => ![...has.values()].includes(t.id);
  const recent = [...loaded].sort((a, b) => b.at - a.at);
  const none = terminals.filter((p) => !has.has(p.pid)), byId = (p: Tui) => p.args.find((a) => /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(a));
  for (const p of none) { const id = byId(p); if (id && at.has(id)) has.set(p.pid, id); }
  for (const p of none) if (!byId(p)) {
    const mine = recent.filter((t) => t.at >= p.since && free(t)); // else nothing yet, or a session from another folder
    const t = mine.find((x) => x.cwd === p.cwd) ?? (desktop ? undefined : mine[0]);
    if (t) has.set(p.pid, t.id);
  }
  // Used since the last look, by none of those: a terminal went on to it (/new, /resume).
  if (!desktop) for (const t of recent) if (t.at > (seen.get(t.id) ?? 0) && free(t)) {
    const p = terminals.filter((x) => has.has(x.pid) && x.since <= t.at && last(x) < t.at).sort((a, b) => +(b.cwd === t.cwd) - +(a.cwd === t.cwd) || last(a) - last(b))[0];
    if (p) has.set(p.pid, t.id);
  }
  seen.clear();
  for (const t of loaded) seen.set(t.id, t.at);
  return new Set(has.values());
}

const typed = new Map<string, number>(); // threadId -> its last use while a terminal had it open
/** Which of the loaded threads the desktop app has open: used since it connected, and not by a terminal. */
// ponytail: Codex doesn't say who uses a thread, so one a terminal goes on to (/new) meanwhile is labelled the desktop app's.
export function onDesktop(since: number, terminal: Set<string>, loaded: { id: string; at: number }[]): string[] {
  for (const id of typed.keys()) if (!loaded.some((t) => t.id === id)) typed.delete(id);
  for (const t of loaded) if (terminal.has(t.id)) typed.set(t.id, t.at);
  return loaded.filter((t) => t.at >= since && t.at > (typed.get(t.id) ?? 0)).map((t) => t.id);
}

let looking: Promise<void> | undefined, soon: NodeJS.Timeout | undefined;
const lookSoon = () => { if (shared && conn) soon ??= setTimeout(() => { soon = undefined; void lookAround(); }, 300).unref(); };
const lookAround = () => (looking ??= lookNow().catch((e) => { if (!quitting) console.error('codex terminals:', (e as Error).message); }).finally(() => { looking = undefined; }));
/** Brings in what terminals and the desktop app have open, and follows every loaded thread Relay has a chat for. */
async function lookNow() {
  if (quitting) return;
  if (!conn || !shared) {
    if (!(await there(SHARED))) { openOn.clear(); return; } // else one that a terminal started
    if (await whyNotShared()) return;
    if (conn) { // Relay runs its own: over to the shared one once nothing goes on in it
      if (!child || loading.size || working.size || [...threads.values(), ...kids.values()].some((t) => t.turnId || t.next)) return;
      const over = closed;
      child.kill();
      await over;
    }
  }
  const rpc = await connect();
  if (!shared) return;
  const [terminals, ids] = await Promise.all([tuis(), loadedIds(rpc)]);
  for (const id of touched.keys()) if (!ids.includes(id)) touched.delete(id);
  const read = (await Promise.all(ids.filter((id) => !kids.has(id) && !deleted.has(id)).map((threadId) => rpc.call('thread/read', { threadId }).then((r) => r.thread, () => null)))).filter((t) => t && !t.ephemeral && !t.parentThreadId && !t.source?.subAgent);
  // Not heard of yet (Relay just started): as of its last use. One Relay made counts only once it's used from outside.
  for (const t of read) if (!touched.has(t.id)) touched.set(t.id, ours(t) ? t.updatedAt * 1000 : 0);
  const used = read.map((t) => ({ id: t.id, cwd: t.cwd, at: touched.get(t.id)! })), apps = terminals.filter((p) => p.desktop);
  const open = opened(terminals.filter((p) => !p.desktop), used, apps.length > 0);
  const desktop = onDesktop(Math.min(...apps.map((p) => p.since)), open, used); // none: Infinity
  openOn.clear();
  for (const id of desktop) openOn.set(id, 'desktop');
  for (const id of open) openOn.set(id, 'terminal');
  for (const t of read) {
    const s = sessions.bySdk(t.id);
    // One nobody has said anything in yet isn't a session, and Codex has nothing of it to load.
    if (!s) { if (openOn.has(t.id) && ours(t) && (t.preview || t.status?.type === 'active')) await bringIn(t.id).catch(() => {}); }
    else if (!s.archived && !threads.has(t.id) && !loading.has(s.id)) await pickUp(s.id);
  }
}
export function watchTerminals() {
  void whyNotShared().then((why) => {
    likelyShared = !why;
    void lookAround();
    if (UNIX && process.env.RELAY_CODEX_SHARED !== '0') setInterval(() => void lookAround(), 4000).unref();
  });
}

/** What happens to threads, told to everyone on the server whether they follow them or not. */
function threadNews(method: string, p: any, t: Thread | undefined) {
  const id: string = p.threadId ?? p.thread?.id;
  if (!shared || !id || kids.has(id)) return;
  const s = sessions.bySdk(id), gone = method === 'thread/closed' || method === 'thread/deleted' || p.status?.type === 'notLoaded';
  if (gone && t) { // unloaded: nothing more is heard of it until it's loaded again
    if (t.turnId) finish(t, { id: t.turnId, status: 'interrupted' });
    threads.delete(id);
  }
  if (method === 'thread/deleted' && s && !deleted.has(id)) note(s.id, 'This conversation was deleted in Codex on your computer. What was said stays here, but it can\'t go on');
  if (s && method === 'thread/archived') sessions.mirror(s.id, true);
  if (s && method === 'thread/unarchived') sessions.mirror(s.id, false);
  if (p.thread?.threadSource === 'relay') touched.set(id, 0); // Relay's own new one
  if (!t && !gone && touched.get(id) !== 0 && !(s && loading.has(s.id)) && method !== 'thread/archived' && ![...importing.keys()].some((k) => k.startsWith(id))) touch(id); else lookSoon();
}

/** What was said before Relay had the thread, as its events. A turn still running: only its prompts, the rest is pickUp's. */
export function writeHistory(sessionId: string, threadId: string, turns: any[]) {
  for (const turn of turns) {
    const t: Thread = { sessionId, threadId, mine: new Set(), items: new Map(), used: new Set(), toldNoNetwork: true };
    const runs = turn.status === 'inProgress';
    for (const item of turn.items ?? []) {
      if (runs && item.type !== 'userMessage') continue;
      // A sub-agent's row: nothing more comes from its thread, so it's done.
      if ((item.type === 'collabAgentToolCall' && item.tool === 'spawnAgent') || item.type === 'subAgentActivity') {
        use(t, item);
        if (t.used.has(item.id)) toolResult(t, item.id, Object.values<any>(item.agentsStates ?? {}).map((x) => x?.message ?? '').join('\n'), item.status === 'failed');
      } else completed(t, { ...item, questions: null }); // a question from back then isn't waiting for an answer
    }
    if (runs) continue;
    if (turn.status === 'failed') emit(sessionId, 'relay_error', { message: turn.error?.message ?? 'Codex turn failed', turn_id: turn.id });
    emit(sessionId, 'result', { type: 'result', session_id: threadId, turn_id: turn.id, subtype: turn.status === 'interrupted' ? 'error_during_execution' : 'success', is_error: false,
      result: t.lastText ?? '', ...(turn.durationMs != null ? { duration_ms: turn.durationMs } : {}) });
  }
}
