import { query, type Query, type SDKMessage, type SDKUserMessage, type PermissionMode, type EffortLevel } from '@anthropic-ai/claude-agent-sdk';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { sessions, events, type Event } from './db.js';

// Symlink, not its target: Claude Code auto-updates swap the target.
export const CLAUDE = process.env.CLAUDE_BIN ?? join(homedir(), '.local/bin/claude');
const IDLE_CLOSE_MS = 30 * 60_000;

type Listener = (e: Event | { type: 'partial'; data: unknown }) => void;
const listeners = new Map<string, Set<Listener>>();

export function subscribe(sessionId: string, fn: Listener) {
  let set = listeners.get(sessionId);
  if (!set) listeners.set(sessionId, (set = new Set()));
  set.add(fn);
  return () => set.delete(fn);
}

function emit(sessionId: string, type: string, data: unknown) {
  const e = events.append(sessionId, type, data);
  listeners.get(sessionId)?.forEach((fn) => fn(e));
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

type Runner = { q: Query; input: ReturnType<typeof inbox>; idleTimer?: NodeJS.Timeout };
const runners = new Map<string, Runner>();

function start(sessionId: string): Runner {
  const s = sessions.get(sessionId)!;
  const input = inbox();
  const q = query({
    prompt: input,
    options: {
      cwd: s.cwd,
      model: s.model,
      permissionMode: s.permission_mode as PermissionMode,
      allowDangerouslySkipPermissions: s.permission_mode === 'bypassPermissions',
      pathToClaudeCodeExecutable: CLAUDE,
      settingSources: ['user', 'project'],
      systemPrompt: { type: 'preset', preset: 'claude_code' },
      includePartialMessages: true,
      ...(s.effort ? { effort: s.effort as EffortLevel } : {}),
      ...(s.compact_window ? { settings: { autoCompactWindow: compactValue(s.compact_window) } } : {}),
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
      if (m.type === 'stream_event') {
        // Token deltas are live-only; the full assistant message is persisted when it lands.
        const ev = m.event;
        if (ev.type === 'message_start') inflight = '';
        else if (ev.type === 'content_block_delta' && ev.delta.type === 'text_delta') inflight += ev.delta.text;
        listeners.get(sessionId)?.forEach((fn) => fn({ type: 'partial', data: ev }));
        continue;
      }
      if (m.type === 'assistant') inflight = '';
      // An interrupt ends the turn without an assistant message; keep what the phone already saw.
      if (m.type === 'result' && inflight.trim()) { emit(sessionId, 'relay_partial_text', { text: inflight }); inflight = ''; }
      if (m.type === 'system' && m.subtype === 'init') sessions.update(sessionId, { sdk_session_id: m.session_id });
      emit(sessionId, m.type, m);
      if (m.type === 'result') {
        setStatus(sessionId, 'idle');
        r.idleTimer = setTimeout(() => stop(sessionId), IDLE_CLOSE_MS);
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

function setStatus(sessionId: string, status: string) {
  sessions.update(sessionId, { status });
  emit(sessionId, 'relay_status', { status });
}

function stop(sessionId: string) {
  const r = runners.get(sessionId);
  runners.delete(sessionId);
  r?.q.close();
}

export function sendPrompt(sessionId: string, text: string) {
  const r = runners.get(sessionId) ?? start(sessionId);
  clearTimeout(r.idleTimer);
  emit(sessionId, 'relay_prompt', { text });
  setStatus(sessionId, 'running');
  r.input.push({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null });
}

export async function interrupt(sessionId: string) {
  await runners.get(sessionId)?.q.interrupt();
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

/** Context window breakdown, only while the CLI for this session is running. */
export async function contextUsage(sessionId: string) {
  const q = runners.get(sessionId)?.q;
  if (!q) return null;
  const u = await q.getContextUsage({ detail: 'summary' });
  return { totalTokens: u.totalTokens, maxTokens: u.maxTokens, percentage: u.percentage, model: u.model,
    categories: u.categories.map((c) => ({ name: c.name, tokens: c.tokens, kind: c.kind })) };
}

export const isLive = (sessionId: string) => runners.has(sessionId);
