import { nextPlan, planOf, touchesPlan, track as trackPlan } from './plan.js';
import { query, deleteSession, createSdkMcpServer, tool, type Query, type SDKMessage, type SDKUserMessage, type PermissionMode, type EffortLevel, type PermissionResult, type PermissionUpdate, type CanUseTool } from '@anthropic-ai/claude-agent-sdk';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import { transcriptFile, transcriptEvents, type TranscriptEvent } from './terminal.js';
import { tasksOf } from './tasks.js';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { insideRoot, fileAt } from './fsguard.js';
import { modelList, knownSkills } from './commands.js';
import { sessions, events, dir as dataDir, UPLOADS, IMAGE_TYPES, uploadPath, removeSession, type Event, type Agent } from './db.js';
import { snapshotOf, snapshot, treeDiff, treePatch } from './git.js';
import * as codex from './codex.js';
import * as bridge from './bridge.js';

// Symlink, not its target: Claude Code auto-updates swap the target.
export const CLAUDE = process.env.CLAUDE_BIN ?? join(homedir(), '.local', 'bin', process.platform === 'win32' ? 'claude.exe' : 'claude');
const IDLE_CLOSE_MS = 30 * 60_000;
const MAX_DEPTH = 3;        // root -> child -> grandchild -> great-grandchild
const MAX_CHILDREN = 10;    // per parent, so a confused model can't fork-bomb the box
const MAX_LIVE = Number(process.env.RELAY_MAX_LIVE) || 20; // Claude Code processes alive at once, machine-wide

type Listener = (e: Event | { type: 'partial'; data: unknown }) => void;
const listeners = new Map<string, Set<Listener>>();

export function subscribe(sessionId: string, fn: Listener) {
  let set = listeners.get(sessionId);
  if (!set) listeners.set(sessionId, (set = new Set()));
  set.add(fn);
  return () => set.delete(fn);
}

export function emit(sessionId: string, type: string, data: unknown) {
  if (!sessions.get(sessionId)) return; // deleted: a closing CLI's last words go nowhere
  // The task list it leads to, from the list before it (planOf may rebuild from history, which mustn't include it yet).
  if (type === 'assistant') trackPlan(data);
  const plan = type === 'user' && touchesPlan(data) ? nextPlan(planOf(sessionId), data) : null;
  const e = events.append(sessionId, type, data);
  listeners.get(sessionId)?.forEach((fn) => fn(e));
  if (plan) emit(sessionId, 'relay_plan', { steps: plan.steps, n: plan.n });
}

/** A live-only streaming event (token deltas), never stored. */
export const partial = (sessionId: string, data: unknown) => listeners.get(sessionId)?.forEach((fn) => fn({ type: 'partial', data }));

// ---------------------------------------------------------------- notifications
// One machine-wide stream for the phone's background service: only what's worth a notification.
export type Notice =
  | { kind: 'approval'; sessionId: string; title: string; approvalId: string; tool: string; summary: string; canAlways: boolean; simple: boolean }
  | { kind: 'approval_done'; sessionId: string; approvalId: string }
  | { kind: 'done'; sessionId: string; title: string; preview: string; error: boolean };
const noticeListeners = new Set<(n: Notice) => void>();

export function subscribeNotices(fn: (n: Notice) => void) {
  noticeListeners.add(fn);
  // Catch the subscriber up on approvals still waiting (phone was offline / service restarted).
  for (const [approvalId, p] of pending) fn(approvalNotice(p.sessionId, approvalId, p.tool, p.input, p.canAlways ?? !!p.suggestions?.length));
  return () => noticeListeners.delete(fn);
}
const notice = (n: Notice) => noticeListeners.forEach((fn) => fn(n));

function approvalNotice(sessionId: string, approvalId: string, tool: string, input: Record<string, any>, canAlways: boolean): Notice {
  const title = sessions.get(sessionId)?.title ?? 'Session';
  const q = input.questions?.[0]?.question;
  const arg = input.command ?? input.file_path ?? input.pattern ?? input.url ?? input.query ?? q ?? input.plan?.split('\n')[0] ?? '';
  const label = tool === 'AskUserQuestion' ? 'Question' : tool === 'ExitPlanMode' ? 'Plan ready' : tool;
  return { kind: 'approval', sessionId, title, approvalId, tool, canAlways,
    summary: `${label}${arg ? `: ${String(arg).replace(/\s+/g, ' ').slice(0, 160)}` : ''}`,
    simple: tool !== 'AskUserQuestion' && tool !== 'ExitPlanMode' }; // simple = Allow/Deny right from the notification
}

/** Push-based async iterable feeding prompts into a long-lived streaming query. */
function inbox() {
  const items: SDKUserMessage[] = [];
  let wake: (() => void) | undefined;
  return {
    push(m: SDKUserMessage) { items.push(m); wake?.(); },
    async *[Symbol.asyncIterator]() {
      for (;;) {
        while (items.length) yield items.shift()!;
        await new Promise<void>((r) => (wake = r));
        wake = undefined;
      }
    },
  };
}

type Runner = { q: Query; input: ReturnType<typeof inbox>; idleTimer?: NodeJS.Timeout; lastText?: string };
const runners = new Map<string, Runner>();

/** Frees a slot for one more live CLI: closes the longest-idle one, or refuses when all are busy. */
function makeRoom() {
  if (runners.size < MAX_LIVE) return;
  const idle = [...runners.keys()].filter((id) => sessions.get(id)?.status !== 'running' && !waitingOn(id).length && !bgTasks(id));
  if (!idle.length) throw Object.assign(new Error(`${MAX_LIVE} sessions are already working. Wait for one to finish, or stop one.`), { statusCode: 429 });
  idle.sort((a, b) => (sessions.get(a)?.updated_at ?? 0) - (sessions.get(b)?.updated_at ?? 0));
  stop(idle[0]);
}

