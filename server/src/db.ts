import { DatabaseSync } from 'node:sqlite';
import { homedir } from 'node:os';
import { chmodSync, mkdirSync, existsSync, writeFileSync, rmSync, statSync, realpathSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';

export const dir = process.env.RELAY_DATA ?? join(homedir(), '.local/share/relay');
mkdirSync(dir, { recursive: true });
// Only this user may write here: with a umask of 002 it came out group-writable, and Codex (0.179) refuses a socket in such a folder.
if (process.platform !== 'win32') try { chmodSync(dir, statSync(dir).mode & 0o7755); } catch { /* not ours to change */ }
// Node's built-in SQLite (22.13+): same file format as before, and no native module to compile on install.
export const db = new DatabaseSync(join(dir, 'relay.db'), { timeout: 5000 });
export const UPLOADS = join(dir, 'uploads');
export const IMAGE_TYPES: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
const realFiles = () => { try { return realpathSync(join(UPLOADS, 'files')); } catch { return null; } };
export const uploadPath = (img: { id: string; media_type: string }) => join(UPLOADS, `${img.id}.${IMAGE_TYPES[img.media_type]}`);
db.exec('PRAGMA journal_mode = WAL');
// The WAL file keeps its biggest size otherwise (a VACUUM writes the whole database through it).
db.exec('PRAGMA journal_size_limit = 67108864');

db.exec(`
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  parent_id TEXT,
  sdk_session_id TEXT,
  cwd TEXT NOT NULL,
  title TEXT NOT NULL,
  model TEXT NOT NULL,
  permission_mode TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS events (
  session_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  type TEXT NOT NULL,
  json TEXT NOT NULL,
  PRIMARY KEY (session_id, seq)
);
-- The few rare event types looked up per request (relay_rewind, relay_plan) without scanning the session's log.
CREATE INDEX IF NOT EXISTS events_by_type ON events (session_id, type, seq);
`);

if (!(db.prepare(`PRAGMA table_info(sessions)`).all() as { name: string }[]).some((c) => c.name === 'archived'))
  db.exec(`ALTER TABLE sessions ADD COLUMN archived INTEGER NOT NULL DEFAULT 0`);
for (const col of ['effort', 'compact_window', 'speed'])
  if (!(db.prepare(`PRAGMA table_info(sessions)`).all() as { name: string }[]).some((c) => c.name === col))
    db.exec(`ALTER TABLE sessions ADD COLUMN ${col} TEXT`);
// Which CLI runs the session. For 'codex', sdk_session_id holds the Codex thread id.
if (!(db.prepare(`PRAGMA table_info(sessions)`).all() as { name: string }[]).some((c) => c.name === 'agent'))
  db.exec(`ALTER TABLE sessions ADD COLUMN agent TEXT NOT NULL DEFAULT 'claude'`);
// Bytes of the Claude Code transcript already checked for messages added outside Relay (desktop app, terminal).
if (!(db.prepare(`PRAGMA table_info(sessions)`).all() as { name: string }[]).some((c) => c.name === 'synced_size'))
  db.exec(`ALTER TABLE sessions ADD COLUMN synced_size INTEGER`);
// The desktop app's id for the session (local_…) and the one of the desktop session that started it: list nesting only.
for (const col of ['host_id', 'parent_host'])
  if (!(db.prepare(`PRAGMA table_info(sessions)`).all() as { name: string }[]).some((c) => c.name === col))
    db.exec(`ALTER TABLE sessions ADD COLUMN ${col} TEXT`);

// Server just started: nothing it ran can still be running. Those that were (a restart or crash cut their turn off)
// are told and picked up again by runner.resumeCutOff once the server listens.
export const cutOff = (db.prepare(`SELECT id FROM sessions WHERE status = 'running'`).all() as { id: string }[]).map((r) => r.id);
db.prepare(`UPDATE sessions SET status = 'idle' WHERE status = 'running'`).run();

export type Session = {
  id: string; parent_id: string | null; sdk_session_id: string | null; cwd: string; title: string; agent: Agent;
  model: string; permission_mode: string; effort: string | null; compact_window: string | null; speed: string | null; status: string; created_at: number; updated_at: number;
  synced_size?: number | null; archived?: number;
};
export type Event = { seq: number; type: string; data: unknown };
export type Agent = 'claude' | 'codex';

// Event types a chat client draws (plus relay_status for the running dot). Everything else (system
// init/hooks/thinking, rate limits, subagent traffic) is live-only noise and stays out of history.
const SHOWN = `type IN ('relay_prompt', 'relay_child', 'relay_file', 'relay_approval', 'relay_approval_result', 'relay_partial_text',
  'relay_error', 'relay_settings', 'relay_status', 'assistant', 'user', 'result', 'prompt_suggestion', 'relay_compact', 'relay_changes', 'relay_changes_done', 'relay_tool_changes', 'relay_checks', 'relay_checks_sent', 'relay_plan', 'relay_rewind', 'relay_unqueued', 'relay_queued', 'relay_held', 'relay_takeover', 'relay_delivered', 'relay_limit', 'relay_limit_set', 'relay_loops') AND json_extract(json, '$.parent_tool_use_id') IS NULL`;

const q = {
  insert: db.prepare(`INSERT INTO sessions (id, parent_id, sdk_session_id, cwd, title, agent, model, permission_mode, effort, compact_window, speed, status, created_at, updated_at)
    VALUES (@id, @parent_id, NULL, @cwd, @title, @agent, @model, @permission_mode, @effort, @compact_window, @speed, 'idle', @now, @now)`),
  get: db.prepare(`SELECT * FROM sessions WHERE id = ?`),
  bySdk: db.prepare(`SELECT * FROM sessions WHERE sdk_session_id = ? ORDER BY created_at LIMIT 1`),
  sdkIds: db.prepare(`SELECT sdk_session_id AS s FROM sessions WHERE sdk_session_id IS NOT NULL`),
  list: db.prepare(`SELECT * FROM sessions WHERE archived = 0 ORDER BY updated_at DESC LIMIT 100`),
  archive: db.prepare(`UPDATE sessions SET archived = 1 WHERE id = ?`),
  children: db.prepare(`SELECT * FROM sessions WHERE parent_id = ? ORDER BY created_at`),
  hostParents: db.prepare(`SELECT c.id, (SELECT p.id FROM sessions p WHERE p.host_id = c.parent_host AND p.id != c.id AND p.archived = 0 ORDER BY p.updated_at DESC LIMIT 1) AS pid
    FROM sessions c WHERE c.parent_host IS NOT NULL`),
  recentCwds: db.prepare(`SELECT cwd FROM sessions GROUP BY cwd ORDER BY MAX(updated_at) DESC LIMIT 6`),
  maxSeq: db.prepare(`SELECT COALESCE(MAX(seq), 0) AS s FROM events WHERE session_id = ?`),
  addEvent: db.prepare(`INSERT INTO events (session_id, seq, type, json) VALUES (?, ?, ?, ?)`),
  eventsAfter: db.prepare(`SELECT seq, type, json FROM events WHERE session_id = ? AND seq > ? ORDER BY seq`),
  shownAfter: db.prepare(`SELECT seq, type, json FROM events WHERE session_id = ? AND seq > ? AND ${SHOWN} ORDER BY seq`),
  tasks: db.prepare(`SELECT seq, type, json FROM events WHERE session_id = ? AND type = 'system' AND (json_extract(json, '$.subtype') GLOB 'task_*' OR json_extract(json, '$.subtype') = 'background_tasks_changed') ORDER BY seq`),
  removeEvents: db.prepare(`DELETE FROM events WHERE session_id = ?`),
  remove: db.prepare(`DELETE FROM sessions WHERE id = ?`),
  imageEvents: db.prepare(`SELECT seq, type, json FROM events WHERE session_id = ? AND type IN ('relay_prompt', 'user') AND (json LIKE '%"images"%' OR json LIKE '%"image"%' OR json LIKE '%"files"%')`),
  usedElsewhere: db.prepare(`SELECT 1 FROM events WHERE session_id <> ? AND instr(json, ?) > 0 LIMIT 1`),
  // Candidate rows only: instr on raw JSON also hits tool inputs and keys, so search() re-checks the extracted text.
  searchHits: db.prepare(`SELECT e.session_id AS id, e.type, e.json FROM events e WHERE e.type IN ('relay_prompt', 'assistant')
    AND json_extract(e.json, '$.parent_tool_use_id') IS NULL AND instr(lower(e.json), ?) > 0 ORDER BY e.seq DESC`),
  searchTitles: db.prepare(`SELECT * FROM sessions WHERE instr(lower(title), ?) > 0 ORDER BY updated_at DESC LIMIT 50`),
  rewinds: db.prepare(`SELECT seq, json_extract(json, '$.from') AS f FROM events WHERE session_id = ? AND type = 'relay_rewind'`),
  shownBefore: db.prepare(`SELECT seq, type, json FROM events WHERE session_id = ? AND seq < ? AND ${SHOWN} ORDER BY seq DESC LIMIT ?`),
};

export const sessions = {
  create(s: { id: string; parent_id?: string | null; cwd: string; title: string; agent?: Agent; model: string; permission_mode: string; effort: string | null; compact_window: string | null; speed?: string | null }) {
    // Exactly the statement's parameters: node:sqlite rejects unknown names.
    q.insert.run({ id: s.id, parent_id: s.parent_id ?? null, cwd: s.cwd, title: s.title, agent: s.agent ?? 'claude', model: s.model,
      permission_mode: s.permission_mode, effort: s.effort, compact_window: s.compact_window, speed: s.speed ?? null, now: Date.now() });
  },
  get: (id: string) => q.get.get(id) as Session | undefined,
  bySdk: (sdkId: string) => q.bySdk.get(sdkId) as Session | undefined,
  sdkIds: () => new Set((q.sdkIds.all() as { s: string }[]).map((r) => r.s)),
  list: () => q.list.all() as Session[],
  archive: (id: string) => q.archive.run(id).changes > 0,
  children: (id: string) => q.children.all(id) as Session[],
  recentCwds: () => (q.recentCwds.all() as { cwd: string }[]).map((r) => r.cwd),
  /** The desktop app's archive list (its local_ ids), mirrored. A mirrored archive is 2, not 1, so unarchiving there brings
   *  back only those, never one archived here. Sessions keep: whose desktop id Relay never learned, and those busy() says
   *  Relay is running. */
  mirrorArchived(archived: string[], open: string[], busy: (id: string) => boolean) {
    const off = (db.prepare(`SELECT id FROM sessions WHERE archived = 0 AND host_id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(archived)) as { id: string }[])
      .filter((r) => !busy(r.id));
    for (const r of off) db.prepare(`UPDATE sessions SET archived = 2 WHERE id = ?`).run(r.id);
    const on = db.prepare(`UPDATE sessions SET archived = 0 WHERE archived = 2 AND host_id IN (SELECT value FROM json_each(?))`).run(JSON.stringify(open)).changes;
    return { archived: off.length, unarchived: Number(on) };
  },
  /** Archived or not in Codex on the computer: as with the desktop app's, only what was archived there comes back. */
  mirror: (id: string, off: boolean) => db.prepare(`UPDATE sessions SET archived = ? WHERE id = ? AND archived = ?`).run(off ? 2 : 0, id, off ? 0 : 2),
  /** Not a user-visible change, so updated_at stays. */
  setFamily: (id: string, host: string | null, parentHost: string | null) => db.prepare(`UPDATE sessions SET host_id = COALESCE(?, host_id), parent_host = COALESCE(?, parent_host) WHERE id = ?`).run(host, parentHost, id),
  /** Desktop sub-sessions -> the Relay session of the desktop session that started them. Not parent_id: that one is Relay's own (reports, cascades). */
  hostParents: () => new Map((q.hostParents.all() as { id: string; pid: string | null }[]).filter((r) => r.pid).map((r) => [r.id, r.pid!])),
  setSynced: (id: string, size: number | null) => db.prepare(`UPDATE sessions SET synced_size = ? WHERE id = ?`).run(size, id),
  update(id: string, patch: Partial<Pick<Session, 'title' | 'sdk_session_id' | 'status' | 'model' | 'permission_mode' | 'effort' | 'compact_window' | 'speed'>>) {
    const keys = Object.keys(patch);
    db.prepare(`UPDATE sessions SET ${keys.map((k) => `${k} = @${k}`).join(', ')}, updated_at = @now WHERE id = @id`)
      .run({ ...patch, id, now: Date.now() });
  },
};

type Row = { seq: number; type: string; json: string };

/** What a person reads in a prompt or assistant event (no tool calls, no thinking). */
export function eventText(type: string, d: any): string {
  if (type === 'relay_prompt') return typeof d?.text === 'string' ? d.text : '';
  const c = d?.message?.content;
  return Array.isArray(c) ? c.filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n') : '';
}

const snippet = (text: string, at: number, n: number) => {
  const from = Math.max(0, at - 40);
  // Markdown marks read as noise in a one-line preview; `_` stays (snake_case names).
  return (from > 0 ? '…' : '') + text.slice(from, at + n + 80).replace(/\*\*|`|^#+ |\|/gm, '').replace(/\s+/g, ' ').trim();
};

export type Hit = Session & { snippet: string | null };

/** Sessions whose title or chat text contains `query` (case-insensitive), newest first, each with one snippet.
 * ponytail: full scan of prompt/assistant rows (~50 MB is tens of ms); add FTS5 if it gets slow. */
export function search(query: string, limit = 50): Hit[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  const out = new Map<string, Hit>();
  for (const s of q.searchTitles.all(needle) as Session[]) out.set(s.id, { ...s, snippet: null });
  const snippets = new Map<string, string>();
  for (const r of q.searchHits.iterate(needle) as unknown as Iterable<{ id: string; type: string; json: string }>) {
    if (snippets.has(r.id)) continue;
    const text = eventText(r.type, JSON.parse(r.json));
    const at = text.toLowerCase().indexOf(needle);
    if (at >= 0) snippets.set(r.id, snippet(text, at, needle.length));
  }
  for (const [id, sn] of snippets) {
    const hit = out.get(id);
    if (hit) hit.snippet = sn;
    else { const s = q.get.get(id) as Session | undefined; if (s) out.set(id, { ...s, snippet: sn }); }
  }
  return [...out.values()].sort((a, b) => b.updated_at - a.updated_at).slice(0, limit);
}
const row = (r: Row): Event => ({ seq: r.seq, type: r.type, data: JSON.parse(r.json) });

// Uploads route wants a uuid shape.
const hashId = (data: string) => { const h = createHash('sha1').update(data).digest('hex'); return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`; };

/** Tool-result image -> file in uploads, named by content hash so every replay reuses it. "<id>.<ext>", or null if not a known base64 image. */
function storeImage(b: any): string | null {
  const src = b?.source;
  const ext = IMAGE_TYPES[src?.media_type];
  if (src?.type !== 'base64' || !ext || typeof src.data !== 'string') return null;
  const id = hashId(src.data);
  const path = uploadPath({ id, media_type: src.media_type });
  if (!existsSync(path)) { mkdirSync(UPLOADS, { recursive: true }); writeFileSync(path, Buffer.from(src.data, 'base64')); }
  return `${id}.${ext}`;
}

/** Deletes a session's events and row (unless `keepRow`), plus the image files only it used. Returns how many files were removed. */
export function removeSession(id: string, keepRow = false): number {
  const files = new Set<string>();
  for (const e of (q.imageEvents.all(id) as Row[]).map(row)) {
    const d = e.data as any;
    if (e.type === 'relay_prompt') for (const i of d.images ?? []) if (IMAGE_TYPES[i?.media_type]) files.add(uploadPath(i)); // pasted: unique per prompt
    // Attached files: each in its own folder under uploads/files (attach.ts); the folder goes with it.
    if (e.type === 'relay_prompt') for (const f of d.files ?? []) if (typeof f?.path === 'string' && dirname(dirname(f.path)) === realFiles()) files.add(dirname(f.path));
    for (const b of Array.isArray(d.message?.content) ? d.message.content : []) for (const c of b?.type === 'tool_result' && Array.isArray(b.content) ? b.content : []) {
      const src = c?.type === 'image' && c.source;
      // Tool-result files are named by content hash, so another chat may show the same file: keep it if so.
      if (src?.type === 'base64' && IMAGE_TYPES[src.media_type] && typeof src.data === 'string' && !q.usedElsewhere.get(id, src.data.slice(0, 2000))) {
        files.add(uploadPath({ id: hashId(src.data), media_type: src.media_type }));
      }
    }
  }
  db.exec('BEGIN');
  try { q.removeEvents.run(id); if (!keepRow) q.remove.run(id); db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; }
  let n = 0;
  for (const f of files) if (existsSync(f)) { rmSync(f, { force: true, recursive: true }); n++; }
  return n;
}

/** Wire copy of an event for chat clients: drops what they never draw. A tool result's `tool_use_result` repeats
 * its content, image blocks carry base64 (tool-result images go to uploads and travel as `file`; others are dropped)
 * and thinking blocks carry signatures (thinking text is kept; redacted and empty ones go); together they are most of a long session's bytes.
 * Never mutates `e` (live events are shared with other listeners). */
export function slim(e: Event): Event {
  const m = (e.data as any)?.message;
  if (e.type === 'assistant' && Array.isArray(m?.content) && m.content.some((b: any) => /thinking/.test(b?.type)))
    return { ...e, data: { ...(e.data as object), message: { ...m, content: m.content.flatMap((b: any) =>
      !/thinking/.test(b?.type) ? [b] : b.type === 'thinking' && b.thinking?.trim() ? [{ type: 'thinking', thinking: b.thinking }] : []) } } };
  if (e.type !== 'user') return e;
  const { tool_use_result: _, ...d } = e.data as any;
  const noData = (b: any) => (b?.type === 'image' || b?.type === 'document' ? { type: b.type } : b);
  const content = d.message?.content;
  if (Array.isArray(content)) d.message = { ...d.message, content: content.map((b: any) =>
    b?.type === 'tool_result' && Array.isArray(b.content)
      ? { ...b, content: b.content.map((c: any) => (c?.type === 'image' ? ((f) => (f ? { type: 'image', file: f } : { type: 'image' }))(storeImage(c)) : noData(c))) }
      : noData(b)) };
  return { ...e, data: d };
}

/** Events minus the ranges a rewind took back ([from, the rewind)): hidden from the chat, kept in the log. */
export function unrewound<E extends { seq: number }>(sessionId: string, list: E[]): E[] {
  const r = q.rewinds.all(sessionId) as { seq: number; f: number }[];
  return r.length ? list.filter((e) => !r.some((x) => e.seq >= x.f && e.seq < x.seq)) : list;
}

const lastClear = db.prepare(`SELECT COALESCE(MAX(seq), 0) AS s FROM events WHERE session_id = ? AND type = 'relay_clear'`);
/** Those still part of the conversation: not rewound, and since the last /clear. */
export const inContext = <E extends { seq: number }>(sessionId: string, list: E[]): E[] => {
  const { s } = lastClear.get(sessionId) as { s: number };
  return unrewound(sessionId, list).filter((e) => e.seq > s);
};

/** relay_prompt {queued} rows (waiting for a computer) with nothing after them that says what became of them. */
const unsettled = db.prepare(`SELECT p.session_id, p.seq FROM events p WHERE p.type = 'relay_prompt' AND json_extract(p.json, '$.queued') = 1
  AND NOT EXISTS (SELECT 1 FROM events u WHERE u.session_id = p.session_id AND u.seq > p.seq
    AND u.type IN ('relay_unqueued', 'relay_delivered') AND json_extract(u.json, '$.seq') = p.seq)`);
export const unsettledQueued = () => unsettled.all() as { session_id: string; seq: number }[];

export const events = {
  // ponytail: MAX(seq) per append is fine at chat volume; cache per session if it shows up in profiles.
  append(sessionId: string, type: string, data: unknown): Event {
    const seq = (q.maxSeq.get(sessionId) as { s: number }).s + 1;
    q.addEvent.run(sessionId, seq, type, JSON.stringify(data));
    return { seq, type, data };
  },
  after(sessionId: string, seq: number): Event[] {
    return (q.eventsAfter.all(sessionId, seq) as Row[]).map(row);
  },
  /** system task_* and background_tasks_changed events (see tasks.ts), without parsing the whole log. */
  tasks: (sessionId: string): Event[] => (q.tasks.all(sessionId) as Row[]).map(row),
  /** Drawable events after `seq`, oldest first. */
  shownAfter: (sessionId: string, seq: number): Event[] => unrewound(sessionId, q.shownAfter.all(sessionId, seq) as Row[]).map((r) => slim(row(r))),
  /** The `limit` newest drawable events before `seq`, oldest first; `before` is the cursor for the next older page, 0 = none left. */
  page(sessionId: string, seq: number, limit: number): { events: Event[]; before: number } {
    const rows = q.shownBefore.all(sessionId, seq, limit + 1) as Row[];
    const more = rows.length > limit;
    const page = rows.slice(0, limit).reverse();
    return { events: unrewound(sessionId, page).map((r) => slim(row(r))), before: more ? page[0].seq : 0 };
  },
};

const DAY = 86_400_000;
const VACUUMED = join(dir, 'vacuumed'); // its mtime: the last VACUUM
/**
 * Keeps relay.db from growing forever (#45). Drops the history of sessions archived here (archived = 1) and idle for
 * `days`: the row stays, so search still finds the title and a desktop session isn't adopted again as a new one. Not
 * those the desktop app archived (2): unarchiving there brings them back with their chat. Plus events whose session is
 * gone. Then a VACUUM at most weekly: deleted rows only leave free pages, the file shrinks only then.
 * ponytail: VACUUM blocks the event loop (~1 s per 100 MB); go incremental_vacuum if databases get much bigger.
 */
export function prune(now = Date.now(), days = 30): { sessions: number; orphans: number; unsent: number; vacuumed: boolean } {
  const old = db.prepare(`SELECT id FROM sessions s WHERE archived = 1 AND updated_at < ? AND EXISTS (SELECT 1 FROM events WHERE session_id = s.id)`)
    .all(now - days * DAY) as { id: string }[];
  for (const { id } of old) removeSession(id, true);
  const orphans = Number(db.prepare(`DELETE FROM events WHERE session_id NOT IN (SELECT id FROM sessions)`).run().changes);
  const unsent = pruneUnsent(now);
  let vacuumed = false;
  if (!existsSync(VACUUMED) || now - statSync(VACUUMED).mtimeMs > 7 * DAY) {
    db.exec('VACUUM');
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    writeFileSync(VACUUMED, new Date(now).toISOString());
    vacuumed = true;
  }
  return { sessions: old.length, orphans, unsent, vacuumed };
}

/** Attached files uploaded but never sent (send failed, chip removed, app closed): their folders, once a day old. */
export function pruneUnsent(now = Date.now()): number {
  const root = realFiles();
  if (!root) return 0;
  const used = new Set<string>(); // as removeSession reads them
  for (const r of db.prepare(`SELECT json FROM events WHERE type = 'relay_prompt' AND json LIKE '%"files"%'`).all() as { json: string }[])
    for (const f of JSON.parse(r.json).files ?? []) if (typeof f?.path === 'string') used.add(dirname(f.path));
  let n = 0;
  for (const id of readdirSync(root)) {
    const p = join(root, id);
    if (used.has(p) || now - statSync(p).mtimeMs < DAY) continue;
    rmSync(p, { recursive: true, force: true }); n++;
  }
  return n;
}
