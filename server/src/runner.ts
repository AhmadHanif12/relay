import { pendingRewind, rewinding, seeComputerRewind } from './rewind.js';
import { nextPlan, planOf, touchesPlan, track as trackPlan } from './plan.js';
import { query, deleteSession, createSdkMcpServer, tool, type Query, type SDKMessage, type SDKUserMessage, type PermissionMode, type EffortLevel, type PermissionResult, type PermissionUpdate, type CanUseTool } from '@anthropic-ai/claude-agent-sdk';
import { homedir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { open, readFile, stat } from 'node:fs/promises';
import { transcriptExists, transcriptFile, transcriptEvents, heldOnComputer, limitReset, type TranscriptEvent } from './terminal.js';
import { tasksOf } from './tasks.js';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { insideRoot, fileAt } from './fsguard.js';
import { modelList, knownSkills } from './commands.js';
import { withFiles, type Upload } from './attach.js';
import { sessions, events, unsettledQueued, dir as dataDir, UPLOADS, IMAGE_TYPES, uploadPath, removeSession, type Event, type Agent } from './db.js';
import { snapshotOf, snapshot, treeDiff, treePatch } from './git.js';
import * as codex from './codex.js';
import { elicitCard, type Elicit, type Reply } from './elicit.js';
import * as bridge from './bridge.js';
import * as limit from './limit.js';
import * as loops from './loops.js';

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
  limit.before(sessionId, type, data);
  // The task list it leads to, from the list before it (planOf may rebuild from history, which mustn't include it yet).
  if (type === 'assistant') trackPlan(data);
  const plan = type === 'user' && touchesPlan(data) ? nextPlan(planOf(sessionId), data) : null;
  const e = events.append(sessionId, type, data);
  if (type === 'assistant' || type === 'user') trackCalls(sessionId, type, data);
  listeners.get(sessionId)?.forEach((fn) => fn(e));
  if (plan) emit(sessionId, 'relay_plan', { steps: plan.steps, n: plan.n });
  if (type === 'relay_limit') limit.hit(sessionId, e.seq, (data as { resetsAt: number }).resetsAt);
  loops.after(sessionId, type, data, e.seq);
  return e;
}

/** A live-only streaming event (token deltas), never stored. */
export const partial = (sessionId: string, data: unknown) => listeners.get(sessionId)?.forEach((fn) => fn({ type: 'partial', data }));

// ---------------------------------------------------------------- notifications
// One machine-wide stream for the phone's background service: only what's worth a notification.
export type Notice =
  | { kind: 'approval'; sessionId: string; title: string; approvalId: string; tool: string; summary: string; canAlways: boolean; simple: boolean }
  | { kind: 'approval_done'; sessionId: string; approvalId: string }
  | { kind: 'done'; sessionId: string; title: string; preview: string; error: boolean; checks?: boolean }; // checks: CI on a pushed branch, not a turn
const noticeListeners = new Set<(n: Notice) => void>();

