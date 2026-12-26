// Claude Code sessions started outside Relay (terminal, desktop app, IDE): list, search and bring one into Relay.
// Claude Code keeps every conversation as ~/.claude/projects/<folder>/<session id>.jsonl; Relay resumes by that id.
import { appendFile, open, readdir, readFile, stat } from 'node:fs/promises';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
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

// Per file: what's been parsed so far and up to which byte, so a growing transcript is read on from there, not again
// whole (a live desktop session's file grows every second and can be tens of MB).
type Acc = { cwd: string; source: string; aiTitle: string; customTitle: string; first: string; model: string | null; text: string[]; len: number; off: number; size: number; mtime: number };
const cache = new Map<string, Acc>();
const isWrapper = (t: string) => /^\s*<(command-|local-command-|bash-|system-reminder|user-memory-input|task-notification)/.test(t);
/** The words a person typed: string content, or the text blocks of a user message without tool results. The desktop app
 *  puts its own notes (a session it started finished, …) ahead of them in the same message, as system reminders. */
function promptText(content: unknown): string | null {
  const parts = typeof content === 'string' ? [content]
    : Array.isArray(content) && !content.some((b) => b?.type === 'tool_result') ? content.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text as string)
    : null;
  if (!parts) return null;
  const t = parts.map((p) => (/^\s*<system-reminder>/.test(p) ? p.replace(/<system-reminder>[\s\S]*?<\/system-reminder>\s*/g, '') : p))
    .filter((p) => p.trim() && !isWrapper(p)).join('\n');
  return t || null;
}
const replyText = (content: unknown) => Array.isArray(content) ? content.filter((b) => b?.type === 'text').map((b) => b.text).join('\n') : '';

const fresh = (): Acc => ({ cwd: '', source: '', aiTitle: '', customTitle: '', first: '', model: null, text: [], len: 0, off: 0, size: -1, mtime: 0 });

/** Folds whole lines into what's known of the file (a half-written last line waits for the next look). */
async function fold(a: Acc, raw: string) {
  let n = 0;
  for (const line of raw.split('\n')) {
    // Most lines are tool traffic and attachments; only parse the few kinds we use.
    if (!line || !(line.includes('"type":"user"') || line.includes('"type":"assistant"') || line.includes('"type":"ai-title"') || line.includes('"type":"custom-title"'))) continue;
    if (++n % 2000 === 0) await new Promise((r) => setImmediate(r)); // a big file doesn't hold up the server
    let o: any;
    try { o = JSON.parse(line); } catch { continue; }
    if (o.isSidechain) continue;
    if (!a.cwd && o.cwd) a.cwd = o.cwd;
    if (!a.source && o.entrypoint) a.source = o.entrypoint;
    if (o.type === 'ai-title' && o.aiTitle) a.aiTitle = o.aiTitle;
    if (o.type === 'custom-title' && o.customTitle) a.customTitle = o.customTitle; // renamed by the user
    const add = (t: string) => { if (a.len < TEXT_CAP) { a.text.push(t); a.len += t.length; } };
    // A continued session opens with the summary of the previous one: searchable, but not a title.
    if (o.type === 'user' && !o.isMeta) { const t = promptText(o.message?.content); if (t && !t.startsWith('[Request interrupted')) { if (!t.startsWith('This session is being continued') && !t.startsWith('<')) a.first ||= t; add(t); } }
    if (o.type === 'assistant') { const t = replyText(o.message?.content); if (t) add(t); if (o.message?.model) a.model = o.message.model; }
  }
}

/** The file read on from where it was last read (from the start if it shrank: rewritten). */
async function refresh(file: string): Promise<Acc | null> {
  const st = await stat(file);
  let a = cache.get(file);
  if (a && a.size === st.size && a.mtime === st.mtimeMs) return a;
  if (!a || st.size < a.off) cache.set(file, (a = fresh()));
  const fh = await open(file, 'r');
  try {
    const buf = Buffer.alloc(st.size - a.off);
    const got = (await fh.read(buf, 0, buf.length, a.off)).bytesRead;
    const end = buf.subarray(0, got).lastIndexOf(10) + 1;
    await fold(a, buf.subarray(0, end).toString('utf8'));
    a.off += end;
  } finally { await fh.close(); }
  a.size = st.size; a.mtime = st.mtimeMs;
  return a;
}