function start(sessionId: string): Runner {
  makeRoom();
  const s = sessions.get(sessionId)!;
  const input = inbox();
  const q = query({
    prompt: input,
    options: {
      cwd: s.cwd,
      model: s.model,
      permissionMode: s.permission_mode as PermissionMode,
      // Lets the phone flip a running session into bypass; the starting mode is still whatever was chosen (default acceptEdits).
      allowDangerouslySkipPermissions: true,
      pathToClaudeCodeExecutable: CLAUDE,
      settingSources: ['user', 'project'],
      systemPrompt: { type: 'preset', preset: 'claude_code' },
      includePartialMessages: true,
      // Relay has a Stop button per background task, so the chat's Stop only ends the turn and running
      // workflows/agents keep going. Without this the CLI kills them on every interrupt.
      perTaskStopAffordance: true,
      promptSuggestions: true, // one predicted next prompt after each turn; rides the turn's prompt cache
      // Without this the CLI throttles suggestions after 8 turns with no keystrokes, which is every Relay turn.
      // RELAY_SESSION: the Relay bridge mod (mod/relay-bridge) stays off in Relay's own sessions.
      // CLAUDE_CODE_SESSION_NAME: what `claude agents` (the agents view) calls it, else a name made from the folder.
      // ponytail: set when the CLI starts; a rename in the app shows there after the next start.
      env: { ...process.env, CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: process.env.CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION ?? 'true', RELAY_SESSION: '1', CLAUDE_CODE_SESSION_NAME: s.title },
      ...(s.effort ? { effort: s.effort as EffortLevel } : {}),
      ...(s.compact_window ? { settings: { autoCompactWindow: compactValue(s.compact_window) } } : {}),
      mcpServers: { relay: relayTools(sessionId) },
      canUseTool: askPhone(sessionId),
      allowedTools: ['mcp__relay__start_session', 'mcp__relay__message_session', 'mcp__relay__read_session', 'mcp__relay__send_file'],
      ...(s.sdk_session_id ? { resume: s.sdk_session_id } : {}),
    },
  });
  const r: Runner = { q, input };
  runners.set(sessionId, r);
  pump(sessionId, r);
  return r;
}

async function pump(sessionId: string, r: Runner) {
  let inflight = ''; // streamed text of the assistant message not yet persisted
  try {
    for await (const m of r.q as AsyncIterable<SDKMessage>) {
      // A queued message runs as its own turn right after the previous result (e.g. one sent while compacting):
      // the session is busy again, so say so instead of looking idle until it finishes.
      const busy = m.type === 'stream_event' || m.type === 'assistant' || (m.type === 'system' && m.subtype === 'status' && m.status);
      if (busy && sessions.get(sessionId)?.status !== 'running') setStatus(sessionId, 'running');
      if (m.type === 'system' && m.subtype === 'status') {
        if (m.status === 'compacting') emit(sessionId, 'relay_compact', { state: 'running' });
        else if (m.compact_result) emit(sessionId, 'relay_compact', { state: m.compact_result, error: m.compact_error ?? null });
      }
      if (m.type === 'stream_event') {
        // Token deltas are live-only; the full assistant message is persisted when it lands.
        const ev = m.event;
        if (ev.type === 'message_start') inflight = '';
        else if (ev.type === 'content_block_delta' && ev.delta.type === 'text_delta') inflight += ev.delta.text;
        partial(sessionId, ev);
        continue;
      }
      if (m.type === 'assistant') {
        inflight = '';
        const text = m.message.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('\n').trim();
        if (text) r.lastText = text;
      }
      // An interrupt ends the turn without an assistant message; keep what the phone already saw.
      if (m.type === 'result' && inflight.trim()) { emit(sessionId, 'relay_partial_text', { text: inflight }); inflight = ''; }
      if (m.type === 'system' && m.subtype === 'init') sessions.update(sessionId, { sdk_session_id: m.session_id });
      emit(sessionId, m.type, m);
      if (m.type === 'result') {
        turnEnded(sessionId, r.lastText, m.subtype !== 'success' || !!m.is_error);
        closeWhenIdle(sessionId, r);
      }
    }
  } catch (err) {
    emit(sessionId, 'relay_error', { message: String((err as Error)?.message ?? err) });
    setStatus(sessionId, 'error');
  } finally {
    if (runners.get(sessionId) === r) runners.delete(sessionId);
    if (sessions.get(sessionId)?.status === 'running') setStatus(sessionId, 'idle');
  }
}

export function setStatus(sessionId: string, status: string) {
  sessions.update(sessionId, { status });
  emit(sessionId, 'relay_status', { status });
}

// ---------------------------------------------------------------- per-turn changes
// Tree of the repo when the running turn started. A promise, so git never holds up a prompt; null = not a repo / failed.
type Snap = { root: string; tree: string } | null;
const turnBase = new Map<string, Promise<Snap>>();

export function turnStarting(sessionId: string) {
  const s = sessions.get(sessionId);
  if (s && s.status !== 'running') turnBase.set(sessionId, snapshotOf(s.cwd));
}