export function subscribeNotices(fn: (n: Notice) => void) {
  noticeListeners.add(fn);
  // Catch the subscriber up on approvals still waiting (phone was offline / service restarted).
  for (const [approvalId, p] of pending) fn(approvalNotice(p.sessionId, approvalId, p.tool, p.input, p.canAlways ?? !!p.suggestions?.length, p.reason));
  return () => noticeListeners.delete(fn);
}
export const notice = (n: Notice) => noticeListeners.forEach((fn) => fn(n));

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);
function approvalNotice(sessionId: string, approvalId: string, tool: string, input: Record<string, any>, canAlways: boolean, reason?: string): Notice {
  const title = sessions.get(sessionId)?.title ?? 'Session';
  const q = input.questions?.[0]?.question;
  // A tool none of these fit (MCP, a permission request): its whole input, so Allow is never offered on a bare name.
  const named = tool.startsWith('mcp__') ? undefined : tool === 'OpenLink' ? input.host : input.command ?? input.file_path ?? input.pattern ?? input.url ?? input.query ?? q ?? input.plan?.split('\n')[0];
  const arg = String(named ?? (Object.keys(input).length ? JSON.stringify(input) : '')).replace(/\s+/g, ' ');
  const label = tool === 'AskUserQuestion' ? (input.server ? `Question from ${input.server}` : 'Question') : tool === 'ExitPlanMode' ? 'Plan ready' : tool === 'OpenLink' ? 'Open a link' : tool;
  return { kind: 'approval', sessionId, title, approvalId, tool, canAlways,
    // The reason first (a file gets deleted, a sub-agent asks): a collapsed notification shows one line, with Allow under it.
    summary: `${reason ? `${cut(reason, 200)} · ` : ''}${label}${arg ? `: ${cut(arg, 160)}` : ''}`,
    // simple = Allow/Deny right from the notification; cut text gets Open instead (the apps' other choice).
    simple: tool !== 'AskUserQuestion' && tool !== 'ExitPlanMode' && tool !== 'OpenLink' && arg.length <= 160 && (reason?.length ?? 0) <= 200 };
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

type Runner = { q: Query; input: ReturnType<typeof inbox>; idleTimer?: NodeJS.Timeout; lastText?: string;
  limit?: unknown; limited?: boolean; // the last rate_limit_event (sent only when it changes); its last reply was "you've hit your limit"
  told?: string; retrying?: boolean }; // what a hook said this turn; the chat already knows the API isn't answering
const runners = new Map<string, Runner>();

const idleOnes = () => [...runners.keys()].filter((id) => sessions.get(id)?.status !== 'running' && !waitingOn(id).length && !bgTasks(id));
/** Whether one more CLI can start: 'free' = a slot is, 'evict' = an idle one would close for it. */
export const roomFor = () => (runners.size < MAX_LIVE ? 'free' : idleOnes().length ? 'evict' : null);
/** Frees a slot for one more live CLI: closes the longest-idle one, or refuses when all are busy. */
function makeRoom() {
  if (runners.size < MAX_LIVE) return;
  const idle = idleOnes();
  if (!idle.length) throw Object.assign(new Error(`${MAX_LIVE} sessions are already working. Wait for one to finish, or stop one.`), { statusCode: 429 });
  // One with something scheduled last, and then the one whose next run is furthest off: Relay starts it again for that (loops.ts).
  const next = new Map(idle.map((id) => [id, loops.nextRun(id)]));
  idle.sort((a, b) => (next.get(a) === next.get(b) ? 0 : next.get(b)! - next.get(a)!) || (sessions.get(a)?.updated_at ?? 0) - (sessions.get(b)?.updated_at ?? 0));
  stop(idle[0]);
}

/** Its transcript was deleted on the computer (Claude Code's cleanup, a delete there): resuming would fail every time,
 *  so the next turn starts a new conversation, and the chat says so. */
export function forgetDeleted(sessionId: string) {
  const s = sessions.get(sessionId);
  if (s?.agent !== 'claude' || !s.sdk_session_id || transcriptExists(s.sdk_session_id)) return;
  sessions.update(sessionId, { sdk_session_id: null });
  emit(sessionId, 'relay_error', { message: "This conversation was deleted on your computer, so Claude starts fresh from here: it won't remember the messages above." });
}

/** Thinking blocks come with their text (else empty). The setting, not the `thinking` option: that one also turns thinking
 *  on for whoever turned it off, or gave it a budget. */
const SHOW_THINKING = { showThinkingSummaries: true };

function start(sessionId: string): Runner {
  makeRoom();
  forgetDeleted(sessionId);
  const s = sessions.get(sessionId)!;
  const input = inbox();
  const at = pendingRewind(sessionId);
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
      // Fast mode is off in the SDK unless asked for here, whatever the user's own settings say.
      settings: { ...SHOW_THINKING, ...(s.compact_window && { autoCompactWindow: compactValue(s.compact_window) }), ...(s.speed && { fastMode: true }) },
      mcpServers: { relay: relayTools(sessionId) },
      canUseTool: askPhone(sessionId),
      onElicitation: (req, { signal }) => new Promise((resolve) => {
        let card: string | undefined;
        askInput(sessionId, req, resolve, (id) => { card = id; });
        signal.addEventListener('abort', () => { if (card) cancelAsk(card); resolve({ action: 'cancel' }); }, { once: true });
      }),
      allowedTools: ['mcp__relay__start_session', 'mcp__relay__message_session', 'mcp__relay__read_session', 'mcp__relay__send_file'],
      // Rewound from the phone and not run since: the conversation goes on from the kept point (rewind.ts).
      ...(s.sdk_session_id ? { resume: s.sdk_session_id, ...(at && { resumeSessionAt: at }) } : {}),
      enableFileCheckpointing: true, // backups of edited files, so a rewind can put them back
      // What's scheduled in it, as each turn ends (loops.ts). session_crons: newer than the SDK's types.
      hooks: { Stop: [{ hooks: [async (i) => { loops.seen(sessionId, (i as { session_crons?: unknown }).session_crons); return {}; }] }] },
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
      // Only to know a turn a schedule started: never stored.
      if ((m as { type: string }).type === 'command_lifecycle') {
        const c = m as unknown as { state: string; wakeup_source?: string };
        if (c.state === 'started' && c.wakeup_source && loops.fired(sessionId, c.wakeup_source)) void r.q.interrupt().catch(() => {});
        continue;
      }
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
        if (!m.parent_tool_use_id) r.limited = m.error === 'rate_limit';
        r.retrying = false;
      }
      // What Claude Code says beside the conversation (a hook blocked the prompt, or has a message): a quiet note.
      if (m.type === 'system' && m.subtype === 'informational' && (m.level === 'notice' || m.level === 'warning')) {
        const text = m.content.split('\n\nOriginal prompt: ')[0].trim(); // a blocked prompt is quoted back whole: it's right above
        if (text) codex.note(sessionId, (r.told = text));
      }
      // Said at every attempt: once is enough, until something gets through again.
      if (m.type === 'system' && m.subtype === 'api_retry' && !r.retrying) {
        r.retrying = true;
        codex.note(sessionId, `Claude is having trouble reaching its model and keeps trying: ${String(m.error ?? 'no answer').replace(/_/g, ' ')}${m.error_status ? ` (${m.error_status})` : ''}`);
      }
      if (m.type === 'rate_limit_event') r.limit = m.rate_limit_info;
      // An interrupt ends the turn without an assistant message; keep what the phone already saw.
      if (m.type === 'result' && inflight.trim()) { emit(sessionId, 'relay_partial_text', { text: inflight }); inflight = ''; }
      if (m.type === 'system' && m.subtype === 'init' && runners.get(sessionId) === r) sessions.update(sessionId, { sdk_session_id: m.session_id });
      emit(sessionId, m.type, m);
      if (m.type === 'result') {
        const resetsAt = r.limited && m.is_error ? limitReset(r.limit) : null;
        if (resetsAt) loops.limited(sessionId, resetsAt);
        turnEnded(sessionId, r.lastText ?? r.told, m.subtype !== 'success' || !!m.is_error);
        r.lastText = r.told = undefined; // the next turn's own, or none: never this one's again
        r.retrying = false;
        if (resetsAt) emit(sessionId, 'relay_limit', { resetsAt });
        r.limited = false;
        closeWhenIdle(sessionId, r);
      }
    }
  } catch (err) {
    emit(sessionId, 'relay_error', { message: String((err as Error)?.message ?? err) });
    setStatus(sessionId, 'error');
  } finally {
    clearTimeout(r.idleTimer);
    if (runners.get(sessionId) === r) { runners.delete(sessionId); loops.closed(sessionId); }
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
  // A turn a restart cut into keeps the base it had before (keptNow): edits made before the restart stay on its card.
  if (s && s.status !== 'running' && !keptBase.delete(sessionId)) baseIs(sessionId, snapshotOf(s.cwd));
}
// The resolved bases, for keeping over a restart.
const settledBase = new Map<string, Snap>();
const keptBase = new Set<string>();
function baseIs(sessionId: string, p: Promise<Snap>) {
  turnBase.set(sessionId, p);
  calls.delete(sessionId);
  void p.then((v) => { if (turnBase.get(sessionId) === p) settledBase.set(sessionId, v); }, () => {});
}

