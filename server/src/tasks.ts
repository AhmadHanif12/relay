import { existsSync, readdirSync, statSync, openSync, readSync, closeSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { events, sessions } from './db.js';

// Subagents and background commands ("tasks") as Claude Code reports them in the session's stream:
// system task_started / task_progress / task_updated / task_notification, folded by task_id.
export type Task = {
  id: string; toolUseId?: string; description: string; type?: string; subagentType?: string; backgrounded: boolean;
  status: string; activity?: string; summary?: string; error?: string; lastTool?: string;
  tokens?: number; toolUses?: number; durationMs?: number; startSeq: number; endTime?: number;
  outputFile?: string; // where the computer's Claude Code writes it (after /clear, not under the session's own id)
};

/** `live` false = the CLI for this session is gone (idle-closed or server restart), so nothing can still be running. */
export function tasksOf(sessionId: string, live = true): Task[] {
  const map = new Map<string, Task>();
  let listed: { seq: number; ids: Set<string> } | null = null; // the CLI's latest full list of running background tasks
  for (const e of events.tasks(sessionId)) {
    const m = e.data as any;
    if (m.subtype === 'background_tasks_changed') { listed = { seq: e.seq, ids: new Set((m.tasks ?? []).map((t: any) => t.task_id)) }; continue; }
    if (!m.task_id || !String(m.subtype).startsWith('task_')) continue;
    let t = map.get(m.task_id);
    if (m.subtype === 'task_started') {
      // A command a subagent or workflow agent runs: part of that agent's work (see its transcript), not its own task.
      if (m.owned_by_subagent) continue;
      t = { id: m.task_id, toolUseId: m.tool_use_id, description: m.description, type: m.task_type, subagentType: m.subagent_type,
        backgrounded: !!m.is_backgrounded, status: 'running', startSeq: e.seq, ...(typeof m.output_file === 'string' && { outputFile: m.output_file }) };
      map.set(m.task_id, t);
      continue;
    }
    if (!t) continue;
    if (m.subtype === 'task_progress') {
      Object.assign(t, { lastTool: m.last_tool_name ?? t.lastTool, summary: m.summary ?? t.summary,
        tokens: m.usage?.total_tokens, toolUses: m.usage?.tool_uses, durationMs: m.usage?.duration_ms });
      if (m.description) t.activity = m.description; // keep the title stable; progress text goes here
    } else if (m.subtype === 'task_updated') {
      const p = m.patch ?? {};
      if (p.status) t.status = p.status;
      if (p.description) t.description = p.description;
      if (p.error) t.error = p.error;
      if (p.end_time) t.endTime = p.end_time;
      if (p.is_backgrounded !== undefined) t.backgrounded = p.is_backgrounded;
    } else if (m.subtype === 'task_notification') {
      t.status = m.status === 'stopped' ? 'killed' : m.status;
      if (m.summary) t.summary = m.summary;
      if (m.usage) Object.assign(t, { tokens: m.usage.total_tokens, toolUses: m.usage.tool_uses, durationMs: m.usage.duration_ms });
    }
  }
  // A background task the CLI no longer lists has ended, even if its end event never arrived (it would otherwise
  // look busy forever and hold back updates).
  if (listed) for (const t of map.values())
    if ((t.status === 'running' || t.status === 'pending') && t.backgrounded && t.startSeq < listed.seq && !listed.ids.has(t.id)) t.status = 'completed';
  // A command stopped without a notification (Stop from the phone ends it with TaskStop): its output file says how it ended.
  for (const t of map.values()) if (t.status === 'running' && t.type === 'local_bash') {
    const f = t.outputFile && existsSync(t.outputFile) ? t.outputFile : outputPath(sessionId, t.id);
    const end = f ? tail(f, 200).text.match(/\[(killed|exited with code (\d+))\]\s*$/) : null;
    if (end) t.status = end[1] === 'killed' ? 'killed' : end[2] === '0' ? 'completed' : 'failed';
  }
  const list = [...map.values()].reverse();
  if (!live) for (const t of list) if (t.status === 'running' || t.status === 'pending') t.status = 'killed';
  return list;
}

/** Claude Code writes each task's output to $TMPDIR/claude-<uid>/<escaped cwd>/<sdk session>/tasks/<task>.output
 *  (no uid on Windows: %TEMP%\\claude\\…). ponytail: the Windows folder name is unverified there; wrong = no task output, no crash. */
function outputPath(sessionId: string, taskId: string): string | null {
  const sdk = sessions.get(sessionId)?.sdk_session_id;
  if (!sdk || !/^[a-z0-9]+$/i.test(taskId)) return null;
  const root = join(tmpdir(), process.getuid ? `claude-${process.getuid()}` : 'claude');
  if (!existsSync(root)) return null;
  for (const proj of readdirSync(root)) {
    const p = join(root, proj, sdk, 'tasks', `${taskId}.output`);
    if (existsSync(p)) return p;
  }
  return null;
}

function tail(path: string, bytes: number): { text: string; size: number; truncated: boolean } {
  const size = statSync(path).size;
  const start = Math.max(0, size - bytes);
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(size - start);
    readSync(fd, buf, 0, buf.length, start);
    let text = buf.toString('utf8');
    if (start > 0) text = text.slice(text.indexOf('\n') + 1); // drop the partial first line
    return { text, size, truncated: start > 0 };
  } finally { closeSync(fd); }
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

/** Subagent transcripts are JSONL; turn them into readable entries. Background commands are plain text. */
export function taskOutput(sessionId: string, taskId: string, bytes = 2_000_000) {
  const path = outputPath(sessionId, taskId);
  return path ? outputOf(path, bytes) : null;
}

/** A task's output file: JSONL transcripts become readable entries, anything else is text. */
/** A workflow agent's task arrives wrapped in a harness preamble with the script's text indented under it: show just the task. */
export function unframe(t: string) {
  if (!t.startsWith('[Workflow harness')) return t;
  const i = t.indexOf('follows:\n');
  return i < 0 ? t : t.slice(i + 9).split('\n').map((l) => l.replace(/^ {2}/, '')).join('\n').trim();
}

export function outputOf(path: string, bytes = 2_000_000) {
  const { text, size, truncated } = tail(path, bytes);
  const lines = text.split('\n').filter(Boolean);
  const isJsonl = lines.length > 0 && lines.slice(0, 3).every((l) => l.startsWith('{'));
  if (!isJsonl) return { kind: 'text' as const, text, size, truncated };
  return { kind: 'transcript' as const, entries: entriesOf(lines.flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } })), size, truncated };
}

