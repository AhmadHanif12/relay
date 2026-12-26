// Codex sessions: one `codex app-server` per machine, spoken to over its JSON-RPC WebSocket.
// Codex's thread items are written into the session log in the same shapes Claude Code produces
// (assistant text, tool_use / tool_result, result), so the apps draw both agents with one reducer.
// Linux/macOS: the server listens on a unix socket only this user can open (Codex keeps it in a 0700 dir),
// so a laptop can attach to the same live threads over SSH:
//   ssh -N -L /tmp/relay-codex.sock:<relay data dir>/codex.sock <this machine>
//   codex --remote unix:///tmp/relay-codex.sock
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import WebSocket from 'ws';
import type { Command } from './commands.js';
import { db, sessions, dir as dataDir, uploadPath, type Session } from './db.js';
import { emit, partial, setStatus, turnEnded, ask, cancelAsk, sendPrompt, relayTool, codexTools, RELAY_INSTRUCTIONS, type Image, type Answer } from './runner.js';

const BIN = process.env.CODEX_BIN ?? 'codex';
const UNIX = process.platform !== 'win32';
export const SOCKET = join(dataDir, 'codex.sock');
const PORT = Number(process.env.RELAY_CODEX_PORT) || 8790;
const TOKEN_FILE = join(dataDir, 'codex.token');
// ponytail: Windows gets loopback TCP + a token, as Relay itself does there; another local account could squat the port first.
const LISTEN = UNIX ? ['--listen', `unix://${SOCKET}`] : ['--listen', `ws://127.0.0.1:${PORT}`, '--ws-auth', 'capability-token', '--ws-token-file', TOKEN_FILE];

// Relay's permission modes as Codex sandbox + approval policy. Sent with every turn, so a mode change applies to the next one.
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

// ---------------------------------------------------------------- connection
export type Rpc = { call: (method: string, params?: unknown) => Promise<any>; reply: (id: unknown, result?: unknown, error?: { code: number; message: string }) => void };
let conn: Promise<Rpc> | undefined;
let child: ChildProcess | undefined;
let stderrTail = '';

/** Windows only: the token a client needs for the loopback port. Created once, readable only by this user. */
function token(): string {
  if (!existsSync(TOKEN_FILE)) writeFileSync(TOKEN_FILE, randomBytes(24).toString('hex'), { mode: 0o600 });
  return readFileSync(TOKEN_FILE, 'utf8').trim();
}

const dial = () => new Promise<WebSocket | null>((res) => {
  const ws = UNIX ? new WebSocket(`ws+unix://${SOCKET}:/`) : new WebSocket(`ws://127.0.0.1:${PORT}`, { headers: { Authorization: `Bearer ${token()}` } });
  ws.once('open', () => res(ws));
  ws.once('error', () => res(null));
});
const connect = () => (conn ??= open().catch((e) => { conn = undefined; throw e; }));

async function open(): Promise<Rpc> {
  // On a unix socket, a server that answers is this user's own (left by a dev run or a restart): reuse it.
  let ws = UNIX ? await dial() : null;
  if (!ws) {
    if (UNIX) rmSync(SOCKET, { force: true });
    if (!UNIX) token();
    stderrTail = '';
    let missing = false;
    const p = spawn(BIN, ['app-server', ...LISTEN], { stdio: ['ignore', 'ignore', 'pipe'] });
    child = p;
    p.stderr!.on('data', (d) => { stderrTail = (stderrTail + d).slice(-2000); });
    // Not installed / not on PATH: fail now, not after the 15 s start-up wait.
    p.once('error', (e: NodeJS.ErrnoException) => { stderrTail += String(e); if (child === p) child = undefined; if (e.code === 'ENOENT') missing = true; });
    p.once('exit', () => { if (child === p) child = undefined; });
    for (let i = 0; i < 60 && !ws && child === p; i++) { await new Promise((r) => setTimeout(r, 250)); ws = await dial(); }
    if (missing) throw new Error(`Codex isn't installed on this computer (Relay looked for "${BIN}" on its PATH). Install it with npm install -g @openai/codex, run codex login, then try again.`);
    if (!ws) { p.kill(); throw new Error(`Codex didn't start (${BIN} app-server). ${stderrTail.trim().split('\n').pop() ?? ''}`.trim()); }
  }
  const sock = ws;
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
      return m.error ? w?.rej(new Error(m.error.message ?? 'Codex error')) : w?.res(m.result);
    }
    if (m.id !== undefined) return onRequest(rpc, m.id, m.method, m.params ?? {});
    onNotify(m.method, m.params ?? {});
  });
  sock.on('close', () => {
    conn = undefined;
    for (const w of waiting.values()) w.rej(new Error('Codex connection closed'));
    waiting.clear();
    lost();
  });
  await rpc.call('initialize', { clientInfo: { name: 'relay', title: 'Relay', version: '1' }, capabilities: { experimentalApi: true, requestAttestation: false } });
  sock.send(JSON.stringify({ method: 'initialized' }));
  return rpc;
}