/** Snapshot again and, if the turn changed files, add a relay_changes card. The new tree is the next queued turn's base. */
export function turnChanges(sessionId: string) {
  const base = turnBase.get(sessionId);
  if (!base) return;
  const next: Promise<Snap> = base.then((b) => b && snapshot(b.root).then((tree) => ({ root: b.root, tree }))).catch(() => null);
  baseIs(sessionId, next);
  void Promise.all([base, next]).then(async ([a, b]) => {
    if (!a || !b || a.tree === b.tree) return;
    const c = await treeDiff(a.root, a.tree, b.tree);
    if (c.files.length) emit(sessionId, 'relay_changes', { root: a.root, from: a.tree, to: b.tree, ...c });
  }).catch(() => {});
}

// ---------------------------------------------------------------- per-call changes
// A Bash call (Codex commands arrive as Bash too) that changed files gets a relay_tool_changes event, so the chat shows
// it as an edit. Evidence, not guesswork: the repo is snapshotted when its result comes in and diffed against the
// snapshot before it (the turn's base or the previous Bash call's), minus files the edit tools wrote meanwhile.
// ponytail: the window is "since the last snapshot", so a change made meanwhile by someone else (the user's editor,
// another session in the same repo) lands on the call too. Calls are skipped, never guessed, when the window held
// a tool that may write elsewhere (Agent, MCP...) or a later call started before the snapshot was taken.
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const QUIET_TOOLS = new Set(['Bash', 'Read', 'Grep', 'Glob', 'LS', 'WebFetch', 'WebSearch', 'GenerateImage', 'Wait', 'TodoWrite', 'ToolSearch', 'Skill', 'BashOutput',
  'TaskOutput', 'KillShell', 'TaskList', 'TaskGet', 'TaskCreate', 'TaskUpdate', 'AskUserQuestion', 'ExitPlanMode', 'EnterPlanMode', ...EDIT_TOOLS]);
const SLOW_SNAPSHOT_MS = 1500;
type Calls = { last: Promise<Snap>; bash: Set<string>; theirs: Set<string>; edited: string[]; uses: number; unknown: boolean };
const calls = new Map<string, Calls>();
const slowRepo = new Set<string>(); // sessions whose repo snapshots too slowly to take one per call

function trackCalls(sessionId: string, type: string, data: any) {
  const content = data?.message?.content;
  const base = turnBase.get(sessionId);
  if (!Array.isArray(content) || !base || slowRepo.has(sessionId)) return;
  let c = calls.get(sessionId);
  if (!c) calls.set(sessionId, (c = { last: base, bash: new Set(), theirs: new Set(), edited: [], uses: 0, unknown: false }));
  for (const b of content) {
    if (type === 'assistant' && b?.type === 'tool_use') {
      c.uses++;
      if (b.name === 'Bash' && !data.parent_tool_use_id) c.bash.add(b.id);
      else if (b.name === 'Bash') { c.unknown = true; c.theirs.add(b.id); } // a subagent's command: not ours to show, for as long as it runs
      else if (!QUIET_TOOLS.has(b.name)) c.unknown = true;
      const p = EDIT_TOOLS.has(b.name) ? b.input?.file_path ?? b.input?.notebook_path : undefined;
      if (typeof p === 'string') c.edited.push(p);
      if (EDIT_TOOLS.has(b.name) && b.input?.old_path && b.input.new_path) c.edited.push(b.input.old_path, b.input.new_path); // a Codex rename
    } else if (type === 'user' && b?.type === 'tool_result' && c.theirs.delete(b.tool_use_id)) c.unknown = true;
    else if (type === 'user' && b?.type === 'tool_result' && c.bash.delete(b.tool_use_id)) callDone(sessionId, c, b.tool_use_id);
  }
}

function callDone(sessionId: string, c: Calls, id: string) {
  const { uses } = c, unknown = c.unknown || c.theirs.size > 0, edited = c.edited.splice(0);
  c.unknown = false;
  const prev = c.last;
  const next: Promise<Snap> = prev.then((b) => {
    if (!b) return null;
    const t0 = Date.now();
    return snapshot(b.root).then((tree) => { if (Date.now() - t0 > SLOW_SNAPSHOT_MS) slowRepo.add(sessionId); return { root: b.root, tree }; });
  }).catch(() => null);
  c.last = next;
  void Promise.all([prev, next]).then(async ([a, b]) => {
    if (!a || !b || a.tree === b.tree || unknown || c.uses !== uses) return;
    const cwd = sessions.get(sessionId)?.cwd ?? a.root;
    const real = (p: string) => { try { return realpathSync(p); } catch { return p; } };
    const skip = new Set(edited.map((p) => relative(a.root, real(resolve(cwd, p))).split('\\').join('/')));
    const d = await treeDiff(a.root, a.tree, b.tree);
    const files = d.files.filter((f) => !skip.has(f.path) && !(f.old && skip.has(f.old)));
    if (files.length) emit(sessionId, 'relay_tool_changes', { id, root: a.root, from: a.tree, to: b.tree, files, ...(d.truncated && { truncated: true }) });
  }).catch(() => {});
}