function outside(file: string, a: Acc): Outside | null {
  // The file name is the session's id (what `claude --resume` takes). A continued session's file opens with
  // lines copied from its parent, which carry the parent's sessionId, so that field can't be trusted.
  const id = basename(file, '.jsonl');
  if (!id || !a.cwd || !(a.first || a.text.length)) return null;
  return { id, file, cwd: a.cwd, source: a.source, updated_at: Math.round(a.mtime), size: a.size, model: a.model,
    title: (a.customTitle || a.aiTitle || a.first || 'Continued session').replace(/\s+/g, ' ').trim().slice(0, 80), text: a.text.join('\n') };
}

/** Every outside session, newest first. Files are read on only as far as they grew. */
async function all(): Promise<Outside[]> {
  let dirs: string[] = [];
  try { dirs = await readdir(ROOT); } catch { return []; }
  const seen = new Set<string>(), out: Outside[] = [];
  for (const d of dirs) {
    let names: string[] = [];
    try { names = (await readdir(join(ROOT, d))).filter((n) => n.endsWith('.jsonl')); } catch { continue; }
    for (const n of names) {
      const file = join(ROOT, d, n);
      seen.add(file);
      const a = await refresh(file).catch(() => { cache.delete(file); return null; });
      const o = a && outside(file, a);
      if (o) out.push(o);
    }
  }
  for (const f of cache.keys()) if (!seen.has(f)) cache.delete(f);
  return out.sort((a, b) => b.updated_at - a.updated_at);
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

/** One session, by its id: only its own file is read (on from where it was last read). */
export async function outsideSession(id: string) {
  const file = await transcriptFile(id);
  const a = file && (await refresh(file).catch(() => null));
  const o = a ? outside(file, a) : null;
  return o && !o.source.startsWith('sdk') ? o : null;
}

/** The conversation as Relay events: prompts as relay_prompt, Claude's messages and tool results as the SDK shapes Relay stores. */
export async function outsideEvents(s: Outside) {
  return (await outsideRead(s)).events;
}
/** outsideEvents, plus how far the file was read: whole lines only, so a line still being written is read next time. */
export async function outsideRead(s: Outside) {
  const buf = await readFile(s.file);
  const size = buf.lastIndexOf(10) + 1;
  return { events: transcriptEvents(buf.subarray(0, size).toString('utf8'), s.id), size };
}

/**
 * Transcript lines (JSONL) as Relay events. notRelay: skip lines Relay's own CLI wrote (entrypoint sdk-*).
 * Images pasted into a prompt come back in `images` (base64) for the caller to store as uploads.
 */
// typedThere: a prompt whose line says it came from someone other than Relay's mod (typed on the computer), so never an echo.
export type TranscriptEvent = { type: string; data: any; images?: { media_type: string; data: string }[]; typedThere?: boolean };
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
    // A Monitor reports each thing it sees this way, with no status until it ends; running out of time comes as one more of those.
    if (t.includes('<event>') && !t.includes('<status>') && !/<event>\s*\[Monitor (expired|stopped|ended)/.test(t)) return [];
    return id ? [{ type: 'system', data: { type: 'system', subtype: 'task_notification', task_id: id, tool_use_id: tag(t, 'tool-use-id') || undefined, status: tag(t, 'status') || 'completed', summary: tag(t, 'summary') } }] : [];
  }
  return null;
}
// Recent tool calls by id: a background command's result names only its tool_use, whose description came lines (or a
// sync) earlier. ponytail: last 500 calls, any session; plenty for a result that follows its call within seconds.
const calls = new Map<string, any>();
const remember = (id: string, input: unknown) => { calls.set(id, input); if (calls.size > 500) calls.delete(calls.keys().next().value!); };

/** When a plan limit that stopped a turn resets (ms), from Claude Code's rate limit info (unix seconds). null = unknown, over
 *  already, not a limit (a passing 429), or one that waiting doesn't lift (credits). */
