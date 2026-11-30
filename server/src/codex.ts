// Codex sessions: one `codex app-server` per machine, spoken to over its JSON-RPC WebSocket.
// Codex's thread items are written into the session log in the same shapes Claude Code produces
// (assistant text, tool_use / tool_result, result), so the apps draw both agents with one reducer.
// The server listens on loopback with a token, so a laptop can attach to the same live threads:
//   ssh -L 8790:127.0.0.1:8790 <this machine>, then: codex --remote ws://127.0.0.1:8790 --remote-auth-token-env TOKEN
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sessions, dir as dataDir, uploadPath, type Session } from './db.js';
import { emit, partial, setStatus, turnEnded, ask, cancelAsk, type Image, type Answer } from './runner.js';

const BIN = process.env.CODEX_BIN ?? 'codex';
const PORT = Number(process.env.RELAY_CODEX_PORT) || 8790;
const WS_URL = `ws://127.0.0.1:${PORT}`;
const TOKEN_FILE = join(dataDir, 'codex.token');

// Relay's permission modes as Codex sandbox + approval policy. Sent with every turn, so a mode change applies to the next one.
const WRITE = { type: 'workspaceWrite', writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false };
const POLICY: Record<string, { sandbox: string; sandboxPolicy: object; approvalPolicy: string }> = {
  plan: { sandbox: 'read-only', sandboxPolicy: { type: 'readOnly', networkAccess: false }, approvalPolicy: 'on-request' },
  default: { sandbox: 'workspace-write', sandboxPolicy: WRITE, approvalPolicy: 'untrusted' },
  acceptEdits: { sandbox: 'workspace-write', sandboxPolicy: WRITE, approvalPolicy: 'on-request' },
  auto: { sandbox: 'workspace-write', sandboxPolicy: WRITE, approvalPolicy: 'on-request' },
  bypassPermissions: { sandbox: 'danger-full-access', sandboxPolicy: { type: 'dangerFullAccess' }, approvalPolicy: 'never' },
};
const policy = (mode: string) => POLICY[mode] ?? POLICY.default;

// ---------------------------------------------------------------- connection
type Rpc = { call: (method: string, params?: unknown) => Promise<any>; reply: (id: unknown, result?: unknown, error?: { code: number; message: string }) => void };
let conn: Promise<Rpc> | undefined;
let child: ChildProcess | undefined;
let stderrTail = '';

/** The token a client needs to attach to this machine's Codex server. Created once, readable only by this user. */
export function token(): string {
  if (!existsSync(TOKEN_FILE)) writeFileSync(TOKEN_FILE, randomBytes(24).toString('hex'), { mode: 0o600 });
  return readFileSync(TOKEN_FILE, 'utf8').trim();
}

const ready = () => fetch(`http://127.0.0.1:${PORT}/readyz`).then((r) => r.ok, () => false);
const connect = () => (conn ??= open().catch((e) => { conn = undefined; throw e; }));