/** Snapshot again and, if the turn changed files, add a relay_changes card. The new tree is the next queued turn's base. */
export function turnChanges(sessionId: string) {
  const base = turnBase.get(sessionId);
  if (!base) return;
  const next: Promise<Snap> = base.then((b) => b && snapshot(b.root).then((tree) => ({ root: b.root, tree }))).catch(() => null);
  turnBase.set(sessionId, next);
  void Promise.all([base, next]).then(async ([a, b]) => {
    if (!a || !b || a.tree === b.tree) return;
    const c = await treeDiff(a.root, a.tree, b.tree);
    if (c.files.length) emit(sessionId, 'relay_changes', { root: a.root, from: a.tree, to: b.tree, ...c });
  }).catch(() => {});
}

/** A turn finished (either agent): idle, tell the parent session, notify the phone. */
export function turnEnded(sessionId: string, lastText: string | undefined, failed: boolean) {
  turnChanges(sessionId);
  setStatus(sessionId, 'idle');
  reportToParent(sessionId, lastText, failed);
  notice({ kind: 'done', sessionId, title: sessions.get(sessionId)?.title ?? 'Session', preview: (lastText ?? '').slice(0, 300), error: failed });
}

/**
 * Picks up messages added to the session's transcript outside Relay (desktop app, terminal) since the last look:
 * they're added to the chat, and Relay's idle CLI, which holds the older chat in memory, is closed so the next
 * prompt resumes from the file. Relay's own lines (entrypoint sdk-*) are skipped.
 */
const syncing = new Map<string, Promise<void>>();
export function syncOutside(sessionId: string): Promise<void> {
  const busy = syncing.get(sessionId);
  if (busy) return busy;
  const p = (async () => {
    const s = sessions.get(sessionId);
    if (!s?.sdk_session_id || s.agent === 'codex') return;
    const file = await transcriptFile(s.sdk_session_id);
    if (!file) return;
    const size = (await stat(file)).size;
    const from = s.synced_size;
    if (from == null || size < from) { sessions.setSynced(sessionId, size); return; } // first look: start from here
    if (size === from) return;
    const fh = await open(file, 'r');
    const buf = Buffer.alloc(size - from);
    try { await fh.read(buf, 0, buf.length, from); } finally { await fh.close(); }
    const end = buf.lastIndexOf(10) + 1; // whole lines only; a line still being written waits for next time
    if (!end) return;
    sessions.setSynced(sessionId, from + end);
    const ev = transcriptEvents(buf.subarray(0, end).toString('utf8'), s.sdk_session_id, true);
    if (!ev.length) return;
    if (sessions.get(sessionId)?.status !== 'running' && !bgTasks(sessionId)) stop(sessionId);
    for (const e of ev) {
      // The model the computer runs it on (a session brought in before its first reply guessed one): Relay continues on it.
      const m = e.type === 'assistant' ? String(e.data.message?.model ?? '') : '';
      const alias = ['opus', 'sonnet', 'haiku', 'fable'].find((a) => m.includes(a));
      if (alias && alias !== sessions.get(sessionId)?.model) sessions.update(sessionId, { model: alias });
      if (e.type === 'relay_title') { if (e.data.title !== sessions.get(sessionId)?.title) sessions.update(sessionId, { title: String(e.data.title).slice(0, 120) }); }
      else if (!isEcho(sessionId, e)) emit(sessionId, e.type, withImages(e));
    }
  })().catch(() => {}).finally(() => syncing.delete(sessionId));
  syncing.set(sessionId, p);
  return p;
}

/** A transcript prompt's pasted images, stored as uploads the chat can show. */
export const withImages = (e: TranscriptEvent) => (e.images ? { ...e.data, images: saveImages(e.images) } : e.data);

// Prompts the phone sent through the bridge are shown at once; their copy in the transcript is then skipped.
const echoes = new Map<string, string[]>();
export const expectEcho = (sessionId: string, text: string) => echoes.set(sessionId, [...(echoes.get(sessionId) ?? []), text].slice(-20));
export const forgetEcho = (sessionId: string, text: string) => { const l = echoes.get(sessionId), i = l?.indexOf(text) ?? -1; if (i >= 0) l!.splice(i, 1); };
function isEcho(sessionId: string, e: { type: string; data: unknown }) {
  const list = echoes.get(sessionId);
  const i = e.type === 'relay_prompt' && list ? list.indexOf((e.data as { text: string }).text.trim()) : -1;
  if (i < 0) return false;
  list!.splice(i, 1);
  return true;
}

/** Closes Relay's own idle CLI for the session (a computer took it over); a running turn or background task keeps it. */
// busyElsewhere: the running turn is the computer's (bridge), not this CLI's, so "running" doesn't hold it.
export function release(sessionId: string, busyElsewhere = false) {
  if (!runners.has(sessionId) || (!busyElsewhere && sessions.get(sessionId)?.status === 'running') || bgTasks(sessionId)) return false;
  stop(sessionId);
  return true;
}

/** Background tasks (workflows, agents, commands) still running in the session's live CLI. */
export const bgTasks = (sessionId: string) =>
  runners.has(sessionId) ? tasksOf(sessionId).filter((t) => t.status === 'running' || t.status === 'pending').length : 0;
/** Of those, workflows: Home names them ("Workflow running…") rather than counting tasks. */
export const bgWorkflows = (sessionId: string) =>
  runners.has(sessionId) ? tasksOf(sessionId).filter((t) => t.type === 'local_workflow' && (t.status === 'running' || t.status === 'pending')).length : 0;

/**
 * Closes the CLI after IDLE_CLOSE_MS without a turn, but never while a background task still runs in it: closing
 * would kill the task, and its result (which starts the next turn on its own) would never come. Checks again later.
 */