export function limitReset(info: any, now = Date.now()): number | null {
  const at = info?.status === 'rejected' && !info.errorCode && typeof info.resetsAt === 'number' ? info.resetsAt * 1000 : 0;
  return at > now ? at : null;
}

const RENAMED = /^<local-command-stdout>Session renamed to:/;
const KEPT = ['"type":"user"', '"type":"assistant"', '"type":"system"', '"queued_command"', '"hook_system_message"', '"type":"custom-title"'];
export function transcriptEvents(raw: string, id: string, notRelay = false): TranscriptEvent[] {
  const ev: TranscriptEvent[] = [];
  for (const line of raw.split('\n')) {
    if (!line || !KEPT.some((k) => line.includes(k))) continue;
    let o: any;
    try { o = JSON.parse(line); } catch { continue; }
    if (o.isSidechain || (notRelay && o.entrypoint?.startsWith('sdk'))) continue;
    const from = o.origin ?? o.attachment?.origin, typedThere = !!from?.kind && !(from.kind === 'plugin' && from.name === 'relay-bridge');
    // A turn a schedule started there: the caller says so, and what it was told isn't something the user sent.
    if (o.wakeupSource && o.type === 'user') { const c = o.message?.content; ev.push({ type: 'relay_wake', data: { source: o.wakeupSource, prompt: typeof c === 'string' ? c : promptText(c) ?? '' } }); continue; }
    // Renamed on the computer (/rename, the desktop app's rename): the caller retitles the session.
    if (o.type === 'custom-title') { if (o.customTitle) ev.push({ type: 'relay_title', data: { title: o.customTitle } }); continue; }
    if (o.type === 'system') {
      if (o.subtype === 'compact_boundary') ev.push({ type: 'relay_compact', data: { state: 'success' } });
      else if (o.subtype === 'local_command' && typeof o.content === 'string' && !RENAMED.test(o.content)) ev.push(...(wrapped(o.content) ?? []));
      else if (o.subtype === 'api_error' && o.retryAttempt >= (o.maxRetries ?? 10)) ev.push({ type: 'relay_error', data: { message: o.error?.formatted ?? o.error?.message ?? 'API error' } });
      continue;
    }
    // Typed while a turn ran: Claude Code folds it into that turn and records it as a queued_command, never a user line.
    const q = o.type === 'attachment' ? o.attachment : null;
    if (q?.type === 'queued_command') {
      // A plugin's prompt in the person's name (Relay's own, sent from the phone) joins a turn the same way.
      if ((q.origin?.kind === 'human' || (q.origin?.kind === 'plugin' && q.origin.asUser)) && q.commandMode === 'prompt' && typeof q.prompt === 'string' && q.prompt.trim()) ev.push({ type: 'relay_prompt', data: { text: q.prompt, from: 'user' }, ...(typedThere && { typedThere }) });
      // A background task that ended mid-turn: its notice is folded into the turn the same way.
      else if (typeof q.prompt === 'string' && q.prompt.includes('<task-notification>')) ev.push(...(wrapped(q.prompt) ?? []));
      continue;
    }
    if (q?.type === 'hook_system_message' && typeof q.content === 'string') { ev.push({ type: 'relay_error', data: { message: q.content } }); continue; }
    // A compaction's summary is for the model; the apps draw the compaction itself (compact_boundary above).
    if (o.isMeta || o.isCompactSummary || !o.message) continue;
    if (o.type === 'assistant') {
      for (const b of Array.isArray(o.message.content) ? o.message.content : []) if (b?.type === 'tool_use' && ['Bash', 'Agent', 'Task', 'Monitor'].includes(b.name)) remember(b.id, b.input);
      ev.push({ type: 'assistant', data: { type: 'assistant', message: o.message, parent_tool_use_id: null, session_id: id } });
      const resetsAt = o.error === 'rate_limit' ? limitReset(o.quotaLimits) : null; // the transcript's own name for it
      if (resetsAt) ev.push({ type: 'relay_limit', data: { resetsAt } });
      continue;
    }
    const c = o.message.content;
    const text = typeof c === 'string' ? c : Array.isArray(c) && c.length === 1 && c[0]?.type === 'text' ? String(c[0].text) : null;
    if (text?.startsWith('[Request interrupted')) { ev.push({ type: 'result', data: { type: 'result', subtype: 'error_during_execution' } }); continue; }
    // /rename (run by the mod for a phone rename, or typed there): the title change is what shows, not the command.
    if (text && (text.includes('<command-name>/rename</command-name>') || RENAMED.test(text))) continue;
    const w = text !== null && isWrapper(text) ? wrapped(text) : null;
    if (w) { ev.push(...w.map((e) => (typedThere ? { ...e, typedThere } : e))); continue; }
    const imgs = Array.isArray(c) && !c.some((b) => b?.type === 'tool_result')
      ? c.filter((b) => b?.type === 'image' && b.source?.type === 'base64' && typeof b.source.data === 'string') : [];
    // An image sent without words is still a prompt; words that are a wrapper (command output…) never are.
    const t = promptText(c) ?? (imgs.length && !c.some((b: any) => b?.type === 'text') ? '' : null);
    if (t !== null) ev.push({ type: 'relay_prompt', data: { text: t, from: 'user' }, ...(typedThere && { typedThere }),
      ...(imgs.length && { images: imgs.map((b: any) => ({ media_type: b.source.media_type, data: b.source.data })) }) });
    else if (Array.isArray(c) && c.some((b: any) => b?.type === 'tool_result')) {
      const plan = o.toolUseResult?.scheduledFor || o.toolUseResult?.humanSchedule || o.toolUseResult?.endedLoopWakeup; // for loops.ts
      ev.push({ type: 'user', data: { type: 'user', message: o.message, parent_tool_use_id: null, session_id: id, ...(plan && { tool_use_result: o.toolUseResult }) } });
      // An agent, a command sent to the background or a Monitor: running (in the tasks sheet, Home, its card) until its task-notification.
      const r = o.toolUseResult, use = c.find((b: any) => b?.type === 'tool_result')?.tool_use_id;
      const bg = r?.status === 'async_launched' && r.agentId ? { task_id: r.agentId, description: r.description ?? calls.get(use)?.description ?? 'Agent', task_type: 'local_agent', subagent_type: calls.get(use)?.subagent_type, output_file: r.outputFile }
        : r?.taskId && r.timeoutMs !== undefined ? { task_id: r.taskId, description: calls.get(use)?.description ?? calls.get(use)?.command ?? 'Monitor', task_type: 'local_bash' }
        : r?.backgroundTaskId ? { task_id: r.backgroundTaskId, description: calls.get(use)?.description ?? calls.get(use)?.command ?? 'Background command', task_type: 'local_bash', output_file: r.backgroundOutputPath } : null;
      if (bg) ev.push({ type: 'system', data: { type: 'system', subtype: 'task_started', tool_use_id: use, is_backgrounded: true, ...bg } });
    }
  }
  // /compact typed there: Claude Code writes the compaction before the command that asked for it. Shown after the
  // command and its output, as it happened.
  for (let k = 0; k < ev.length - 1; k++) {
    if (ev[k].type !== 'relay_compact' || ev[k + 1].type !== 'relay_prompt' || !/^\/compact\b/.test(ev[k + 1].data.text)) continue;
    const out = ev[k + 2]?.type === 'user' && typeof ev[k + 2].data.message?.content === 'string' && ev[k + 2].data.message.content.startsWith('<local-command-');
    ev.splice(k + (out ? 2 : 1), 0, ...ev.splice(k, 1));
    k += out ? 2 : 1;
  }
  return ev;
}