// ---------------------------------------------------------------- threads
type Thread = { sessionId: string; threadId: string; turnId?: string; lastText?: string; usage?: any; usageAtStart?: any; mine: Set<string>; items: Map<string, any>; used: Set<string>;
  effort?: string | null; plan?: string; noReviewer?: boolean; toldNoNetwork?: boolean };
const threads = new Map<string, Thread>();          // threadId -> loaded thread
const loading = new Map<string, Promise<Thread>>();  // sessionId -> thread being started/resumed
const asks = new Map<unknown, string>();             // JSON-RPC request id -> Relay approval id
const cards = new Map<string, string>();             // Relay approval id -> sessionId: cards answered with a message (a plan, an async question)

const threadOf = (sessionId: string) => { const t = sessions.get(sessionId)?.sdk_session_id; return t ? threads.get(t) : undefined; };
export const isLive = (sessionId: string) => !!threadOf(sessionId);

function load(rpc: Rpc, s: Session): Promise<Thread> {
  const have = threadOf(s.id);
  if (have) return Promise.resolve(have);
  let p = loading.get(s.id);
  if (!p) {
    const { sandbox, approvalPolicy } = policy(s.permission_mode);
    // The user reviews until a turn says otherwise (send): it states the mode's reviewer, and can fall back if that's refused.
    const base = { cwd: s.cwd, model: s.model, sandbox, approvalPolicy, approvalsReviewer: 'user' };
    p = (s.sdk_session_id
      ? rpc.call('thread/resume', { threadId: s.sdk_session_id, ...base, excludeTurns: true })
      // ponytail: dynamic tools are set at thread/start only (resume has no field for them); threads made before this keep none.
      : rpc.call('thread/start', { ...base, serviceName: 'relay', dynamicTools: codexTools(), developerInstructions: RELAY_INSTRUCTIONS })
    ).then((r) => {
      if (!s.sdk_session_id) sessions.update(s.id, { sdk_session_id: r.thread.id });
      return Object.assign(track(s.id, r.thread.id), { effort: r.reasoningEffort });
    }).finally(() => loading.delete(s.id));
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

/** Runs a prompt: a new turn, or steered into the running one. Failures land in the chat, never thrown. */
export async function send(sessionId: string, text: string, images: Image[], clientUserMessageId: string = randomUUID()) {
  dropCards(sessionId); // a new message answers a waiting plan or question by moving on
  try {
    const s = sessions.get(sessionId);
    if (!s) return;
    const rpc = await connect();
    const t = await load(rpc, s);
    // The apps' "Compact conversation" sends /compact, a Claude Code command; Codex has its own call.
    if (text.trim() === '/compact' && !images.length && !t.turnId) { await rpc.call('thread/compact/start', { threadId: t.threadId }); return; }
    // A /skill named anywhere in the message goes along as a skill input, as Codex's own $skill does.
    const named = new Set([...text.matchAll(/(?:^|\s)\/([\w.:-]+)(?=\s|$)/g)].map((m) => m[1]));
    const picked = named.size ? (await skillsIn(rpc, s.cwd).catch(() => [])).filter((k) => named.has(k.name)) : [];
    const input = [
      ...images.map((i) => ({ type: 'localImage', path: uploadPath(i) })),
      ...(text ? [{ type: 'text', text, text_elements: [] }] : []),
      ...picked.map((k) => ({ type: 'skill', name: k.name, path: k.path })),
    ];
    t.mine.add(clientUserMessageId);
    if (t.turnId) {
      try { await rpc.call('turn/steer', { threadId: t.threadId, input, expectedTurnId: t.turnId, clientUserMessageId }); return; }
      catch { /* the turn ended meanwhile: start a new one */ }
    }
    const { sandboxPolicy, approvalPolicy, approvalsReviewer } = policy(s.permission_mode);
    // Codex's own plan mode gives a real plan item and blocking questions. It sticks to the thread, so every turn says which
    // mode it is; its settings win over model and effort (null there would drop the effort set in the user's Codex config).
    const collaborationMode = { mode: s.permission_mode === 'plan' ? 'plan' : 'default', settings: { model: s.model, reasoning_effort: s.effort ?? t.effort ?? null, developer_instructions: null } };
    const start = () => rpc.call('turn/start', { threadId: t.threadId, input, clientUserMessageId, model: s.model, approvalPolicy, sandboxPolicy, collaborationMode,
      approvalsReviewer: t.noReviewer ? 'user' : approvalsReviewer, ...(s.effort ? { effort: s.effort } : {}) });
    const r = await start().catch((e: Error) => {
      if (approvalsReviewer === 'user' || t.noReviewer || !/review/i.test(e.message)) throw e;
      noReviewer(t, e.message); // not allowed for this account, or a Codex without it
      return start();
    });
    t.turnId ??= r.turn?.id;
  } catch (e) {
    emit(sessionId, 'relay_error', { message: (e as Error).message });
    setStatus(sessionId, 'idle');
  }
}

export async function interrupt(sessionId: string) {
  const t = threadOf(sessionId);
  if (t?.turnId) await (await connect()).call('turn/interrupt', { threadId: t.threadId, turnId: t.turnId }).catch(() => {});
}

/** Deletes the Codex thread for good (best effort: a missing Codex install or thread is fine). */
export async function remove(s: Session) {
  if (!s.sdk_session_id) return;
  threads.delete(s.sdk_session_id);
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

/** The / menu for a Codex session in `cwd`: its skills (user, repo, system), and /compact (Relay maps it onto Codex's). */
export async function commands(cwd: string): Promise<Command[]> {
  const list = (await skillsIn(await connect(), cwd)).map((k) => ({ name: k.name, description: k.interface?.shortDescription ?? k.shortDescription ?? k.description, argumentHint: '', builtin: false }));
  return [...list.sort((a, b) => a.name.localeCompare(b.name)), { name: 'compact', description: 'Summarize the conversation so far to free up context', argumentHint: '', builtin: true }];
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

export type CodexModel = { value: string; displayName: string; description: string; efforts: string[]; isDefault: boolean };
let models: Promise<CodexModel[]> | undefined;
/** Models this Codex login can use. Cached for the life of the server. */
export function modelList(): Promise<CodexModel[]> {
  models ??= connect().then((rpc) => rpc.call('model/list', {})).then((r) => (r.data ?? []).filter((m: any) => !m.hidden).map((m: any) => ({
    value: m.id, displayName: m.displayName, description: m.description, isDefault: !!m.isDefault,
    efforts: (m.supportedReasoningEfforts ?? []).map((e: any) => e.reasoningEffort),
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

// ---------------------------------------------------------------- Codex -> Relay events
const assistant = (t: Thread, content: unknown[]) =>
  emit(t.sessionId, 'assistant', { type: 'assistant', session_id: t.threadId, parent_tool_use_id: null, message: { role: 'assistant', model: sessions.get(t.sessionId)?.model, content } });
const toolResult = (t: Thread, id: string, content: string, isError: boolean) =>
  emit(t.sessionId, 'user', { type: 'user', session_id: t.threadId, parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, is_error: isError }] } });

/** A unified diff as the old/new pair the apps' Edit view draws: removed lines, then added lines. */
export function patchInput(changes: { path: string; diff: string; kind?: { type: string } }[]) {
  const pick = (sign: string) => changes.map((c) => c.diff.split('\n').filter((l) => l.startsWith(sign) && !l.startsWith(sign.repeat(3))).map((l) => l.slice(1)).join('\n')).join('\n');
  return { file_path: changes.map((c) => c.path).join(', '), old_string: pick('-'), new_string: pick('+') };
}

/** tool_use blocks for a Codex item, once per item. */
function use(t: Thread, item: any) {
  if (t.used.has(item.id)) return;
  const block = (id: string, name: string, input: unknown) => ({ type: 'tool_use', id, name, input });
  let blocks: unknown[] = [];
  if (item.type === 'commandExecution') blocks = [block(item.id, 'Bash', { command: item.command })];
  else if (item.type === 'fileChange') blocks = (item.changes ?? []).map((c: any, i: number) => block(`${item.id}:${i}`, c.kind?.type === 'add' ? 'Write' : 'Edit',
    c.kind?.type === 'add' ? { file_path: c.path, content: patchInput([c]).new_string } : patchInput([c])));
  else if (item.type === 'mcpToolCall') blocks = [block(item.id, `mcp__${item.server}__${item.tool}`, item.arguments ?? {})];
  else if (item.type === 'webSearch') blocks = [block(item.id, 'WebSearch', { query: item.query })];
  else if (item.type === 'dynamicToolCall') blocks = [block(item.id, `mcp__relay__${item.tool}`, item.arguments ?? {})];
  if (!blocks.length) return;
  t.used.add(item.id);
  assistant(t, blocks);
}

function started(t: Thread, item: any) {
  t.items.set(item.id, item);
  if (item.type === 'agentMessage' || item.type === 'plan') partial(t.sessionId, { type: 'message_start' });
  else if (item.type === 'contextCompaction') emit(t.sessionId, 'relay_compact', { state: 'running' });
  else use(t, item);
}

const NO_NETWORK = /could ?n[o']t resolve host|name resolution|name or service not known|network is unreachable|ENOTFOUND|EAI_AGAIN|ENETUNREACH/i;
function completed(t: Thread, item: any) {
  t.items.set(item.id, item);
  switch (item.type) {
    case 'userMessage': {
      if (item.clientId && t.mine.delete(item.clientId)) return; // sent from here: relay_prompt already logged it
      // Typed on another client attached to this thread (a laptop running `codex --remote`).
      const text = (item.content ?? []).filter((c: any) => c.type === 'text').map((c: any) => c.text).join('\n');
      dropCards(t.sessionId);
      if (text) emit(t.sessionId, 'relay_prompt', { text, from: 'user', cid: item.clientId ?? item.id });
      return;
    }
    case 'agentMessage':
      if (item.text?.trim()) { t.lastText = item.text; assistant(t, [{ type: 'text', text: item.text }]); }
      // Asked without waiting: the turn ends, or carries on meanwhile. The answer goes back as a message.
      if (item.questions?.length) card(t.sessionId, 'AskUserQuestion', { questions: item.questions.map((q: any) => ({ question: q.title, header: '', multiSelect: false, options: (q.options ?? []).map((label: string) => ({ label })) })) });
      return;
    case 'plan': // plan mode's answer; the card comes when the turn ends
      if (item.text?.trim()) { t.lastText = t.plan = item.text.trim(); assistant(t, [{ type: 'text', text: item.text }]); }
      return;
    case 'commandExecution':
      use(t, item);
      if (item.exitCode && !t.toldNoNetwork && sessions.get(t.sessionId)?.permission_mode === 'default' && NO_NETWORK.test(item.aggregatedOutput ?? '')) {
        t.toldNoNetwork = true;
        emit(t.sessionId, 'relay_error', { message: "Codex's sandbox has no network in this mode, even for a command you allowed. In Auto edits or Auto, Codex can ask to run it outside the sandbox; Bypass has no sandbox." });
      }
      return toolResult(t, item.id, item.aggregatedOutput ?? '', item.status !== 'completed' || (item.exitCode ?? 0) !== 0);
    case 'fileChange':
      use(t, item);
      (item.changes ?? []).forEach((c: any, i: number) => toolResult(t, `${item.id}:${i}`, item.status === 'completed' ? `${c.kind?.type ?? 'update'} ${c.path}` : item.status, item.status !== 'completed'));
      return;
    case 'mcpToolCall':
      use(t, item);
      return toolResult(t, item.id, item.error?.message ?? (item.result?.content ?? []).map((c: any) => c?.text ?? JSON.stringify(c)).join('\n'), !!item.error);
    case 'webSearch':
      use(t, item);
      return toolResult(t, item.id, '', false);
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

function finish(t: Thread, turn: any) {
  t.turnId = undefined;
  t.items.clear(); t.used.clear();
  const failed = turn.status === 'failed';
  if (failed) emit(t.sessionId, 'relay_error', { message: turn.error?.message ?? 'Codex turn failed' });
  const usage = turnUsage(t.usage?.total, t.usageAtStart);
  emit(t.sessionId, 'result', { type: 'result', session_id: t.threadId, subtype: turn.status === 'interrupted' ? 'error_during_execution' : 'success', is_error: false,
    result: t.lastText ?? '', ...(usage ? { usage } : {}), ...(turn.durationMs != null ? { duration_ms: turn.durationMs } : {}) });
  const planned = turn.status === 'completed' && ![...cards.values()].includes(t.sessionId) ? t.plan : undefined; // a question still open: no plan yet
  turnEnded(t.sessionId, t.lastText, failed);
  t.lastText = t.plan = undefined;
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
  }, id);
  cards.set(aid, sessionId);
}
function dropCards(sessionId: string) {
  for (const [aid, sid] of cards) if (sid === sessionId) { cards.delete(aid); cancelAsk(aid); }
}

/** At startup: the cards still open when Relay stopped can be answered again (nothing in Codex waits on them). */
export function restoreCards() {
  const open = db.prepare(`SELECT e.session_id AS sid, e.json FROM sessions s JOIN events e ON e.session_id = s.id AND e.type = 'relay_approval'
    WHERE s.agent = 'codex' AND s.archived = 0 AND json_extract(e.json, '$.input.async') = 1 AND NOT EXISTS (SELECT 1 FROM events x WHERE x.session_id = s.id AND x.seq > e.seq
      AND (x.type IN ('relay_prompt', 'relay_rewind') OR (x.type = 'relay_approval_result' AND json_extract(x.json, '$.id') = json_extract(e.json, '$.id'))))`).all() as { sid: string; json: string }[];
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
    if (t.turnId === turnId) await send(t.sessionId, 'Automatic approval review is unavailable, so approval requests now go to the user. Request the refused action again if it is still needed.', []);
  } catch { /* the turn ended, or an older Codex: the next turn asks */ }
}

export function onNotify(method: string, p: any) {
  const t = p.threadId ? threads.get(p.threadId) : undefined;
  if (method === 'serverRequest/resolved') { const aid = asks.get(p.requestId); if (aid) { asks.delete(p.requestId); cancelAsk(aid); } return; }
  if (!t) return;
  switch (method) {
    case 'turn/started':
      t.turnId = p.turn?.id; t.lastText = t.plan = undefined; t.usageAtStart = t.usage?.total;
      if (sessions.get(t.sessionId)?.status !== 'running') setStatus(t.sessionId, 'running'); // started from another client
      return;
    case 'item/started': return started(t, p.item);
    case 'item/plan/delta':
    case 'item/agentMessage/delta': return partial(t.sessionId, { type: 'content_block_delta', delta: { type: 'text_delta', text: p.delta } });
    case 'item/completed': return completed(t, p.item);
    case 'item/autoApprovalReview/completed':
      if (!t.noReviewer && ['denied', 'timedOut'].includes(p.review?.status) && !p.review.riskLevel) void reviewFailed(t, p.turnId, p.review.rationale ?? '');
      return;
    case 'thread/tokenUsage/updated': t.usage = p.tokenUsage; return;
    case 'turn/completed': return finish(t, p.turn ?? {});
  }
}

// ---------------------------------------------------------------- approvals
const decision = (a: Answer) => (a.decision === 'deny' ? 'decline' : a.always ? 'acceptForSession' : 'accept');

export function onRequest(rpc: Rpc, id: unknown, method: string, p: any) {
  const t = p.threadId ? threads.get(p.threadId) : undefined;
  if (!t) return rpc.reply(id, undefined, { code: -32601, message: 'Relay does not handle this request' });
  const go = (tool: string, input: unknown, canAlways: boolean, answer: (a: Answer) => unknown) =>
    asks.set(id, ask(t.sessionId, tool, input as Record<string, unknown>, canAlways, (a) => {
      asks.delete(id);
      rpc.reply(id, answer(a));
      // Codex's decline carries no text: the reason the user typed goes in as a message to the running turn.
      if (a.decision === 'deny' && a.message?.trim() && tool !== 'AskUserQuestion') void send(t.sessionId, `I declined that. ${a.message.trim()}`, []);
    }));
  switch (method) {
    case 'item/commandExecution/requestApproval':
      return go('Bash', { command: p.command ?? '', ...(p.reason ? { description: p.reason } : {}) }, true, (a) => ({ decision: decision(a) }));
    case 'item/fileChange/requestApproval':
      return go('Edit', patchInput(t.items.get(p.itemId)?.changes ?? []), true, (a) => ({ decision: decision(a) }));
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
    case 'mcpServer/elicitation/request':
      // ponytail: no form UI on the phone yet; declined so the turn carries on, and the user is told why.
      emit(t.sessionId, 'relay_error', { message: `Codex's ${p.serverName ?? 'MCP'} tool asked for input Relay can't show yet${p.message ? ` ("${String(p.message).slice(0, 200)}")` : ''}, so it was declined.` });
      return rpc.reply(id, { action: 'decline', content: null, _meta: null });
    default:
      emit(t.sessionId, 'relay_error', { message: `Codex asked for something Relay can't handle yet (${method}); it was refused.` });
      return rpc.reply(id, undefined, { code: -32601, message: `Relay does not handle ${method}` });
  }
}

/** The connection dropped (Codex exited): running turns end, waiting approvals expire. */
function lost() {
  for (const aid of asks.values()) cancelAsk(aid);
  asks.clear();
  for (const t of threads.values()) if (t.turnId) {
    emit(t.sessionId, 'relay_error', { message: `Codex stopped. ${stderrTail.trim().split('\n').pop() ?? ''}`.trim() });
    turnEnded(t.sessionId, t.lastText, true);
  }
  threads.clear();
}