async function open(): Promise<Rpc> {
  const tok = token();
  // ponytail: an app-server already on the port (left by a dev run) is reused; it must hold the same token.
  if (!(await ready())) {
    stderrTail = '';
    const p = spawn(BIN, ['app-server', '--listen', WS_URL, '--ws-auth', 'capability-token', '--ws-token-file', TOKEN_FILE], { stdio: ['ignore', 'ignore', 'pipe'] });
    child = p;
    p.stderr!.on('data', (d) => { stderrTail = (stderrTail + d).slice(-2000); });
    const exited = new Promise<void>((r) => p.once('exit', () => { if (child === p) child = undefined; r(); }));
    p.once('error', (e) => { stderrTail += String(e); });
    let up = false;
    for (let i = 0; i < 60 && !up && child === p; i++) up = await Promise.race([new Promise<boolean>((r) => setTimeout(() => ready().then(r), 250)), exited.then(() => false)]);
    if (!up) { p.kill(); throw new Error(`Codex didn't start (${BIN} app-server). ${stderrTail.trim().split('\n').pop() ?? ''}`.trim()); }
  }
  // Node's WebSocket (undici) takes headers as a second-argument option.
  const ws = new WebSocket(WS_URL, { headers: { Authorization: `Bearer ${tok}` } } as never);
  await new Promise<void>((res, rej) => { ws.onopen = () => res(); ws.onerror = () => rej(new Error('Could not connect to Codex')); });
  let next = 0;
  const waiting = new Map<number, { res: (v: any) => void; rej: (e: Error) => void }>();
  const rpc: Rpc = {
    call: (method, params) => new Promise((res, rej) => {
      if (ws.readyState !== WebSocket.OPEN) return rej(new Error('Codex connection closed'));
      const id = ++next; waiting.set(id, { res, rej }); ws.send(JSON.stringify({ id, method, params }));
    }),
    reply: (id, result, error) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(error ? { id, error } : { id, result })); },
  };
  ws.onmessage = (ev) => {
    let m: any;
    try { m = JSON.parse(String(ev.data)); } catch { return; }
    if (m.id !== undefined && !m.method) {
      const w = waiting.get(m.id); waiting.delete(m.id);
      return m.error ? w?.rej(new Error(m.error.message ?? 'Codex error')) : w?.res(m.result);
    }
    if (m.id !== undefined) return onRequest(rpc, m.id, m.method, m.params ?? {});
    onNotify(m.method, m.params ?? {});
  };
  ws.onclose = () => {
    conn = undefined;
    for (const w of waiting.values()) w.rej(new Error('Codex connection closed'));
    waiting.clear();
    lost();
  };
  await rpc.call('initialize', { clientInfo: { name: 'relay', title: 'Relay', version: '1' }, capabilities: { experimentalApi: true, requestAttestation: false } });
  ws.send(JSON.stringify({ method: 'initialized' }));
  return rpc;
}

// ---------------------------------------------------------------- threads
type Thread = { sessionId: string; threadId: string; turnId?: string; lastText?: string; usage?: any; mine: Set<string>; items: Map<string, any>; used: Set<string> };
const threads = new Map<string, Thread>();          // threadId -> loaded thread
const loading = new Map<string, Promise<Thread>>();  // sessionId -> thread being started/resumed
const asks = new Map<unknown, string>();             // JSON-RPC request id -> Relay approval id

const threadOf = (sessionId: string) => { const t = sessions.get(sessionId)?.sdk_session_id; return t ? threads.get(t) : undefined; };
export const isLive = (sessionId: string) => !!threadOf(sessionId);

function load(rpc: Rpc, s: Session): Promise<Thread> {
  const have = threadOf(s.id);
  if (have) return Promise.resolve(have);
  let p = loading.get(s.id);
  if (!p) {
    const { sandbox, approvalPolicy } = policy(s.permission_mode);
    const base = { cwd: s.cwd, model: s.model, sandbox, approvalPolicy };
    p = (s.sdk_session_id
      ? rpc.call('thread/resume', { threadId: s.sdk_session_id, ...base, excludeTurns: true })
      : rpc.call('thread/start', { ...base, serviceName: 'relay' })
    ).then((r) => {
      const threadId: string = r.thread.id;
      if (!s.sdk_session_id) sessions.update(s.id, { sdk_session_id: threadId });
      const t: Thread = { sessionId: s.id, threadId, mine: new Set(), items: new Map(), used: new Set() };
      threads.set(threadId, t);
      return t;
    }).finally(() => loading.delete(s.id));
    loading.set(s.id, p);
  }
  return p;
}