/** "claude-sonnet-5-5" -> "sonnet"; Relay stores Claude models as aliases. */
export const modelAlias = (m: string | null) => (m && ['opus', 'sonnet', 'haiku', 'fable'].find((a) => m.includes(a))) || 'opus';

/**
 * Sessions a Claude Code process outside Relay holds open, id -> 'desktop app' | 'terminal'. The desktop app keeps a
 * process per opened session with the chat in memory; it won't see messages sent from Relay until it restarts.
 * The registry covers any OS; older Claude Code without it is found by its `--resume <id>` in the process list.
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
  const [bin, args] = procList();
  const out = await promisify(execFile)(bin, args, { maxBuffer: 16 << 20, timeout: 10_000, windowsHide: true }).then((r) => r.stdout, () => '');
  for (const [id, where] of resumedIn(out)) map.set(id, where);
  psCache = { at: Date.now(), map };
  return map;
}

/** The command listing every process as "<parent pid> <command line>" lines: ps, or Win32_Process on Windows. */
export const procList = (platform = process.platform): [string, string[]] => platform === 'win32'
  ? ['powershell', ['-NoProfile', '-NonInteractive', '-Command', 'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ParentProcessId) $($_.CommandLine)" }']]
  : ['ps', ['-ww', '-eo', 'ppid=,args=']];