/** A turn finished (either agent): idle, tell the parent session, notify the phone. there: it's the computer's own, so neither. */
export function turnEnded(sessionId: string, lastText: string | undefined, failed: boolean, there = false) {
  const quiet = loops.quiet(sessionId, failed) || there;
  turnChanges(sessionId);
  setStatus(sessionId, 'idle');
  if (quiet) return;
  reportToParent(sessionId, lastText, failed);
  notice({ kind: 'done', sessionId, title: sessions.get(sessionId)?.title ?? 'Session', preview: (lastText ?? '').slice(0, 300), error: failed });
}

/**
 * Picks up messages added to the session's transcript outside Relay (desktop app, terminal) since the last look:
 * they're added to the chat, and Relay's idle CLI, which holds the older chat in memory, is closed so the next
 * prompt resumes from the file. Relay's own lines (entrypoint sdk-*) are skipped.
 */
// Renamed on the phone: the title it had. A Claude Code that still holds that one in memory writes it back after its
// next turn; that's not a rename there. ponytail: in memory, and renaming it back on the computer to that very title
// is ignored until it's renamed to something else.
const phoneRenamed = new Map<string, string>();
export const renamedOnPhone = (sessionId: string, old: string) => phoneRenamed.set(sessionId, old);
/** A title read from the transcript: renamed on the computer, unless it's Relay's own CLI's or the old one written back. */
function takeTitle(sessionId: string, title: string) {
  const now = sessions.get(sessionId)?.title;
  if (title === now || isLive(sessionId) || title === phoneRenamed.get(sessionId)) return;
  phoneRenamed.delete(sessionId);
  sessions.update(sessionId, { title: title.slice(0, 120) });
}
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
    const chunk = buf.subarray(0, end).toString('utf8');
    await seeComputerRewind(sessionId, file, from, chunk, emit).catch(() => {});
    const ev = transcriptEvents(chunk, s.sdk_session_id, true);
    // A title line is metadata, not something said there: Claude Code re-appends it after its turns (Relay's own CLI
    // too, with no entrypoint to tell it by), so only what was said there closes Relay's idle copy.
    if (ev.some((e) => e.type !== 'relay_title') && sessions.get(sessionId)?.status !== 'running' && !bgTasks(sessionId)) stop(sessionId);
    for (const e of ev) {
      // The model the computer runs it on (a session brought in before its first reply guessed one): Relay continues on
      // it. Same family, same model: "opus[1m]" stays.
      const m = e.type === 'assistant' ? String(e.data.message?.model ?? '') : '';
      const alias = ['opus', 'sonnet', 'haiku', 'fable'].find((a) => m.includes(a));
      if (alias && !String(sessions.get(sessionId)?.model ?? '').startsWith(alias)) sessions.update(sessionId, { model: alias });
      if (e.type === 'relay_title') takeTitle(sessionId, String(e.data.title));
      else if (e.type === 'relay_wake') loops.fired(sessionId, e.data.source, e.data.prompt);
      else if (!isEcho(sessionId, e)) emit(sessionId, e.type, withImages(e));
    }
  })().catch(() => {}).finally(() => syncing.delete(sessionId));
  syncing.set(sessionId, p);
  return p;
}

/** A transcript prompt's pasted images, stored as uploads the chat can show. */
export const withImages = (e: TranscriptEvent) => (e.images ? { ...e.data, images: saveImages(e.images) } : e.data);

// Prompts the phone sent through the bridge are shown at once; their copy in the transcript is then skipped.
// One that waits on the computer (sent mid-turn, or held by a Stop there) is marked queued in the apps until its copy lands
// (relay_unqueued {seq}): they then draw it where it ran.
type Echo = { text: string; seq?: number; queued?: boolean };
const echoes = new Map<string, Echo[]>();
export const expectEcho = (sessionId: string, text: string, seq?: number, queued?: boolean) =>
  echoes.set(sessionId, [...(echoes.get(sessionId) ?? []), { text, seq, queued }].slice(-20));
// By seq when the caller knows it: two prompts with the same words ("yes", "yes") are still two.
function takeEcho(sessionId: string, text: string, seq?: number) {
  const l = echoes.get(sessionId), i = l?.findIndex((x) => (seq == null ? x.text === text : x.seq === seq)) ?? -1;
  return i < 0 ? null : l!.splice(i, 1)[0];
}
/** The computer turned the prompt down: a queued one stops waiting where it is. */
export const forgetEcho = (sessionId: string, text: string, seq?: number) => {
  const x = takeEcho(sessionId, text, seq);
  if (x?.queued) emit(sessionId, 'relay_unqueued', { seq: x.seq, dropped: true });
};
/** Kept waiting on the computer (a Stop there holds it): marked queued, if it wasn't already. Its seq, if known. */
export function holdEcho(sessionId: string, text: string, seq?: number) {
  const x = echoes.get(sessionId)?.find((e) => (seq ? e.seq === seq : e.text === text));
  if (x && !x.queued && x.seq) { x.queued = true; emit(sessionId, 'relay_queued', { seq: x.seq }); }
  return x?.seq;
}
/** It won't land in the transcript as a copy: run by Relay itself (seq set) or cancelled. */
export function settleEcho(sessionId: string, text: string, how: 'ran' | 'cancelled', seq?: number) {
  const x = takeEcho(sessionId, text, seq);
  if (x?.queued) emit(sessionId, 'relay_unqueued', { seq: x.seq, ...(how === 'cancelled' && { cancelled: true }) });
}
/** Several in a row the engine merged into one line ("A\nB": the desktop app's engine, given them mid-turn). */
function takeMerged(sessionId: string, text: string) {
  const l = echoes.get(sessionId) ?? [];
  for (let i = 0; i < l.length; i++)
    for (let j = i + 1, all = l[i].text; j < l.length && text.startsWith(all); j++)
      if ((all += `\n${l[j].text}`) === text) return l.splice(i, j - i + 1);
  return [];
}
function isEcho(sessionId: string, e: TranscriptEvent) {
  if (e.type !== 'relay_prompt' || e.typedThere) return false; // the same words typed on the computer are its own prompt
  const text = (e.data as { text: string }).text.trim(), x = takeEcho(sessionId, text);
  const all = x ? [x] : takeMerged(sessionId, text);
  for (const y of all) if (y.queued) emit(sessionId, 'relay_unqueued', { seq: y.seq });
  return all.length > 0;
}