/** Runs a prompt: a new turn, or steered into the running one. Failures land in the chat, never thrown. */
export async function send(sessionId: string, text: string, images: Image[]) {
  try {
    const s = sessions.get(sessionId);
    if (!s) return;
    const rpc = await connect();
    const t = await load(rpc, s);
    const input = [
      ...images.map((i) => ({ type: 'localImage', path: uploadPath(i) })),
      ...(text ? [{ type: 'text', text, text_elements: [] }] : []),
    ];
    const clientUserMessageId = randomUUID();
    t.mine.add(clientUserMessageId);
    if (t.turnId) {
      try { await rpc.call('turn/steer', { threadId: t.threadId, input, expectedTurnId: t.turnId, clientUserMessageId }); return; }
      catch { /* the turn ended meanwhile: start a new one */ }
    }
    const { sandboxPolicy, approvalPolicy } = policy(s.permission_mode);
    const r = await rpc.call('turn/start', { threadId: t.threadId, input, clientUserMessageId, model: s.model, approvalPolicy, sandboxPolicy, ...(s.effort ? { effort: s.effort } : {}) });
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
  if (!blocks.length) return;
  t.used.add(item.id);
  assistant(t, blocks);
}

function started(t: Thread, item: any) {
  t.items.set(item.id, item);
  if (item.type === 'agentMessage') partial(t.sessionId, { type: 'message_start' });
  else use(t, item);
}

function completed(t: Thread, item: any) {
  t.items.set(item.id, item);
  switch (item.type) {
    case 'userMessage': {
      if (item.clientId && t.mine.delete(item.clientId)) return; // sent from here: relay_prompt already logged it
      // Typed on another client attached to this thread (a laptop running `codex --remote`).
      const text = (item.content ?? []).filter((c: any) => c.type === 'text').map((c: any) => c.text).join('\n');
      if (text) emit(t.sessionId, 'relay_prompt', { text, from: 'user' });
      return;
    }
    case 'agentMessage':
      if (item.text?.trim()) { t.lastText = item.text; assistant(t, [{ type: 'text', text: item.text }]); }
      return;
    case 'commandExecution':
      use(t, item);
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
  }
}

function finish(t: Thread, turn: any) {
  t.turnId = undefined;
  t.items.clear(); t.used.clear();
  const failed = turn.status === 'failed';
  if (failed) emit(t.sessionId, 'relay_error', { message: turn.error?.message ?? 'Codex turn failed' });
  emit(t.sessionId, 'result', { type: 'result', session_id: t.threadId, subtype: turn.status === 'interrupted' ? 'error_during_execution' : 'success', is_error: false, result: t.lastText ?? '' });
  turnEnded(t.sessionId, t.lastText, failed);
  t.lastText = undefined;
}

function onNotify(method: string, p: any) {
  const t = p.threadId ? threads.get(p.threadId) : undefined;
  if (method === 'serverRequest/resolved') { const aid = asks.get(p.requestId); if (aid) { asks.delete(p.requestId); cancelAsk(aid); } return; }
  if (!t) return;
  switch (method) {
    case 'turn/started':
      t.turnId = p.turn?.id; t.lastText = undefined;
      if (sessions.get(t.sessionId)?.status !== 'running') setStatus(t.sessionId, 'running'); // started from another client
      return;
    case 'item/started': return started(t, p.item);
    case 'item/agentMessage/delta': return partial(t.sessionId, { type: 'content_block_delta', delta: { type: 'text_delta', text: p.delta } });
    case 'item/completed': return completed(t, p.item);
    case 'thread/tokenUsage/updated': t.usage = p.tokenUsage; return;
    case 'turn/completed': return finish(t, p.turn ?? {});
  }
}

// ---------------------------------------------------------------- approvals
const decision = (a: Answer) => (a.decision === 'deny' ? 'decline' : a.always ? 'acceptForSession' : 'accept');

function onRequest(rpc: Rpc, id: unknown, method: string, p: any) {
  const t = p.threadId ? threads.get(p.threadId) : undefined;
  if (!t) return rpc.reply(id, undefined, { code: -32601, message: 'Relay does not handle this request' });
  const go = (tool: string, input: unknown, canAlways: boolean, answer: (a: Answer) => unknown) =>
    asks.set(id, ask(t.sessionId, tool, input as Record<string, unknown>, canAlways, (a) => { asks.delete(id); rpc.reply(id, answer(a)); }));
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
    default: // permission escalations, MCP elicitations: not offered on the phone yet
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