/** Sessions a `--resume <id>` in that list holds, Relay's own children (parent `self`) left out. */
export function resumedIn(out: string, self = process.pid): Map<string, string> {
  const map = new Map<string, string>();
  for (const line of out.split(/\r?\n/)) {
    const m = line.match(/^\s*(\d+)\s+(.*)$/);
    if (!m || Number(m[1]) === self) continue;
    const id = m[2].match(/--resume[= ]"?([0-9a-f]{8}-[0-9a-f-]{27})/)?.[1];
    if (id) map.set(id, m[2].includes('ccd-cli') ? 'desktop app' : 'terminal');
  }
  return map;
}

/** A Claude Code outside Relay (terminal, desktop app) still runs this session, shown on screen or not. Sync: the registry. */
export const heldOnComputer = (sdkId: string) => heldWhere(sdkId) !== null;
/** Where: 'desktop' (the desktop app) or 'terminal'; null = nowhere. */
export function heldWhere(sdkId: string): 'desktop' | 'terminal' | null {
  const r = holderEntry(sdkId);
  return r ? (r.entrypoint === 'claude-desktop' ? 'desktop' : 'terminal') : null;
}
/** A Claude Code version (the registry's) is 2.1.<patch> or newer; undefined = not known. */
export function atLeast(version: string | undefined, patch: number): boolean | undefined {
  const v = version?.split('.').map(Number);
  return v && v.length >= 3 ? (v[0] - 2 || v[1] - 1 || v[2] - patch) >= 0 : undefined;
}
/** Its Claude Code puts a mod's prompt into the running turn (wait: false; from 2.1.335). Older ones keep it in a
 *  queue of their own until the turn ends, where nobody can see or take it back. */
export const joinsMidTurn = (sdkId: string) => !!atLeast(holderEntry(sdkId)?.version, 335);
/** The registry entry of the Claude Code (not Relay's own) running this session: its pid, for Take over. */
export function holderEntry(sdkId: string): { pid: number; entrypoint: string; version?: string; status?: string } | null {
  let names: string[] = [];
  try { names = readdirSync(RUNNING); } catch { return null; }
  for (const f of names) {
    try {
      const r = JSON.parse(readFileSync(join(RUNNING, f), 'utf8'));
      if (r.sessionId === sdkId && !String(r.entrypoint ?? '').startsWith('sdk') && alive(r.pid)) return { pid: Number(r.pid), entrypoint: String(r.entrypoint ?? ''), version: r.version, status: r.status };
    } catch { /* half-written or gone */ }
  }
  return null;
}

/**
 * A desktop-app session run by the app's remote daemon (`…/remote/srv/…/server --serve --socket S`, the Claude Code's
 * parent) while no app is attached to it (the app's ssh connection runs `server --bridge --socket S`): the laptop is
 * offline or the app closed. Its Claude Code still runs, but its desktop tools hang and nobody sees it there.
 * ponytail: Linux /proc only; elsewhere (or any other parent) false, as before.
 */
const PROC = process.env.RELAY_PROC ?? '/proc';
let attached: { at: number; socks: Set<string> } | null = null;
const argv = (pid: string | number) => { try { return readFileSync(join(PROC, String(pid), 'cmdline'), 'utf8').split('\0'); } catch { return []; } };
const sockOf = (a: string[]) => a[a.indexOf('--socket') + 1];
export function desktopDetached(sdkId: string): boolean {
  const r = holderEntry(sdkId);
  if (r?.entrypoint !== 'claude-desktop') return false;
  let ppid = '';
  try { ppid = readFileSync(join(PROC, String(r.pid), 'stat'), 'utf8').replace(/^.*\)\s+\S+\s+/, '').split(' ')[0]; } catch { return false; }
  const daemon = argv(ppid);
  if (!daemon.includes('--serve') || !daemon.includes('--socket')) return false;
  if (!attached || Date.now() - attached.at > 3000) {
    const socks = new Set<string>();
    for (const p of readdirSafe(PROC)) if (/^\d+$/.test(p)) { const a = argv(p); if (a.includes('--bridge') && a.includes('--socket')) socks.add(sockOf(a)); }
    attached = { at: Date.now(), socks };
  }
  return !attached.socks.has(sockOf(daemon));
}
const readdirSafe = (d: string) => { try { return readdirSync(d); } catch { return []; } };