function closeWhenIdle(sessionId: string, r: Runner) {
  clearTimeout(r.idleTimer);
  r.idleTimer = setTimeout(() => {
    if (runners.get(sessionId) !== r) return;
    if (bgTasks(sessionId)) closeWhenIdle(sessionId, r);
    else stop(sessionId);
  }, IDLE_CLOSE_MS);
}

function stop(sessionId: string) {
  const r = runners.get(sessionId);
  runners.delete(sessionId);
  r?.q.close();
}

// Pasted/picked images: saved under <data>/uploads so the event log stays small; events carry ids.
export type Image = { id: string; media_type: string };
export { IMAGE_TYPES, uploadPath };
export function saveImages(list: { media_type: string; data: string }[]): Image[] {
  mkdirSync(UPLOADS, { recursive: true });
  return list.map(({ media_type, data }) => {
    const img = { id: randomUUID(), media_type };
    writeFileSync(uploadPath(img), Buffer.from(data, 'base64'));
    return img;
  });
}

// Things done to a session's work from the app (commit, revert), told to the agent with its next prompt.
const notes = new Map<string, string[]>();
export const noteForAgent = (sessionId: string, note: string) => notes.set(sessionId, [...(notes.get(sessionId) ?? []), note]);
function takeNotes(sessionId: string) {
  const n = notes.get(sessionId);
  notes.delete(sessionId);
  return n ? `[Relay: ${n.join(' ')}]\n\n` : '';
}

// shown: the chat already has this prompt (it waited for a computer that went away).
export function sendPrompt(sessionId: string, text: string, from: 'user' | 'child' = 'user', images: Image[] = [], shown = false) {
  // Open in a terminal or the desktop app with the Relay mod: it runs there. Starting our own CLI on it would make a
  // second copy of the session that drifts from the one on the computer.
  if (!shown && bridge.sendToBridge(sessionId, text, images, from)) return;
  turnStarting(sessionId);
  const note = takeNotes(sessionId);
  if (sessions.get(sessionId)?.agent === 'codex') {
    if (!shown) emit(sessionId, 'relay_prompt', images.length ? { text, from, images } : { text, from });
    setStatus(sessionId, 'running');
    void codex.send(sessionId, note + (from === 'user' ? withMentions(text, sessionId) : text), images);
    return;
  }
  const r = runners.get(sessionId) ?? start(sessionId);
  clearTimeout(r.idleTimer);
  if (!shown) emit(sessionId, 'relay_prompt', images.length ? { text, from, images } : { text, from });
  setStatus(sessionId, 'running');
  // Only text the user typed may pull other sessions' transcripts in; reports from sub-sessions stay as written.
  const body = note + (from === 'user' ? withSkills(withMentions(text, sessionId), text, sessions.get(sessionId)?.cwd ?? '') : text);
  const content = images.length
    ? [...images.map((i) => ({ type: 'image' as const, source: { type: 'base64' as const, media_type: i.media_type as 'image/png', data: readFileSync(uploadPath(i)).toString('base64') } })),
       ...(body ? [{ type: 'text' as const, text: body }] : [])]
    : body;
  // origin human: the desktop app draws a prompt's bubble only for human turns; without it, a prompt sent from the phone is invisible there.
  r.input.push({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, ...(from === 'user' && { origin: { kind: 'human' as const } }) });
}

/** Deletes a session and its sub-sessions for good: stops them, drops their history, images and Claude Code transcripts. */
export async function removeTree(rootId: string): Promise<{ sessions: number; images: number }> {
  const ids = [rootId];
  for (let i = 0; i < ids.length; i++) ids.push(...sessions.children(ids[i]).map((c) => c.id));
  let images = 0;
  for (const id of ids.reverse()) { // children first
    const s = sessions.get(id);
    for (const [aid, p] of pending) if (p.sessionId === id) { pending.delete(aid); p.resolve({ behavior: 'deny', message: 'Session deleted' }); }
    stop(id);
    turnBase.delete(id);
    notes.delete(id);
    listeners.get(id)?.clear();
    listeners.delete(id);
    if (s?.agent === 'codex') await codex.remove(s);
    else if (s?.sdk_session_id) await deleteSession(s.sdk_session_id, { dir: s.cwd }).catch(() => {}); // already gone is fine
    images += removeSession(id);
  }
  return { sessions: ids.length, images };
}

export async function interrupt(sessionId: string) {
  if (sessions.get(sessionId)?.agent === 'codex') return codex.interrupt(sessionId);
  await runners.get(sessionId)?.q.interrupt();
}

// What a session's relay tools may touch: its own sub-sessions (any depth) and sessions the user tagged in it.
// Never a session whose permission mode is looser than the caller's, so a tricked session can't borrow bypass.
const RANK: Record<string, number> = { plan: 0, default: 1, acceptEdits: 2, auto: 3, bypassPermissions: 4 };
function isDescendant(caller: string, id: string) {
  for (let s = sessions.get(id); s?.parent_id; s = sessions.get(s.parent_id)) if (s.parent_id === caller) return true;
  return false;
}
const taggedByUser = (caller: string, id: string) =>
  events.after(caller, 0).some((e) => e.type === 'relay_prompt' && (e.data as any)?.from === 'user' && String((e.data as any)?.text).includes(`(session:${id})`));
