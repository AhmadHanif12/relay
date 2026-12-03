// Claude Code sessions started outside Relay (terminal, desktop app, IDE): list, search and bring one into Relay.
// Claude Code keeps every conversation as ~/.claude/projects/<folder>/<session id>.jsonl; Relay resumes by that id.
import { appendFile, readdir, readFile, stat } from 'node:fs/promises';
import { readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { insideRoot } from './fsguard.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const ROOT = process.env.RELAY_CLAUDE_PROJECTS ?? join(homedir(), '.claude', 'projects');
// Each running Claude Code registers itself here as <pid>.json with its session id (what `claude agents` reads).
const RUNNING = process.env.RELAY_CLAUDE_SESSIONS ?? join(homedir(), '.claude', 'sessions');
const TEXT_CAP = 400_000; // searchable characters kept per session

export type Outside = { id: string; file: string; cwd: string; title: string; source: string; updated_at: number; size: number; text: string; model: string | null };

const cache = new Map<string, Outside | null>(); // file -> parsed (null: not a usable session); refreshed when mtime/size change
const stamp = new Map<string, string>();

const isWrapper = (t: string) => /^\s*<(command-|local-command-|bash-|system-reminder|user-memory-input|task-notification)/.test(t);
/** The words a person typed: string content, or the text blocks of a user message without tool results. */
function promptText(content: unknown): string | null {
  if (typeof content === 'string') return isWrapper(content) ? null : content;
  if (!Array.isArray(content) || content.some((b) => b?.type === 'tool_result')) return null;
  const t = content.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n');
  return t && !isWrapper(t) ? t : null;
}
const replyText = (content: unknown) => Array.isArray(content) ? content.filter((b) => b?.type === 'text').map((b) => b.text).join('\n') : '';

function parse(file: string, raw: string, mtime: number, size: number): Outside | null {
  // The file name is the session's id (what `claude --resume` takes). A continued session's file opens with
  // lines copied from its parent, which carry the parent's sessionId, so that field can't be trusted.
  const id = basename(file, '.jsonl');
  let cwd = '', source = '', aiTitle = '', customTitle = '', first = '', model: string | null = null;
  const text: string[] = []; let len = 0;
  for (const line of raw.split('\n')) {
    // Most lines are tool traffic and attachments; only parse the few kinds we use.
    if (!line || !(line.includes('"type":"user"') || line.includes('"type":"assistant"') || line.includes('"type":"ai-title"') || line.includes('"type":"custom-title"'))) continue;
    let o: any;
    try { o = JSON.parse(line); } catch { continue; }
    if (o.isSidechain) continue;
    if (!cwd && o.cwd) cwd = o.cwd;
    if (!source && o.entrypoint) source = o.entrypoint;
    if (o.type === 'ai-title' && o.aiTitle) aiTitle = o.aiTitle;
    if (o.type === 'custom-title' && o.customTitle) customTitle = o.customTitle; // renamed by the user
    const add = (t: string) => { if (len < TEXT_CAP) { text.push(t); len += t.length; } };
    // A continued session opens with the summary of the previous one: searchable, but not a title.
    if (o.type === 'user' && !o.isMeta) { const t = promptText(o.message?.content); if (t && !t.startsWith('[Request interrupted')) { if (!t.startsWith('This session is being continued') && !t.startsWith('<')) first ||= t; add(t); } }
    if (o.type === 'assistant') { const t = replyText(o.message?.content); if (t) add(t); if (o.message?.model) model = o.message.model; }
  }
  if (!id || !cwd || !(first || text.length)) return null;
  return { id, file, cwd, source, updated_at: mtime, size, model, title: (customTitle || aiTitle || first || 'Continued session').replace(/\s+/g, ' ').trim().slice(0, 80), text: text.join('\n') };
}

/** Every outside session, newest first. Files are re-read only when they change. */
async function all(): Promise<Outside[]> {
  let dirs: string[] = [];
  try { dirs = await readdir(ROOT); } catch { return []; }
  const seen = new Set<string>();
  for (const d of dirs) {
    let names: string[] = [];
    try { names = (await readdir(join(ROOT, d))).filter((n) => n.endsWith('.jsonl')); } catch { continue; }
    for (const n of names) {
      const file = join(ROOT, d, n);
      seen.add(file);
      try {
        const st = await stat(file);
        const key = `${st.mtimeMs}:${st.size}`;
        if (stamp.get(file) === key) continue;
        cache.set(file, parse(file, await readFile(file, 'utf8'), Math.round(st.mtimeMs), st.size));
        stamp.set(file, key);
      } catch { cache.delete(file); stamp.delete(file); }
    }
  }
  for (const f of cache.keys()) if (!seen.has(f)) { cache.delete(f); stamp.delete(f); }
  return [...cache.values()].filter((s): s is Outside => !!s).sort((a, b) => b.updated_at - a.updated_at);
}

const SOURCES: Record<string, string> = { cli: 'Terminal', 'claude-desktop': 'Desktop app', 'claude-vscode': 'VS Code', 'claude-jetbrains': 'JetBrains' };
const label = (s: string) => SOURCES[s] ?? (s ? s.replace(/^claude-/, '').replace(/^\w/, (c) => c.toUpperCase()) : 'Terminal');

function snippet(text: string, at: number) {
  const s = Math.max(0, at - 40);
  return (s > 0 ? '…' : '') + text.slice(s, at + 80).replace(/\*\*|`|^#+ |\|/gm, '').replace(/\s+/g, ' ').trim() + (at + 80 < text.length ? '…' : '');
}

/** Sessions not made by Relay (SDK entry points are apps like Relay; `inRelay` = ids Relay already runs), matching `q`. */
export async function outsideSessions(q: string, inRelay: Set<string>, limit = 60) {
  const needle = q.trim().toLowerCase();
  const busy = await openElsewhere();
  const out = [];
  for (const s of await all()) {
    if (s.source.startsWith('sdk') || inRelay.has(s.id) || !insideRoot(s.cwd)) continue;
    let sn: string | null = null;
    if (needle) {
      const inTitle = s.title.toLowerCase().includes(needle) || s.cwd.toLowerCase().includes(needle);
      const at = s.text.toLowerCase().indexOf(needle);
      if (!inTitle && at < 0) continue;
      if (at >= 0) sn = snippet(s.text, at);
    }
    out.push({ id: s.id, title: s.title, cwd: s.cwd, source: label(s.source), updated_at: s.updated_at, snippet: sn, open_in: busy.get(s.id) ?? null });
    if (out.length >= limit) break;
  }
  return out;
}

export async function outsideSession(id: string) {
  return (await all()).find((s) => s.id === id && !s.source.startsWith('sdk')) ?? null;
}

/** The conversation as Relay events: prompts as relay_prompt, Claude's messages and tool results as the SDK shapes Relay stores. */
export async function outsideEvents(s: Outside) {
  return transcriptEvents(await readFile(s.file, 'utf8'), s.id);
}

/**
 * Transcript lines (JSONL) as Relay events. notRelay: skip lines Relay's own CLI wrote (entrypoint sdk-*).
 * Images pasted into a prompt come back in `images` (base64) for the caller to store as uploads.
 */
export type TranscriptEvent = { type: string; data: any; images?: { media_type: string; data: string }[] };
const tag = (t: string, name: string) => t.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`))?.[1]?.trim() ?? '';
/** Command output, as the apps draw it (a monospace note): a user line with the CLI's own wrapper. */
const output = (text: string, err = false): TranscriptEvent =>
  ({ type: 'user', data: { type: 'user', message: { role: 'user', content: `<local-command-${err ? 'stderr' : 'stdout'}>${text}</local-command-${err ? 'stderr' : 'stdout'}>` }, parent_tool_use_id: null } });
/** What the person typed or saw that the transcript keeps in a wrapper: slash commands, `!` commands and their output. */
// The terminal's colours (/context draws bars in them); the phone shows plain text.
const plain = (t: string) => t.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
function wrapped(raw: string): TranscriptEvent[] | null {
  const t = plain(raw);
  const name = tag(t, 'command-name');
  if (name) return [{ type: 'relay_prompt', data: { text: `${name.startsWith('/') ? '' : '/'}${name} ${tag(t, 'command-args')}`.trim(), from: 'user' } }];
  if (t.includes('<bash-input>')) return [{ type: 'relay_prompt', data: { text: `!${tag(t, 'bash-input')}`, from: 'user' } }];
  if (t.includes('<bash-stdout>') || t.includes('<bash-stderr>')) {
    const out = tag(t, 'bash-stdout'), err = tag(t, 'bash-stderr');
    return [...(out ? [output(out)] : []), ...(err ? [output(err, true)] : [])];
  }
  if (/^\s*<local-command-(stdout|stderr)>/.test(t)) return [{ type: 'user', data: { type: 'user', message: { role: 'user', content: t }, parent_tool_use_id: null } }];
  // A background agent or command finished: the task list (tasks.ts) folds this like Relay's own CLI reports it.
  if (t.includes('<task-notification>')) {
    const id = tag(t, 'task-id');
    return id ? [{ type: 'system', data: { type: 'system', subtype: 'task_notification', task_id: id, tool_use_id: tag(t, 'tool-use-id') || undefined, status: tag(t, 'status') || 'completed', summary: tag(t, 'summary') } }] : [];
  }
  return null;
}
// Recent tool calls by id: a background command's result names only its tool_use, whose description came lines (or a
// sync) earlier. ponytail: last 500 calls, any session; plenty for a result that follows its call within seconds.
const calls = new Map<string, any>();
const remember = (id: string, input: unknown) => { calls.set(id, input); if (calls.size > 500) calls.delete(calls.keys().next().value!); };

const KEPT = ['"type":"user"', '"type":"assistant"', '"type":"system"', '"queued_command"', '"hook_system_message"', '"type":"custom-title"'];
export function transcriptEvents(raw: string, id: string, notRelay = false): TranscriptEvent[] {
  const ev: TranscriptEvent[] = [];
  for (const line of raw.split('\n')) {
    if (!line || !KEPT.some((k) => line.includes(k))) continue;
    let o: any;
    try { o = JSON.parse(line); } catch { continue; }
    if (o.isSidechain || (notRelay && o.entrypoint?.startsWith('sdk'))) continue;
    // Renamed on the computer (/rename, the desktop app's rename): the caller retitles the session.
    if (o.type === 'custom-title') { if (o.customTitle) ev.push({ type: 'relay_title', data: { title: o.customTitle } }); continue; }
    if (o.type === 'system') {
      if (o.subtype === 'compact_boundary') ev.push({ type: 'relay_compact', data: { state: 'success' } });
      else if (o.subtype === 'local_command' && typeof o.content === 'string') ev.push(...(wrapped(o.content) ?? []));
      else if (o.subtype === 'api_error' && o.retryAttempt >= (o.maxRetries ?? 10)) ev.push({ type: 'relay_error', data: { message: o.error?.formatted ?? o.error?.message ?? 'API error' } });
      continue;
    }
    // Typed while a turn ran: Claude Code folds it into that turn and records it as a queued_command, never a user line.
    const q = o.type === 'attachment' ? o.attachment : null;
    if (q?.type === 'queued_command') {
      if (q.origin?.kind === 'human' && q.commandMode === 'prompt' && typeof q.prompt === 'string' && q.prompt.trim()) ev.push({ type: 'relay_prompt', data: { text: q.prompt, from: 'user' } });
      continue;
    }
    if (q?.type === 'hook_system_message' && typeof q.content === 'string') { ev.push({ type: 'relay_error', data: { message: q.content } }); continue; }
    // A compaction's summary is for the model; the apps draw the compaction itself (compact_boundary above).
    if (o.isMeta || o.isCompactSummary || !o.message) continue;
    if (o.type === 'assistant') {
      for (const b of Array.isArray(o.message.content) ? o.message.content : []) if (b?.type === 'tool_use' && (b.name === 'Bash' || b.name === 'Agent' || b.name === 'Task')) remember(b.id, b.input);
      ev.push({ type: 'assistant', data: { type: 'assistant', message: o.message, parent_tool_use_id: null, session_id: id } });
      continue;
    }
    const c = o.message.content;
    const text = typeof c === 'string' ? c : Array.isArray(c) && c.length === 1 && c[0]?.type === 'text' ? String(c[0].text) : null;
    if (text?.startsWith('[Request interrupted')) { ev.push({ type: 'result', data: { type: 'result', subtype: 'error_during_execution' } }); continue; }
    const w = text !== null && isWrapper(text) ? wrapped(text) : null;
    if (w) { ev.push(...w); continue; }
    const imgs = Array.isArray(c) && !c.some((b) => b?.type === 'tool_result')
      ? c.filter((b) => b?.type === 'image' && b.source?.type === 'base64' && typeof b.source.data === 'string') : [];
    // An image sent without words is still a prompt; words that are a wrapper (command output…) never are.
    const t = promptText(c) ?? (imgs.length && !c.some((b: any) => b?.type === 'text') ? '' : null);
    if (t !== null) ev.push({ type: 'relay_prompt', data: { text: t, from: 'user' },
      ...(imgs.length && { images: imgs.map((b: any) => ({ media_type: b.source.media_type, data: b.source.data })) }) });
    else if (Array.isArray(c) && c.some((b: any) => b?.type === 'tool_result')) {
      ev.push({ type: 'user', data: { type: 'user', message: o.message, parent_tool_use_id: null, session_id: id } });
      // An agent or command sent to the background: running (in the tasks sheet, Home, its card) until its task-notification.
      const r = o.toolUseResult, use = c.find((b: any) => b?.type === 'tool_result')?.tool_use_id;
      const bg = r?.status === 'async_launched' && r.agentId ? { task_id: r.agentId, description: r.description ?? calls.get(use)?.description ?? 'Agent', task_type: 'local_agent', output_file: r.outputFile }
        : r?.backgroundTaskId ? { task_id: r.backgroundTaskId, description: calls.get(use)?.description ?? calls.get(use)?.command ?? 'Background command', task_type: 'local_bash', output_file: r.backgroundOutputPath } : null;
      if (bg) ev.push({ type: 'system', data: { type: 'system', subtype: 'task_started', tool_use_id: use, is_backgrounded: true, ...bg } });
    }
  }
  return ev;
}

/** "claude-sonnet-5-5" -> "sonnet"; Relay stores Claude models as aliases. */
export const modelAlias = (m: string | null) => (m && ['opus', 'sonnet', 'haiku', 'fable'].find((a) => m.includes(a))) || 'opus';

/**
 * Sessions a Claude Code process outside Relay holds open, id -> 'desktop app' | 'terminal'. The desktop app keeps a
 * process per opened session with the chat in memory; it won't see messages sent from Relay until it restarts.
 * ponytail: ps only (Linux, macOS); Windows returns nothing, add a Get-CimInstance Win32_Process query if needed there.
 */
let psCache: { at: number; map: Map<string, string> } | null = null;
export async function openElsewhere(): Promise<Map<string, string>> {
  if (psCache && Date.now() - psCache.at < 3000) return psCache.map;
  const map = new Map<string, string>();
  // A session started with plain `claude` has no --resume to find in `ps`: the registry has every one, any OS.
  for (const f of await readdir(RUNNING).catch(() => [] as string[])) {
    if (!f.endsWith('.json')) continue;
    try {
      const r = JSON.parse(await readFile(join(RUNNING, f), 'utf8'));
      if (!r.sessionId || String(r.entrypoint ?? '').startsWith('sdk') || !alive(r.pid)) continue; // sdk: Relay's own, and other apps'
      map.set(r.sessionId, r.entrypoint === 'claude-desktop' ? 'desktop app' : 'terminal');
    } catch { /* half-written or gone */ }
  }
  if (process.platform !== 'win32') { // older Claude Code without the registry
    const out = await promisify(execFile)('ps', ['-ww', '-eo', 'ppid=,args='], { maxBuffer: 16 << 20 }).then((r) => r.stdout, () => '');
    for (const line of out.split('\n')) {
      const m = line.match(/^\s*(\d+)\s+(.*)$/);
      if (!m || Number(m[1]) === process.pid) continue; // Relay's own Claude processes
      const id = m[2].match(/--resume[= ]([0-9a-f]{8}-[0-9a-f-]{27})/)?.[1];
      if (id) map.set(id, m[2].includes('ccd-cli') ? 'desktop app' : 'terminal');
    }
  }
  psCache = { at: Date.now(), map };
  return map;
}

/** A Claude Code outside Relay (terminal, desktop app) still runs this session, shown on screen or not. Sync: the registry. */
export function heldOnComputer(sdkId: string): boolean {
  let names: string[] = [];
  try { names = readdirSync(RUNNING); } catch { return false; }
  return names.some((f) => {
    try {
      const r = JSON.parse(readFileSync(join(RUNNING, f), 'utf8'));
      return r.sessionId === sdkId && !String(r.entrypoint ?? '').startsWith('sdk') && alive(r.pid);
    } catch { return false; }
  });
}

/** A file left by a Claude Code that crashed names a process that's gone. */
function alive(pid: unknown) {
  if (typeof pid !== 'number') return false;
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; }
}

/** Where Claude Code keeps a session's transcript, any project folder. */
export async function transcriptFile(id: string): Promise<string | null> {
  for (const d of await readdir(ROOT).catch(() => [] as string[])) {
    const f = join(ROOT, d, `${id}.jsonl`);
    if (await stat(f).then(() => true, () => false)) return f;
  }
  return null;
}

/** What `/rename` writes: Claude Code (terminal and desktop app) shows the session by this title in its lists. */
export async function titleTranscript(sdkId: string | null | undefined, title: string) {
  const f = sdkId && (await transcriptFile(sdkId));
  if (f) await appendFile(f, JSON.stringify({ type: 'custom-title', customTitle: title, sessionId: sdkId }) + '\n').catch(() => {});
}