/** Closes Relay's own idle CLI for the session (a computer took it over); a running turn or background task keeps it. */
// busyElsewhere: the running turn is the computer's (bridge), not this CLI's, so "running" doesn't hold it.
export function release(sessionId: string, busyElsewhere = false) {
  if (!runners.has(sessionId) || (!busyElsewhere && sessions.get(sessionId)?.status === 'running') || bgTasks(sessionId)) return false;
  stop(sessionId);
  return true;
}

/** Background tasks (workflows, agents, commands) still running in the session's live CLI, or left running in Codex (which tells each one's end). */
export const bgTasks = (sessionId: string) =>
  runners.has(sessionId) || sessions.get(sessionId)?.agent === 'codex' ? tasksOf(sessionId).filter((t) => t.status === 'running' || t.status === 'pending').length : 0;
/** Of those, workflows: Home names them ("Workflow running…") rather than counting tasks. */
export const bgWorkflows = (sessionId: string) =>
  runners.has(sessionId) ? tasksOf(sessionId).filter((t) => t.type === 'local_workflow' && (t.status === 'running' || t.status === 'pending')).length : 0;

/**
 * Closes the CLI after IDLE_CLOSE_MS without a turn, but never while a background task still runs in it: closing
 * would kill the task, and its result (which starts the next turn on its own) would never come. Nor with something
 * scheduled in it. Checks again later.
 */
function closeWhenIdle(sessionId: string, r: Runner) {
  clearTimeout(r.idleTimer);
  r.idleTimer = setTimeout(() => {
    if (runners.get(sessionId) !== r) return;
    if (bgTasks(sessionId) || loops.nextRun(sessionId) < Infinity) closeWhenIdle(sessionId, r);
    else stop(sessionId);
  }, IDLE_CLOSE_MS);
}

function stop(sessionId: string) {
  const r = runners.get(sessionId);
  if (!r) return;
  runners.delete(sessionId);
  clearTimeout(r.idleTimer);
  r.q.close();
  loops.closed(sessionId);
}
/** Starts the session's CLI with nothing to say, for the jobs it brings back (loops.ts). */
export const wake = (sessionId: string) => closeWhenIdle(sessionId, runners.get(sessionId) ?? start(sessionId));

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

// shown: the chat already has this prompt (it waited for a computer that went away). files: attached on the phone (attach.ts).
export function sendPrompt(sessionId: string, text: string, from: 'user' | 'child' = 'user', images: Image[] = [], shown = false, files: Upload[] = []): void {
  const busy = rewinding.get(sessionId);
  if (busy) return void busy.then(() => sendPrompt(sessionId, text, from, images, shown, files))
    .catch((e) => emit(sessionId, 'relay_error', { message: `Couldn't send "${cut(text, 80)}" after the rewind: ${(e as Error).message}` }));
  // Open in a terminal or the desktop app with the Relay mod: it runs there. Starting our own CLI on it would make a
  // second copy of the session that drifts from the one on the computer.
  if (!shown && bridge.sendToBridge(sessionId, text, images, from, files)) return;
  turnStarting(sessionId);
  const note = /^\s*\/[\w.:-]+(\s|$)/.test(text) ? '' : takeNotes(sessionId); // a /command has to come first: the notes wait for the next prompt
  const shownAs = { text, from, ...(images.length ? { images } : {}), ...(files.length ? { files } : {}) };
  if (sessions.get(sessionId)?.agent === 'codex') {
    if (from === 'user') codex.dropCards(sessionId);
    const cid = randomUUID(); // names the message in Codex's history, so a rewind finds its turn
    if (!shown) emit(sessionId, 'relay_prompt', { ...shownAs, cid, own: true }); // own: sent from here, so a restart can tell it never arrived
    setStatus(sessionId, 'running');
    void codex.send(sessionId, note + withFiles(from === 'user' ? withMentions(text, sessionId) : text, files), images, cid, from === 'user');
    return;
  }
  const r = runners.get(sessionId) ?? start(sessionId);
  clearTimeout(r.idleTimer);
  if (!shown) emit(sessionId, 'relay_prompt', shownAs);
  setStatus(sessionId, 'running');
  // Only text the user typed may pull other sessions' transcripts in; reports from sub-sessions stay as written.
  const body = note + withFiles(from === 'user' ? withSkills(withMentions(text, sessionId), text, sessions.get(sessionId)?.cwd ?? '') : text, files);
  const content = images.length
    ? [...images.map((i) => ({ type: 'image' as const, source: { type: 'base64' as const, media_type: i.media_type as 'image/png', data: readFileSync(uploadPath(i)).toString('base64') } })),
       ...(body ? [{ type: 'text' as const, text: body }] : [])]
    : body;
  // origin human: the desktop app draws a prompt's bubble only for human turns; without it, a prompt sent from the phone is invisible there.
  r.input.push({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, ...(from === 'user' && { origin: { kind: 'human' as const } }) });
}

// ---------------------------------------------------------------- after a restart
// Relay's Claude Code processes talk to it over pipes, so they end with it (a restart, a crash, a deploy): the turn they
// were in stops where it was, and prompts queued behind it never run. Relay tells the chat and carries on.