/** An agent's messages as readable entries. */
export function entriesOf(messages: any[]) {
  const entries: { role: 'user' | 'assistant' | 'tool' | 'result'; text: string; tool?: string }[] = [];
  for (const m of messages) {
    // Only the conversation: agent transcripts also hold api-request/attachment lines (system prompt, hook and
    // MCP notices) that aren't the agent's work.
    if ((m.type !== 'user' && m.type !== 'assistant') || m.isMeta) continue;
    const content = m.message?.content;
    if (typeof content === 'string') { entries.push({ role: m.type === 'assistant' ? 'assistant' : 'user', text: clip(unframe(content), 4000) }); continue; }
    for (const b of Array.isArray(content) ? content : []) {
      if (b.type === 'text' && b.text?.trim()) entries.push({ role: m.type === 'assistant' ? 'assistant' : 'user', text: clip(m.type === 'user' ? unframe(b.text) : b.text, 4000) });
      else if (b.type === 'tool_use') {
        const i = b.input ?? {};
        const arg = i.command ?? i.file_path ?? i.pattern ?? i.url ?? i.query ?? i.description ?? JSON.stringify(i);
        entries.push({ role: 'tool', tool: b.name, text: clip(String(arg), 300) });
      } else if (b.type === 'tool_result') {
        const r = typeof b.content === 'string' ? b.content : (b.content ?? []).map((c: any) => c.text ?? '').join('\n');
        entries.push({ role: 'result', text: clip(r, 600) });
      }
    }
  }
  return entries;
}