export function reach(caller: string, id: string, write: boolean): string | null {
  const c = sessions.get(caller), t = sessions.get(id);
  if (!c || !t) return 'no such session';
  if (id === caller) return 'that is this session';
  if (!isDescendant(caller, id) && !taggedByUser(caller, id)) return 'you can only reach your own sub-sessions and sessions the user tagged here';
  if (write && (RANK[t.permission_mode] ?? 9) > (RANK[c.permission_mode] ?? 0)) return 'that session has looser permissions than this one; ask the user to message it';
  return null;
}
const MENTION_IDS = /\(session:([0-9a-f-]{36})\)/g;
const badMention = (caller: string, text: string) => [...text.matchAll(MENTION_IDS)].map((m) => m[1]).find((id) => reach(caller, id, false));

const depth = (id: string) => { let d = 0; for (let s = sessions.get(id); s?.parent_id; s = sessions.get(s.parent_id)) d++; return d; };
type ToolOut = { text: string; isError?: boolean };
const ok = (text: string): ToolOut => ({ text });
const fail = (text: string): ToolOut => ({ text, isError: true });

export const RELAY_INSTRUCTIONS = 'Relay sub-sessions: start_session runs an independent Relay session (Claude Code or Codex, its own context) that the user can open on their phone. ' +
  'When it finishes a turn its final message is delivered back to you as a user message starting with "[Sub-session". Use it for parallelizable, self-contained work, ' +
  'or start one with the other agent for a second opinion. ' +
  'send_file puts a file from this computer in the chat so the user can download and open it on their phone; use it whenever they ask for a file (a PDF, an image, a report you made).';

// One definition per tool, served to Claude Code as in-process MCP and to Codex as dynamic tools.
const TOOLS = [
  { name: 'start_session', description: 'Start a sub-session: a separate Relay session that works on a self-contained task in parallel and reports its final message back to you when done. Returns its id.',
    args: z.object({
      prompt: z.string().min(1).describe('Complete brief for the sub-session: it does not see this conversation.'),
      title: z.string().max(80).optional().describe('Short title shown in the app'),
      cwd: z.string().optional().describe('Absolute folder to work in; defaults to this session\'s folder'),
      agent: z.enum(['claude', 'codex']).optional().describe('Which agent runs it (claude = Claude Code, codex = Codex); defaults to this session\'s agent. Pick the other one for a second opinion.'),
      model: z.string().optional().describe('Model for that agent (Claude: opus, sonnet, haiku, fable); defaults to this session\'s model for the same agent, else that agent\'s default'),
    }) },
  { name: 'message_session', description: 'Send a message to another Relay session (a sub-session or one the user tagged), by id. It runs as a new turn there.',
    args: z.object({ id: z.string(), text: z.string().min(1) }) },
  { name: 'read_session', description: 'Read the recent transcript of another Relay session (sub-session or tagged), by id.',
    args: z.object({ id: z.string(), turns: z.number().int().min(1).max(50).optional().describe('How many recent exchanges (default 10)') }) },
  { name: 'send_file', description: 'Send a file from this computer to the user\'s phone: it appears in the chat as a card they tap to download and open. Use when the user asks for a file.',
    args: z.object({ path: z.string().min(1).describe('Absolute path of the file') }) },
] as const;

/** The relay tools for Codex's thread/start. */
export const codexTools = () => TOOLS.map((t) => ({ type: 'function', name: t.name, description: t.description, inputSchema: z.toJSONSchema(t.args) }));

/** Runs one relay tool for session `callerId` (either agent). Bad input and refusals come back as isError, never thrown. */
// `mode`: the app asking for a stricter child than the parent (second opinion); never looser.
export async function relayTool(callerId: string, name: string, raw: unknown, mode?: string): Promise<ToolOut> {
  const def = TOOLS.find((t) => t.name === name);
  if (!def) return fail(`unknown tool "${name}"`);
  const parsed = def.args.safeParse(raw ?? {});
  if (!parsed.success) return fail(`bad arguments: ${parsed.error.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; ')}`);
  const a = parsed.data as any;
  if (name === 'message_session') {
    const why = reach(callerId, a.id, true) ?? (badMention(callerId, a.text) ? 'the message tags a session this session cannot reach' : null);
    if (why) return fail(why);
    try { sendPrompt(a.id, a.text); } catch (e) { return fail((e as Error).message); }
    return ok('Sent.');
  }
  if (name === 'read_session') {
    const why = reach(callerId, a.id, false);
    if (why) return fail(why);
    const t = sessions.get(a.id)!;
    return ok(`Session "${t.title}" (${t.agent === 'codex' ? 'Codex' : 'Claude Code'}, ${t.status}, ${t.cwd})\n\n${transcriptOf(a.id, a.turns ?? 10, 20000) || '(empty)'}`);
  }
  if (name === 'send_file') {
    let f;
    try { f = fileAt(a.path); } catch { f = null; }
    if (!f) return fail('not a file Relay can share (it must exist and be under the home folder, or on a drive on Windows)');
    emit(callerId, 'relay_file', { path: f.path, name: f.name, size: f.size });
    return ok(`Sent ${f.name} (${f.size} bytes) to the chat. The user can tap it to download.`);
  }
  // start_session
  const p = sessions.get(callerId);
  if (!p) return fail('parent session gone');
  if (depth(callerId) + 1 > MAX_DEPTH) return fail(`sub-sessions can nest at most ${MAX_DEPTH} deep`);
  if (sessions.children(callerId).length >= MAX_CHILDREN) return fail(`at most ${MAX_CHILDREN} sub-sessions per session`);
  const cwd = insideRoot(a.cwd ?? p.cwd);
  if (!cwd) return fail('cwd must be a folder under the home directory');
  if (badMention(callerId, a.prompt)) return fail('the prompt tags a session this session cannot reach');
  const agent: 'claude' | 'codex' = a.agent ?? p.agent;
  const same = agent === p.agent;
  let models: { value: string; isDefault?: boolean }[];
  try { models = agent === 'codex' ? await codex.modelList() : await modelList(); } catch (e) { return fail(`${agent === 'codex' ? 'Codex' : 'Claude Code'} is not available here: ${(e as Error).message}`); }
  const model: string | undefined = a.model ?? (same ? p.model : agent === 'codex' ? (models.find((m) => m.isDefault) ?? models[0])?.value : 'opus');
  if (!model || !models.some((m) => m.value === model)) return fail(`unknown model "${model ?? ''}" for ${agent}`);
  if (agent === 'claude') try { makeRoom(); } catch (e) { return fail((e as Error).message); }
  const id = randomUUID();
  // Children never escalate: a bypass parent still spawns acceptEdits children.
  const permission_mode = mode && (RANK[mode] ?? 9) < (RANK[p.permission_mode] ?? 0) ? mode : p.permission_mode === 'bypassPermissions' ? 'acceptEdits' : p.permission_mode;
  sessions.create({ id, parent_id: callerId, cwd, agent, model, permission_mode, effort: same ? p.effort : null, compact_window: same && agent === 'claude' ? p.compact_window : null,
    title: (a.title ?? a.prompt).replace(/\s+/g, ' ').slice(0, 80) });
  emit(callerId, 'relay_child', { id, title: sessions.get(id)!.title, status: 'running' });
  sendPrompt(id, a.prompt);
  return ok(`Started ${agent === 'codex' ? 'Codex' : 'Claude Code'} sub-session ${id}. Its result will arrive as a "[Sub-session" message; keep working on other things meanwhile.`);
}