/** Prompts a transcript queued that never ran: enqueued after the last turn began (its dequeue) and not folded into it
 *  (remove). Text only (an image prompt can't be sent again from here), not a background task's report (that task
 *  died with the process), and from the last day. ponytail: two prompts queued behind one turn and the restart during
 *  the first one's turn: the second isn't seen (it was queued before that dequeue); a stale queue from an old exit
 *  would otherwise throw the order off. */
export function unsent(jsonl: string, now = Date.now()): string[] {
  let q: { content: unknown; at: number }[] = [];
  for (const line of jsonl.split('\n')) {
    if (!line.includes('"queue-operation"')) continue;
    let o: { operation?: string; content?: unknown; timestamp?: string };
    try { o = JSON.parse(line); } catch { continue; }
    if (o.operation === 'enqueue') q.push({ content: o.content, at: Date.parse(o.timestamp ?? '') || now });
    else if (o.operation === 'dequeue' || o.operation === 'popAll') q = [];
    else if (o.operation === 'remove') { const i = q.findIndex((x) => x.content === o.content); if (i >= 0) q.splice(i, 1); }
  }
  return q.filter((x) => typeof x.content === 'string' && x.content.trim() && !x.content.startsWith('<task-notification>') && now - x.at < 86_400_000)
    .map((x) => x.content as string);
}

const RESUME = "[Relay restarted on the user's computer while you were working, which stopped you mid-turn: a command running then was killed. Carry on from where you left off.]";

/** What Codex gets to go on after a restart: RESUME for a turn it cut off, then the prompts that never reached it. The chat is told. */
function codexGoesOn(id: string, { ok, cut, unsent, tries, error }: codex.LeftOver): codex.Message[] {
  const s = sessions.get(id), n = unsent.length;
  if (!s || (ok && !n)) return [];
  const them = n === 1 ? 'the message you sent' : `the ${n} messages you sent`;
  // Once by itself: cut off again before it finished, it may be what brings Relay down (the machine ran out of memory).
  if ((cut || n) && !error && !s.archived && !tries) {
    const cid = randomUUID();
    emit(id, 'relay_error', { restart: true, cid, message: cut ? `Relay restarted while Codex was working, which stopped it mid-turn. It carries on from there${n ? `, then answers ${them} meanwhile` : ''}.`
      : `Relay restarted before Codex got ${them}. It gets ${n === 1 ? 'it' : 'them'} now.` });
    turnStarting(id);
    setStatus(id, 'running');
    return [...(cut ? [{ text: RESUME, images: [], cid, typed: false }] : []),
      ...unsent.map((p) => ({ text: withFiles(p.from === 'user' ? withMentions(p.text, id) : p.text, p.files ?? []), images: p.images ?? [], cid: p.cid, typed: p.from === 'user' }))];
  }
  if (!n && !error && loops.goalOn(id)) { // its own turn: Codex starts the next one by itself
    emit(id, 'relay_error', { restart: true, message: 'Relay restarted while Codex was working on its goal, which stopped that turn. Codex goes on with the goal.' });
    return [];
  }
  emit(id, 'relay_error', { restart: true, message: ok ? `Relay restarted before Codex got ${them}. Send ${n === 1 ? 'it' : 'them'} again.`
    : `Relay restarted while Codex was working, which stopped it${tries ? ' again after it had carried on by itself, so it waits for you now' : ''}. ${error ? `${error} ` : ''}Send a message to carry on${n ? ` (${them} last did not run)` : ''}.` });
  if (!ok && !codex.isWorking(id)) setStatus(id, 'idle');
  return [];
}

/** Sessions whose turn a restart cut off (db.cutOff): the chat says so, and it goes on, with what was queued. */
export async function resumeCutOff(ids: string[], send = sendPrompt) {
  const codexTurns: Promise<unknown>[] = [];
  for (const id of ids) {
    const s = sessions.get(id);
    if (!s) continue;
    // The computer's own turn (bridged): it never stopped. Its mod reports it running again at its next poll.
    if (s.agent === 'claude' && s.sdk_session_id && heldOnComputer(s.sdk_session_id)) continue;
    if (s.agent !== 'claude') {
      // Codex is a server of its own: its turn may still run, or have finished meanwhile.
      codexTurns.push(codex.pickUp(id, (left) => codexGoesOn(id, left)));
      continue;
    }
    const file = s.sdk_session_id ? await transcriptFile(s.sdk_session_id) : null;
    const queued = file ? unsent(await readFile(file, 'utf8').catch(() => '')).filter((x) => !loops.isPrompt(id, x)) : [];
    emit(id, 'relay_error', { restart: true, message: `Relay restarted while Claude was working, which stopped it mid-turn. It carries on from there${queued.length ? `, then answers the ${queued.length === 1 ? 'message' : `${queued.length} messages`} you sent meanwhile` : ''}.` });
    try { send(id, [RESUME, ...queued].join('\n\n'), 'child', [], true); }
    catch (e) {
      emit(id, 'relay_error', { message: `Couldn't carry on: ${(e as Error).message}. Send a message to try again${queued.length ? ' (the ones you sent meanwhile did not run)' : ''}.` });
      setStatus(id, 'idle');
    }
  }
  await Promise.all(codexTurns);
}

/** What a restart would otherwise forget here: prompts shown before their transcript copy lands (else they show twice),
 *  and the repo as each running turn found it. index.ts writes it as Relay stops and gives it back as it starts. */
export function keptNow() {
  return { echoes: Object.fromEntries(echoes), bases: Object.fromEntries([...settledBase].filter(([id]) => sessions.get(id)?.status === 'running')) };
}
/** Writes what a restart keeps (bridge.waitingNow, keptNow) to `file` now and each `ms` it changed, not only as Relay
 *  stops: a crash gets no chance to write, and would lose them. Returns the write, for the clean stop. */
