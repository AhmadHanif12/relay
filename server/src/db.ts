import Database from 'better-sqlite3';
import { homedir } from 'node:os';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

export const dir = process.env.RELAY_DATA ?? join(homedir(), '.local/share/relay');
mkdirSync(dir, { recursive: true });
export const db = new Database(join(dir, 'relay.db'));
db.pragma('journal_mode = WAL');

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
`);

if (!(db.prepare(`PRAGMA table_info(sessions)`).all() as { name: string }[]).some((c) => c.name === 'archived'))
  db.exec(`ALTER TABLE sessions ADD COLUMN archived INTEGER NOT NULL DEFAULT 0`);
for (const col of ['effort', 'compact_window'])
  if (!(db.prepare(`PRAGMA table_info(sessions)`).all() as { name: string }[]).some((c) => c.name === col))
    db.exec(`ALTER TABLE sessions ADD COLUMN ${col} TEXT`);

// Server just started: nothing can still be running.
db.prepare(`UPDATE sessions SET status = 'idle' WHERE status = 'running'`).run();

export type Session = {
  id: string; parent_id: string | null; sdk_session_id: string | null; cwd: string; title: string;
  model: string; permission_mode: string; effort: string | null; compact_window: string | null; status: string; created_at: number; updated_at: number;
};
export type Event = { seq: number; type: string; data: unknown };

const q = {
  insert: db.prepare(`INSERT INTO sessions (id, parent_id, sdk_session_id, cwd, title, model, permission_mode, effort, compact_window, status, created_at, updated_at)
    VALUES (@id, @parent_id, NULL, @cwd, @title, @model, @permission_mode, @effort, @compact_window, 'idle', @now, @now)`),
  get: db.prepare(`SELECT * FROM sessions WHERE id = ?`),
  list: db.prepare(`SELECT * FROM sessions WHERE archived = 0 ORDER BY updated_at DESC LIMIT 100`),
  archive: db.prepare(`UPDATE sessions SET archived = 1 WHERE id = ?`),
  children: db.prepare(`SELECT * FROM sessions WHERE parent_id = ? ORDER BY created_at`),
  recentCwds: db.prepare(`SELECT cwd FROM sessions GROUP BY cwd ORDER BY MAX(updated_at) DESC LIMIT 6`),
  maxSeq: db.prepare(`SELECT COALESCE(MAX(seq), 0) AS s FROM events WHERE session_id = ?`),
  addEvent: db.prepare(`INSERT INTO events (session_id, seq, type, json) VALUES (?, ?, ?, ?)`),
  eventsAfter: db.prepare(`SELECT seq, type, json FROM events WHERE session_id = ? AND seq > ? ORDER BY seq`),
};

export const sessions = {
  create(s: { id: string; parent_id?: string | null; cwd: string; title: string; model: string; permission_mode: string; effort: string | null; compact_window: string | null }) {
    q.insert.run({ parent_id: null, ...s, now: Date.now() });
  },
  get: (id: string) => q.get.get(id) as Session | undefined,
  list: () => q.list.all() as Session[],
  archive: (id: string) => q.archive.run(id).changes > 0,
  children: (id: string) => q.children.all(id) as Session[],
  recentCwds: () => (q.recentCwds.all() as { cwd: string }[]).map((r) => r.cwd),
  update(id: string, patch: Partial<Pick<Session, 'title' | 'sdk_session_id' | 'status' | 'model' | 'permission_mode' | 'effort' | 'compact_window'>>) {
    const keys = Object.keys(patch);
    db.prepare(`UPDATE sessions SET ${keys.map((k) => `${k} = @${k}`).join(', ')}, updated_at = @now WHERE id = @id`)
      .run({ ...patch, id, now: Date.now() });
  },
};

export const events = {
  // ponytail: MAX(seq) per append is fine at chat volume; cache per session if it shows up in profiles.
  append(sessionId: string, type: string, data: unknown): Event {
    const seq = (q.maxSeq.get(sessionId) as { s: number }).s + 1;
    q.addEvent.run(sessionId, seq, type, JSON.stringify(data));
    return { seq, type, data };
  },
  after(sessionId: string, seq: number): Event[] {
    return (q.eventsAfter.all(sessionId, seq) as { seq: number; type: string; json: string }[])
      .map((r) => ({ seq: r.seq, type: r.type, data: JSON.parse(r.json) }));
  },
};