/**
 * Second opinion: a sub-session (the other agent when it's available, else a fresh one of the same) reviews what the
 * session just did: the recent conversation plus that turn's diff (relay_changes `seq`, else the latest). Read-only
 * by instruction and 'default' mode; its verdict comes back to the parent like any sub-session report.
 */
export async function secondOpinion(sessionId: string, seq?: number): Promise<{ id: string; agent: Agent }> {
  const s = sessions.get(sessionId)!;
  const other: Agent = s.agent === 'codex' ? 'claude' : 'codex';
  const agent = await (other === 'codex' ? codex.modelList() : modelList()).then(() => other, () => s.agent);
  const ch = events.after(sessionId, 0).filter((e) => e.type === 'relay_changes' && (seq === undefined || e.seq === seq)).at(-1)?.data as
    { root: string; from: string; to: string } | undefined;
  if (seq !== undefined && !ch) throw Object.assign(new Error('no such change'), { statusCode: 400 });
  const who = s.agent === 'codex' ? 'Codex' : 'Claude Code';
  const convo = transcriptOf(sessionId, 4, 15_000).replace(MENTION, '@$1');
  const diff = ch ? await treePatch(ch.root, ch.from, ch.to, 40_000 - convo.length - 2000).catch(() => '') : '';
  const prompt = `Give a second opinion on work ${who} just did in ${s.cwd}. Below is the recent conversation` +
    `${diff ? ' and the diff of its last change' : ''}.\n\nReview it critically: is it correct, complete, and what the user asked for? ` +
    'Do not edit any files; read files or run read-only commands if you need to check something. ' +
    'List concrete issues with file:line, most important first. If it looks right, say so plainly. Be brief.\n\n' +
    `<conversation>\n${convo || '(empty)'}\n</conversation>${diff ? `\n\n<diff repo="${ch!.root}">\n${diff}</diff>` : ''}`;
  const r = await relayTool(sessionId, 'start_session', { prompt, title: 'Second opinion', agent }, 'default');
  const id = /sub-session ([0-9a-f-]{36})/.exec(r.text)?.[1];
  if (r.isError || !id) throw Object.assign(new Error(r.text), { statusCode: 409 });
  return { id, agent };
}

/** In-process MCP tools that let a Claude Code session spawn and steer its own sub-sessions. */
function relayTools(parentId: string) {
  return createSdkMcpServer({
    name: 'relay',
    instructions: RELAY_INSTRUCTIONS,
    tools: TOOLS.map((t) => tool(t.name, t.description, t.args.shape as any, async (a: unknown) => {
      const r = await relayTool(parentId, t.name, a);
      return { content: [{ type: 'text' as const, text: r.text }], ...(r.isError ? { isError: true } : {}) };
    })),
  });
}

// ---------------------------------------------------------------- @mentions
// Clients insert `@[Title](session:<id>)`. The bubble keeps the token (rendered as a chip);
// Claude gets plain `@Title` plus a block describing each tagged session.
const MENTION = /@\[([^\]\n]{1,120})\]\(session:([0-9a-f-]{36})\)/g;