// ponytail: a crash right after a computer took a prompt can hand it over again; save on each change if that bites.
export function keepSaving(file: string, ms = 1000) {
  let last = '';
  const save = () => {
    const now = JSON.stringify({ waiting: bridge.waitingNow(), runner: keptNow() });
    if (now === last) return;
    try { writeFileSync(`${file}.tmp`, now, { mode: 0o600 }); renameSync(`${file}.tmp`, file); last = now; } catch { /* best effort */ }
  };
  save();
  setInterval(save, ms).unref();
  return save;
}
export function restoreKept(k: { echoes?: Record<string, Echo[]>; bases?: Record<string, Snap> }) {
  for (const [id, l] of Object.entries(k.echoes ?? {})) if (Array.isArray(l) && sessions.get(id)) echoes.set(id, l);
  for (const [id, b] of Object.entries(k.bases ?? {})) if (sessions.get(id)) { turnBase.set(id, Promise.resolve(b)); keptBase.add(id); }
}

/** Prompts the apps show as queued for a computer that nothing settled, and that the restart didn't keep (a crash, or
 *  a Relay older than this): nobody has them, so they stop showing as queued and the chat says to send them again. */
export function dropLost(kept: Set<number>) {
  const lost = new Map<string, number[]>();
  for (const r of unsettledQueued()) if (!kept.has(r.seq)) lost.set(r.session_id, [...(lost.get(r.session_id) ?? []), r.seq]);
  for (const [id, seqs] of lost) {
    for (const seq of seqs) emit(id, 'relay_unqueued', { seq, dropped: true });
    emit(id, 'relay_error', { message: `Relay restarted before your computer took ${seqs.length === 1 ? 'a message' : `${seqs.length} messages`} you sent. Send ${seqs.length === 1 ? 'it' : 'them'} again.` });
  }
}

/** Relay restarted: every Claude it ran went with it (relay.service kills the whole group), and their background
 *  commands, subagents and workflows with them. One still marked running would stay "running" with a Stop that does
 *  nothing: it's marked stopped. Called at startup, before any CLI runs again. */
export function stopLostTasks() {
  for (const s of sessions.list()) if (s.agent !== 'codex') // Codex's may still run: codex.regainAll
    for (const t of tasksOf(s.id))
      if (t.status === 'running' || t.status === 'pending')
        emit(s.id, 'system', { type: 'system', subtype: 'task_notification', task_id: t.id, status: 'stopped', summary: 'Stopped: Relay restarted' });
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
  limit.cancel(sessionId);
  loops.stopped(sessionId);
  if (sessions.get(sessionId)?.agent === 'codex') return codex.interrupt(sessionId);
  await runners.get(sessionId)?.q.interrupt();
}

// What a session's relay tools may touch: its own sub-sessions (any depth) and sessions the user tagged in it.
// Never a session whose permission mode is looser than the caller's, so a tricked session can't borrow bypass.
export const RANK: Record<string, number> = { plan: 0, default: 1, acceptEdits: 2, auto: 3, bypassPermissions: 4 };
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
  if (sessions.get(c.parent_id)!.archived) return; // put away: its card is enough, a new turn would run unseen
  try { sendPrompt(c.parent_id, `[Sub-session "${c.title}" (${childId}) ${error ? 'stopped with an error' : 'finished'}]\n\n${text ?? '(no final message)'}`, 'child'); }
  catch (e) { emit(c.parent_id, 'relay_error', { message: `Couldn't wake this session for a sub-session report: ${(e as Error).message}` }); }
}