/** Relay's mod is installed for this user's Claude Code, so a session open on the computer has one to wait for.
 *  ponytail: the marketplace cache path only; a mod loaded with --plugin-dir isn't seen (its sessions fork as before). */
export const modInstalled = () => existsSync(join(ROOT, '..', 'plugins', 'cache', 'relay', 'relay-bridge'));
/** The newest BUILD of the mod's installed copies (0 = none, or older than BUILD): a session running an older load reloads. */
export function installedModBuild(): number {
  const dir = process.env.RELAY_MOD_CACHE ?? join(ROOT, '..', 'plugins', 'cache', 'relay', 'relay-bridge'); // env: the e2e's own copy
  let best = 0;
  for (const v of (() => { try { return readdirSync(dir); } catch { return []; } })()) {
    try { best = Math.max(best, Number(readFileSync(join(dir, v, 'hooks', 'register.tsx'), 'utf8').match(/^const BUILD = (\d+)/m)?.[1] ?? 0)); } catch { /* no hooks file */ }
  }
  return best;
}

/**
 * The desktop app's id for a session while it runs (local_…), and the desktop session that started it, if one did (closed ones too).
 * ponytail: the starter is named only in the child's system prompt (`SendMessage` (`to`: `local_…`)); if the app rewords
 * that, sub-sessions just list at top level. Reads the transcript's first 2 MB, where the first prompt snapshot sits.
 */
export async function desktopFamily(sdkId: string): Promise<{ host: string | null; parentHost: string | null } | null> {
  let host: string | undefined;
  for (const f of await readdir(RUNNING).catch(() => [] as string[])) {
    if (!f.endsWith('.json')) continue;
    try { const r = JSON.parse(await readFile(join(RUNNING, f), 'utf8')); if (r.sessionId === sdkId && r.hostSessionId) host = r.hostSessionId; } catch { /* half-written */ }
  }
  const file = await transcriptFile(sdkId);
  if (!host && !file) return null;
  let head = '';
  if (file) { const h = await open(file); try { const b = Buffer.alloc(2 << 20); head = b.subarray(0, (await h.read(b, 0, b.length, 0)).bytesRead).toString('utf8'); } finally { await h.close(); } }
  for (const line of head.split('\n')) {
    if (!line.includes('"prompt_snapshot"')) continue;
    const m = line.match(/\(`to`: `(local_[0-9a-f-]{36})`\)/);
    if (m && m[1] !== host) return { host: host ?? null, parentHost: m[1] };
  }
  return { host: host ?? null, parentHost: null };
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

/** transcriptFile, sync: whether Claude Code still has the session's transcript (any project folder). */
export function transcriptExists(id: string): boolean {
  try { return readdirSync(ROOT).some((d) => existsSync(join(ROOT, d, `${id}.jsonl`))); } catch { return false; }
}

/** What `/rename` writes: Claude Code (terminal and desktop app) shows the session by this title in its lists. */
export async function titleTranscript(sdkId: string | null | undefined, title: string) {
  const f = sdkId && (await transcriptFile(sdkId));
  if (f) await appendFile(f, JSON.stringify({ type: 'custom-title', customTitle: title, sessionId: sdkId }) + '\n').catch(() => {});
}