/** Last `turns` prompts and replies of a session, from its event log. */
export function transcriptOf(id: string, turns = 6, maxChars = 6000): string {
  const out: string[] = [];
  const who = sessions.get(id)?.agent === 'codex' ? 'Codex' : 'Claude';
  for (const e of events.after(id, 0)) {
    const d = e.data as any;
    if (e.type === 'relay_prompt') out.push(`User: ${d.text}${d.images?.length ? ` [${d.images.length} image(s)]` : ''}`);
    else if (e.type === 'assistant') {
      const t = (d.message?.content ?? []).flatMap((b: any) => (b.type === 'text' ? [b.text] : [])).join('\n').trim();
      if (t) out.push(`${who}: ${t}`);
    }
    // Reverts/commits from the app happen outside the agent: without this, readers (second opinion) see files "missing".
    else if (e.type === 'relay_changes_done') out.push(`[The user ${d.action} a turn's changes in Relay${d.commit ? ` as ${d.commit}` : ''}: ${d.files.slice(0, 20).join(', ')}${d.files.length > 20 ? ', …' : ''}]`);
  }
  let text = '';
  for (let i = out.length - 1, n = 0; i >= 0 && n < turns * 2; i--, n++) {
    if (text.length + out[i].length > maxChars) { text = `${out[i].slice(-Math.max(0, maxChars - text.length))}\n\n${text}`; break; }
    text = `${out[i]}\n\n${text}`;
  }
  return text.trim();
}

function withMentions(text: string, self: string): string {
  const ids = new Set<string>();
  const plain = text.replace(MENTION, (_m, title: string, id: string) => { if (id !== self) ids.add(id); return `@${title}`; });
  const blocks = [...ids].flatMap((id) => {
    const s = sessions.get(id);
    if (!s) return [];
    return [`<tagged_session id="${id}" title="${s.title.replace(/"/g, "'")}" cwd="${s.cwd}" status="${s.status}" model="${s.model}">\n` +
      `Recent conversation (newest last):\n${transcriptOf(id) || '(empty)'}\n</tagged_session>`];
  });
  if (!blocks.length) return plain;
  return `${plain}\n\n<relay_context>\nThe user tagged these Relay sessions. Use read_session for more of a transcript, message_session to send one a message.\n${blocks.join('\n')}\n</relay_context>`;
}

// Claude Code runs only a leading /command. Skills named later in the message ("/a do x, then /b") get a note so
// Claude loads them too. Only names known to be skills here, when the list has been fetched; otherwise any /word.
export function withSkills(body: string, typed: string, cwd: string): string {
  const known = knownSkills(cwd);
  const names = [...typed.matchAll(/(?:^|\s)\/([\w.:-]+)(?=\s|$)/g)].map((m) => m[1]);
  const lead = typed.trimStart().match(/^\/([\w.:-]+)/)?.[1];
  const extra = [...new Set(names)].filter((n) => n !== lead && (!known || known.has(n)));
  if (!extra.length) return body;
  return `${body}\n\n<relay_skills>In this message the user also asked for these skills: ${extra.map((n) => `/${n}`).join(', ')}. Load each with the Skill tool and use it for its part of the request.</relay_skills>`;
}

function reportToParent(childId: string, text: string | undefined, error: boolean) {
  const c = sessions.get(childId);
  if (!c?.parent_id || !sessions.get(c.parent_id)) return;
  const status = error ? 'error' : 'idle';
  emit(c.parent_id, 'relay_child', { id: childId, title: c.title, status, summary: text?.slice(0, 600) ?? '' });
  try { sendPrompt(c.parent_id, `[Sub-session "${c.title}" (${childId}) ${error ? 'stopped with an error' : 'finished'}]\n\n${text ?? '(no final message)'}`, 'child'); }
  catch (e) { emit(c.parent_id, 'relay_error', { message: `Couldn't wake this session for a sub-session report: ${(e as Error).message}` }); }
}

// ---------------------------------------------------------------- approvals
// Anything the permission mode doesn't auto-allow lands here and waits for the phone.
type Pending = {
  sessionId: string; tool: string; input: Record<string, unknown>; suggestions?: PermissionUpdate[]; resolve: (r: PermissionResult) => void;
  canAlways?: boolean; respond?: (a: Answer) => void; // Codex: the phone's answer goes back as-is
};
const pending = new Map<string, Pending>();

export const waitingOn = (sessionId: string) => [...pending].filter(([, p]) => p.sessionId === sessionId).map(([id]) => id);

function askPhone(sessionId: string): CanUseTool {
  return (tool, input, opts) => new Promise<PermissionResult>((resolve) => {
    const id = randomUUID();
    pending.set(id, { sessionId, tool, input, suggestions: opts.suggestions, resolve });
    notice(approvalNotice(sessionId, id, tool, input, !!opts.suggestions?.length));
    emit(sessionId, 'relay_approval', {
      id, tool, input, toolUseId: opts.toolUseID, blockedPath: opts.blockedPath, reason: opts.decisionReason,
      canAlways: !!opts.suggestions?.length, mcpServer: opts.mcpServer,
    });
    opts.signal.addEventListener('abort', () => settle(id, 'cancelled', { behavior: 'deny', message: 'Cancelled' }), { once: true });
  });
}

/** An approval asked by Codex (or any non-SDK source): shown and notified like Claude's. Returns its id. */
export function ask(sessionId: string, tool: string, input: Record<string, unknown>, canAlways: boolean, respond: (a: Answer) => void): string {
  const id = randomUUID();
  pending.set(id, { sessionId, tool, input, canAlways, respond, resolve: () => {} });
  notice(approvalNotice(sessionId, id, tool, input, canAlways));
  emit(sessionId, 'relay_approval', { id, tool, input, canAlways });
  return id;
}
/** elsewhere: settled on the computer (the bridged session's own dialog), not by anyone here. */
export const cancelAsk = (id: string, decision: 'cancelled' | 'elsewhere' = 'cancelled') => settle(id, decision, { behavior: 'deny', message: 'Cancelled' });