// ---------------------------------------------------------------- approvals
// Anything the permission mode doesn't auto-allow lands here and waits for the phone.
type Pending = {
  sessionId: string; tool: string; input: Record<string, unknown>; suggestions?: PermissionUpdate[]; resolve: (r: PermissionResult) => void;
  canAlways?: boolean; reason?: string; respond?: (a: Answer) => void; // Codex: the phone's answer goes back as-is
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

/** An approval asked by Codex (or any non-SDK source): shown and notified like Claude's. Returns its id.
 *  reason: what the input alone doesn't say (a file is deleted, a sub-agent asks).
 *  again: the id of one the chat already shows (it was open when Relay stopped): it can be answered again. */
export function ask(sessionId: string, tool: string, input: Record<string, unknown>, canAlways: boolean, respond: (a: Answer) => void, reason?: string, again?: string): string {
  const id = again ?? randomUUID();
  pending.set(id, { sessionId, tool, input, canAlways, reason, respond, resolve: () => {} });
  if (again) return id;
  notice(approvalNotice(sessionId, id, tool, input, canAlways, reason));
  emit(sessionId, 'relay_approval', { id, tool, input, canAlways, ...(reason && { reason }) });
  return id;
}
/** An MCP server's request for input (elicit.ts), Claude's or Codex's: on a card, asked again while the answer won't do.
 *  showing: the id of the card now up. One the phone can't answer is declined, and the chat says so. */
export function askInput(sessionId: string, p: Elicit, reply: (r: Reply) => void, showing: (id: string) => void) {
  const c = elicitCard(p);
  if (!c) {
    emit(sessionId, 'relay_error', { message: `The MCP server ${p.serverName ?? ''} asked for input Relay can't show${p.message ? ` ("${cut(p.message, 200)}")` : ''}, so it was declined.`.replace('  ', ' ') });
    return reply({ action: 'decline' });
  }
  const show = (wrong?: string) => showing(ask(sessionId, c.tool, c.input, false, (a) => {
    const r = c.read(a);
    if ('wrong' in r) show(r.wrong); else reply(r);
  }, [wrong, c.reason].filter(Boolean).join('\n') || undefined));
  show();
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
export async function applySettings(sessionId: string, p: { model?: string; permission_mode?: string; effort?: string | null; compact_window?: string | null; speed?: string | null }) {
  // A Codex turn begun under a looser mode is stopped before the chat shows the new one.
  if (sessions.get(sessionId)?.agent === 'codex') await codex.changed(sessionId, p);
  const q = runners.get(sessionId)?.q;
  if (q) {
    if (p.model) await q.setModel(p.model);
    if (p.permission_mode) await q.setPermissionMode(p.permission_mode as PermissionMode);
    const flags: Record<string, unknown> = {};
    if (p.effort !== undefined) flags.effortLevel = p.effort;
    if (p.compact_window !== undefined) flags.autoCompactWindow = p.compact_window ? compactValue(p.compact_window) : null;
    if (p.speed !== undefined) flags.fastMode = !!p.speed;
    if (Object.keys(flags).length) await q.applyFlagSettings(flags as never);
  }
  // An older web app can't draw a change it has no words for, so a speed alone goes with its model.
  emit(sessionId, 'relay_settings', p.speed !== undefined ? { model: sessions.get(sessionId)?.model, ...p } : p);
}

export type BtwTurn = { q: string; a: string };

/**
 * Side question ("by the way"): a throwaway fork of the transcript, nothing saved, so the session itself (running or
 * not) never sees it. Earlier side Q&A is replayed in the prompt. Same system prompt, settings, tools and MCP servers
 * as the session (start()), so it reads the session's prompt cache instead of writing the whole conversation again;
 * the instructions ride in the prompt for the same reason. Tools stay listed but every call is refused by an SDK hook
 * (runs before permission rules; the user's own hooks are off here).
 */
const BTW_DENY = { hookSpecificOutput: { hookEventName: 'PreToolUse' as const, permissionDecision: 'deny' as const,
  permissionDecisionReason: 'Tools are off in side questions: answer from the conversation so far.' } };

export async function btw(sessionId: string, text: string, history: BtwTurn[]): Promise<string> {
  const s = sessions.get(sessionId)!;
  if (!s.sdk_session_id) throw new Error('Nothing to ask about yet: send a first message in this session');
  const prior = history.map((h) => `Earlier side question: ${h.q}\nYour answer: ${h.a}`).join('\n\n');
  const prompt = '[Side question: the main work carries on separately. Answer directly and concisely from the conversation so far. ' +
    'Tools are off here, so do not offer to run or change anything.]\n\n' + (prior ? `${prior}\n\nNew side question: ` : '') + text;
  if (s.agent === 'codex') return codex.sideAnswer(s, prompt);
  const q = query({
    prompt,
    options: {
      cwd: s.cwd,
      model: s.model,
      ...(s.effort ? { effort: s.effort as EffortLevel } : {}),
      pathToClaudeCodeExecutable: CLAUDE,
      resume: s.sdk_session_id,
      forkSession: true,
      persistSession: false,
      settingSources: ['user', 'project'],
      systemPrompt: { type: 'preset', preset: 'claude_code' },
      env: { ...process.env, RELAY_SESSION: '1' },
      mcpServers: { relay: relayTools(sessionId) },
      settings: { ...SHOW_THINKING, disableAllHooks: true, ...(s.speed && { fastMode: true }) }, // fast and standard have separate caches
      hooks: { PreToolUse: [{ hooks: [async () => BTW_DENY] }] },
      maxTurns: 3, // a refused tool call costs a turn; the answer comes in the next
    },
  });
  for await (const m of q as AsyncIterable<SDKMessage>) {
    if (m.type !== 'result') continue;
    if (m.subtype === 'success' && !m.is_error && m.num_turns === 0 && !m.result) continue; // model-less result the CLI sends first
    if (m.subtype !== 'success' || m.is_error) throw new Error(`side chat failed: ${('errors' in m && m.errors?.join('; ')) || m.subtype}`);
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
    // Not while Claude Code on the computer holds it: a second CLI there writes into its transcript and ends its turn.
    const sdk = sessions.get(sessionId)?.sdk_session_id;
    if (!sdk || heldOnComputer(sdk)) return null;
    closeWhenIdle(sessionId, r = start(sessionId));
  }
  const q = r.q;
  const u = await q.getContextUsage({ detail: 'summary' });
  return { totalTokens: u.totalTokens, maxTokens: u.maxTokens, percentage: u.percentage, model: u.model,
    categories: u.categories.map((c) => ({ name: c.name, tokens: c.tokens, kind: c.kind })) };
}

export async function stopTask(sessionId: string, taskId: string) {
  if (sessions.get(sessionId)?.agent === 'codex') return codex.stopTask(sessionId, taskId);
  const q = runners.get(sessionId)?.q;
  if (!q) return false;
  await q.stopTask(taskId);
  return true;
}

/** For a rewind: Relay's own CLI for the session closes (the next one resumes at the rewind); false while it can't. */
export function closeOwn(sessionId: string) {
  if (bgTasks(sessionId)) return false;
  if (runners.has(sessionId)) stop(sessionId);
  return true;
}

/** Another Claude Code took the conversation over (issue 58: continued in a background session from the agents view):
 *  Relay's own copy ends, mid-turn too (interrupted first, so its tool call stops), background tasks with it. Two
 *  copies would both act on one conversation. False = it had none. */
export function handOver(sessionId: string) {
  const r = runners.get(sessionId);
  if (!r) return false;
  runners.delete(sessionId);
  clearTimeout(r.idleTimer);
  loops.closed(sessionId);
  if (sessions.get(sessionId)?.status !== 'running') { r.q.close(); return true; }
  // ponytail: an interrupt that never answers (a stuck CLI) is cut short after 3 s; the close kills it either way.
  void Promise.race([r.q.interrupt(), new Promise((ok) => setTimeout(ok, 3000))]).catch(() => {}).finally(() => r.q.close());
  return true;
}

export const isLive = (sessionId: string) => runners.has(sessionId) || codex.isLive(sessionId);