function settle(id: string, decision: string, r: PermissionResult, extra: Record<string, unknown> = {}) {
  const p = pending.get(id);
  if (!p) return false;
  pending.delete(id);
  notice({ kind: 'approval_done', sessionId: p.sessionId, approvalId: id });
  emit(p.sessionId, 'relay_approval_result', { id, decision, ...extra });
  p.resolve(r);
  return true;
}

export type Answer = { decision: 'allow' | 'deny'; always?: boolean; message?: string; answers?: Record<string, string>; mode?: string };

/** The phone's answer. `answers` fills AskUserQuestion; `mode` switches permission mode on allow (ExitPlanMode). */
export function answerApproval(sessionId: string, id: string, a: Answer): boolean {
  const p = pending.get(id);
  if (!p || p.sessionId !== sessionId) return false;
  if (p.respond) {
    p.respond(a);
    return settle(id, a.decision === 'deny' ? 'deny' : a.always ? 'always' : 'allow', { behavior: 'deny', message: '' },
      { ...(a.message ? { message: a.message } : {}), ...(a.answers ? { answers: a.answers } : {}) });
  }
  if (a.decision === 'deny')
    return settle(id, 'deny', { behavior: 'deny', message: a.message?.trim() || 'The user denied this action.' }, a.message ? { message: a.message } : {});
  const updatedPermissions: PermissionUpdate[] = [];
  if (a.always && p.suggestions) updatedPermissions.push(...p.suggestions);
  if (a.mode) {
    updatedPermissions.push({ type: 'setMode', mode: a.mode as PermissionMode, destination: 'session' });
    sessions.update(sessionId, { permission_mode: a.mode });
    emit(sessionId, 'relay_settings', { permission_mode: a.mode });
  }
  return settle(id, a.always ? 'always' : 'allow', {
    behavior: 'allow',
    updatedInput: a.answers ? { ...p.input, answers: a.answers } : p.input,
    ...(updatedPermissions.length ? { updatedPermissions } : {}),
  }, a.answers ? { answers: a.answers } : {});
}

const compactValue = (w: string) => (w === 'auto' ? 'auto' : Number(w)) as never;

/** Apply new settings to the running CLI, if any; the DB row is the source of truth for the next start. */
export async function applySettings(sessionId: string, p: { model?: string; permission_mode?: string; effort?: string | null; compact_window?: string | null }) {
  const q = runners.get(sessionId)?.q;
  if (q) {
    if (p.model) await q.setModel(p.model);
    if (p.permission_mode) await q.setPermissionMode(p.permission_mode as PermissionMode);
    const flags: Record<string, unknown> = {};
    if (p.effort !== undefined) flags.effortLevel = p.effort;
    if (p.compact_window !== undefined) flags.autoCompactWindow = p.compact_window ? compactValue(p.compact_window) : null;
    if (Object.keys(flags).length) await q.applyFlagSettings(flags as never);
  }
  emit(sessionId, 'relay_settings', p);
}

export type BtwTurn = { q: string; a: string };

/**
 * Side question ("by the way"): a throwaway fork of the transcript. No tools, no hooks/plugins, nothing saved,
 * so the session itself (running or not) never sees it. Earlier side Q&A is replayed in the prompt.
 */
export async function btw(sessionId: string, text: string, history: BtwTurn[]): Promise<string> {
  const s = sessions.get(sessionId)!;
  if (s.agent === 'codex') throw new Error('Side questions are not available for Codex sessions yet');
  const prior = history.map((h) => `Earlier side question: ${h.q}\nYour answer: ${h.a}`).join('\n\n');
  const q = query({
    prompt: (prior ? `${prior}\n\nNew side question: ` : '') + text,
    options: {
      cwd: s.cwd,
      model: s.model,
      ...(s.effort ? { effort: s.effort as EffortLevel } : {}),
      pathToClaudeCodeExecutable: CLAUDE,
      resume: s.sdk_session_id!,
      forkSession: true,
      persistSession: false,
      tools: [],
      settingSources: [],
      maxTurns: 1,
      systemPrompt: { type: 'preset', preset: 'claude_code', append:
        'The user is asking a quick side question while the main work carries on separately. ' +
        'Answer it directly and concisely from the conversation so far. You have no tools here, so do not offer to run or change anything.' },
    },
  });
  for await (const m of q as AsyncIterable<SDKMessage>) {
    if (m.type !== 'result') continue;
    if (m.subtype !== 'success' || m.is_error) throw new Error('side chat failed');
    return m.result;
  }
  throw new Error('side chat ended without an answer');
}

/** Context window breakdown, only while the CLI for this session is running. */
export async function contextUsage(sessionId: string) {
  if (sessions.get(sessionId)?.agent === 'codex') return codex.contextUsage(sessionId);
  let r = runners.get(sessionId);
  if (!r) {
    // Wake the CLI on the saved transcript just to measure it (no API call); it idles out like any runner.
    if (!sessions.get(sessionId)?.sdk_session_id) return null;
    r = start(sessionId);
    r.idleTimer = setTimeout(() => stop(sessionId), IDLE_CLOSE_MS);
  }
  const q = r.q;
  const u = await q.getContextUsage({ detail: 'summary' });
  return { totalTokens: u.totalTokens, maxTokens: u.maxTokens, percentage: u.percentage, model: u.model,
    categories: u.categories.map((c) => ({ name: c.name, tokens: c.tokens, kind: c.kind })) };
}

export async function stopTask(sessionId: string, taskId: string) {
  const q = runners.get(sessionId)?.q;
  if (!q) return false;
  await q.stopTask(taskId);
  return true;
}

export const isLive = (sessionId: string) => runners.has(sessionId) || codex.isLive(sessionId);
