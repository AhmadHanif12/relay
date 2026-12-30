import { getSessionMessages } from '@anthropic-ai/claude-agent-sdk';
import { mkdir, open, readFile, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { db, sessions, inContext } from './db.js';
import { heldOnComputer, transcriptEvents, transcriptFile } from './terminal.js';
import * as codex from './codex.js';

// Rewind: the conversation goes back to just before one of its prompts, as /rewind does in Claude Code; optionally the
// files Claude edited go back too, from the backups Claude Code keeps (~/.claude/file-history/<session>/). The prompt's
// events stay in Relay's log but are hidden (a relay_rewind event marks the range) and its text goes back in the composer.

type Fail = Error & { statusCode: number };
const fail = (statusCode: number, msg: string): never => { throw Object.assign(new Error(msg), { statusCode }) as Fail; };

const q = {
  prompts: db.prepare(`SELECT seq, json FROM events WHERE session_id = ? AND type = 'relay_prompt' AND seq >= ? ORDER BY seq`),
  pending: db.prepare(`SELECT r.json FROM events r WHERE r.session_id = ? AND r.type = 'relay_rewind'
    AND NOT EXISTS (SELECT 1 FROM events p WHERE p.session_id = r.session_id AND p.type IN ('relay_prompt', 'assistant') AND p.seq > r.seq) ORDER BY r.seq DESC LIMIT 1`),
};

const clearedSince = db.prepare(`SELECT 1 FROM events WHERE session_id = ? AND type = 'relay_clear' AND seq > ? LIMIT 1`);

/** A rewind of Relay's own session not yet run: where its next CLI resumes (resumeSessionAt). */
export const pendingRewind = (sessionId: string): string | null => {
  const r = q.pending.get(sessionId) as { json: string } | undefined;
  return r ? JSON.parse(r.json).at ?? null : null;
};

const rawText = (m: any): string => { const c = m?.content; return typeof c === 'string' ? c : Array.isArray(c) ? c.filter((b: any) => b?.type === 'text').map((b: any) => b.text).join('\n') : ''; };
const promptOf = (m: { type: string; message: unknown }) =>
  m.type === 'user' ? (transcriptEvents(JSON.stringify({ type: 'user', message: m.message }), '').find((e) => e.type === 'relay_prompt')?.data.text as string | undefined) : undefined;

const sameText = (rows: { json: string }[], text: string) => rows.filter((r) => String(JSON.parse(r.json).text ?? '').trim() === text).length;
/** The prompt at `seq` in Relay's log, and how many later prompts say the same (to count back from the end). */
function promptRow(sessionId: string, seq: number) {
  const mine = inContext(sessionId, q.prompts.all(sessionId, seq) as { seq: number; json: string }[]);
  if (mine[0]?.seq !== seq) fail(404, 'No such prompt');
  const { text: said, cid } = JSON.parse(mine[0].json) as { text?: string; cid?: string }; // cid: the id Codex has it under
  const text = String(said ?? '').trim();
  return { text, cid, later: sameText(mine.slice(1), text) };
}

/**
 * The transcript entry of the prompt at `seq` in Relay's log: the same text, counted from the end (a prompt sent twice).
 * Relay's own prompts reach the transcript with notes or skills around them, so containing the text is enough.
 */
export async function locate(sdkId: string, sessionId: string, seq: number) {
  const { text, later } = promptRow(sessionId, seq);
  const chain = await getSessionMessages(sdkId);
  let skip = later;
  for (let i = chain.length - 1; i >= 0; i--) {
    const t = promptOf(chain[i])?.trim();
    if (t === undefined || !(t === text || (text && t.includes(text)))) continue;
    if (skip-- > 0) continue;
    // For a computer that can't look rows up by uuid (the desktop app): the prompt's own words, and how many later
    // prompts say the same, so it can count back from the end.
    const raw = rawText(chain[i].message);
    const dup = chain.slice(i + 1).filter((m) => m.type === 'user' && rawText(m.message) === raw).length;
    return { text, uuid: chain[i].uuid, keep: chain[i - 1]?.uuid ?? null, raw, dup };
  }
  return fail(409, "Couldn't find that prompt in the conversation (a prompt sent mid-turn can't be rewound to)");
}

type Backup = { backupFileName: string | null };
const EDITS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
/**
 * Files Claude edited since the prompt `uuid`, back as they were when it was sent. Claude Code snapshots the files it
 * has edited at each prompt, as <sha256(path)[:16]>@vN under ~/.claude/file-history/<session>/, and keeps a file's
 * state from before its first edit as @v1. So: a file in the prompt's snapshot goes back to that backup; one first
 * edited after it, to its v1; one with no backup didn't exist then (removed). The files edited since are those in later
 * snapshots plus those the file tools wrote after it (the last turn's are in no snapshot yet). Snapshot paths are
 * relative to the session's folder. Commands' writes aren't tracked, as in Claude Code.
 */
export async function filesAt(sdkId: string, cwd: string, uuid: string): Promise<{ path: string; then: Buffer | null }[]> {
  const file = await transcriptFile(sdkId);
  if (!file) fail(404, 'No transcript');
  const at = new Map<string, string | null>(); // the prompt's snapshot: path -> backup name
  const since = new Set<string>();
  let found = false;
  for (const line of (await readFile(file!, 'utf8')).split('\n')) {
    if (!found && !line.includes(uuid)) continue;
    let o: any;
    try { o = JSON.parse(line); } catch { continue; }
    if (o.type === 'file-history-snapshot') {
      if (o.snapshot?.messageId === uuid) { found = true; for (const [f, b] of Object.entries(o.snapshot.trackedFileBackups ?? {}) as [string, Backup][]) at.set(resolve(cwd, f), b.backupFileName); }
      else if (found) for (const f of Object.keys(o.snapshot?.trackedFileBackups ?? {})) since.add(resolve(cwd, f));
    } else if (found && o.type === 'assistant' && Array.isArray(o.message?.content)) {
      for (const c of o.message.content) if (c?.type === 'tool_use' && EDITS.has(c.name) && typeof (c.input?.file_path ?? c.input?.notebook_path) === 'string') since.add(resolve(cwd, c.input.file_path ?? c.input.notebook_path));
    }
  }
  if (!found) fail(409, 'No file backups for that prompt (sent mid-turn, or from before Relay kept them): rewind the conversation only');
  const dir = join(homedir(), '.claude', 'file-history', sdkId);
  const out: { path: string; then: Buffer | null }[] = [];
  for (const path of new Set([...at.keys(), ...since])) {
    const name = at.has(path) ? at.get(path) : `${createHash('sha256').update(path).digest('hex').slice(0, 16)}@v1`;
    const then = name ? await readFile(join(dir, name)).catch(() => null) : null;
    if (name && !then && at.has(path)) continue; // a backup that should be there isn't: leave the file
    const now = await readFile(path).catch(() => null);
    if (then ? !now?.equals(then) : now) out.push({ path, then });
  }
  return out;
}

/** Puts the files back (filesAt); null = the file goes. */
export async function putBack(files: { path: string; then: Buffer | null }[]) {
  for (const f of files) {
    if (!f.then) await rm(f.path, { force: true });
    else { await mkdir(dirname(f.path), { recursive: true }); await writeFile(f.path, f.then); }
  }
  return files.map((f) => f.path);
}

export type Rewinders = {
  running: (sessionId: string) => boolean;
  /** Sends the rewind to the computer's session (its mod); null = no mod there. */
  onComputer: (sdkId: string, at: { uuid: string; raw: string; dup: number }) => Promise<{ ok: boolean; why?: string } | null>;
  /** Closes Relay's own idle CLI so the next prompt resumes at the rewind; false = it can't close now. */
  closeOwn: (sessionId: string) => boolean;
  emit: (sessionId: string, type: string, data: unknown) => void;
};

/** Sessions being rewound now: what's sent to one meanwhile waits for this (runner.ts sendPrompt), or the rewind would take it back too. */
export const rewinding = new Map<string, Promise<unknown>>();

/** Rewinds the session to just before the prompt at `seq`; `code`: the files too. Returns the prompt's text. */
export async function rewind(sessionId: string, seq: number, code: boolean, r: Rewinders) {
  if (rewinding.has(sessionId)) fail(409, 'Already rewinding');
  const done = rewindNow(sessionId, seq, code, r).finally(() => rewinding.delete(sessionId));
  rewinding.set(sessionId, done.catch(() => {}));
  return done;
}
async function rewindNow(sessionId: string, seq: number, code: boolean, r: Rewinders) {
  const s = sessions.get(sessionId) ?? fail(404, 'not found');
  if (!s.sdk_session_id) fail(400, 'Nothing to rewind');
  if (clearedSince.get(sessionId, seq)) fail(409, "That's from before a /clear: the agent no longer has it");
  if (r.running(sessionId)) fail(409, `${s.agent === 'codex' ? 'Codex' : 'Claude'} is working: stop it first`);
  if (s.agent === 'codex') {
    if (code) fail(400, "Codex keeps no copies of the files it edits: rewind the conversation only");
    const { text, later, cid } = promptRow(sessionId, seq);
    const alike = sameText(inContext(sessionId, q.prompts.all(sessionId, 0) as { seq: number; json: string }[]), text);
    const found = await codex.rewindTo(sessionId, { text, later, cid, alike }).catch((e: Error) =>
      fail(409, /paginated/.test(e.message) ? 'This conversation was started by an older Codex, which can\'t rewind it' : `Codex couldn't rewind: ${e.message}`));
    if (!found) fail(409, "Couldn't find that prompt in the conversation (a prompt sent mid-turn can't be rewound to)");
    r.emit(sessionId, 'relay_rewind', { from: seq, at: null, text });
    return { text, files: undefined };
  }
  const sdk = s.sdk_session_id!;
  const t = await locate(sdk, sessionId, seq);
  const plan = code ? await filesAt(sdk, s.cwd, t.uuid) : undefined; // before anything changes: it can refuse
  const there = await r.onComputer(sdk, t);
  if (there && !there.ok) fail(409, there.why || "Your computer couldn't rewind");
  if (!there) {
    if (heldOnComputer(sdk)) fail(409, 'Open on your computer without the Relay mod: rewind it there');
    if (!r.closeOwn(sessionId)) fail(409, 'A background task is still running: stop it first');
    if (!t.keep) sessions.update(sessionId, { sdk_session_id: null }); // the first prompt: start over
  }
  const files = plan && (await putBack(plan));
  r.emit(sessionId, 'relay_rewind', { from: seq, at: there ? null : t.keep, text: t.text, ...(files && { files }) });
  return { text: t.text, files };
}

// ---------------------------------------------------------------- rewound on the computer
// /rewind in a terminal or the desktop app writes nothing; the next prompt just names an older message as its parent.
// Seen here as a prompt whose parent isn't the message before it: the prompts on the dropped branch, if they're the
// chat's latest, are hidden the same way. tips: the last message read per session.
const tips = new Map<string, string>();
const inChain = (o: any) => typeof o?.uuid === 'string' && !o.isSidechain && ['user', 'assistant', 'attachment', 'system'].includes(o.type);
const lineJson = (l: string) => { try { return JSON.parse(l); } catch { return null; } };
const promptAt = (o: any) => transcriptEvents(JSON.stringify(o), '').find((e) => e.type === 'relay_prompt')?.data.text as string | undefined;
const visiblePrompts = db.prepare(`SELECT seq, json FROM events WHERE session_id = ? AND type = 'relay_prompt' ORDER BY seq`);
/** The prompts still in the conversation, newest first, for the apps' /rewind list (no scrolling back to find one).
 *  first: the conversation's opening prompt, which can't be rewound to (nothing before it). */
// Built-in commands that run on the computer and never reach the model: not a turn of the conversation to go back to.
const LOCAL_COMMAND = /^\/(rename|compact|rewind|clear|model|effort|permissions|context|cost|usage|status|config|help|resume|exit|btw)\b/;
export function promptsOf(sessionId: string): { seq: number; text: string; first: boolean }[] {
  const shown = inContext(sessionId, visiblePrompts.all(sessionId) as { seq: number; json: string }[]);
  const review = sessions.get(sessionId)?.agent === 'codex' ? /^\/(review|goal)(\s|$)/ : /^$/; // Codex's own review and goals: no message in its history to go back to
  return shown.map((r, i) => ({ seq: r.seq, text: String(JSON.parse(r.json).text ?? ''), first: i === 0 }))
    .filter((p) => !LOCAL_COMMAND.test(p.text.trim()) && !review.test(p.text.trim())).map((p) => ({ ...p, text: p.text.slice(0, 300) })).reverse();
}

/** The last message before byte `at` of the transcript (after a restart: no tip in memory). */
async function tipBefore(file: string, at: number) {
  const fh = await open(file, 'r');
  try {
    const n = Math.min(at, 256 << 10), buf = Buffer.alloc(n);
    await fh.read(buf, 0, n, at - n);
    return buf.toString('utf8').split('\n').map(lineJson).filter(inChain).at(-1)?.uuid as string | undefined;
  } finally { await fh.close(); }
}

/** Called with each new piece of a computer session's transcript (from byte `from`), before its events are added. */
export async function seeComputerRewind(sessionId: string, file: string, from: number, chunk: string, emit: Rewinders['emit']) {
  let tip = tips.get(sessionId) ?? (from > 0 ? await tipBefore(file, from) : undefined);
  for (const line of chunk.split('\n')) {
    if (!line.includes('"uuid"')) continue;
    const o = lineJson(line);
    if (!inChain(o)) continue;
    // No parent: rewound to before the first prompt.
    if (tip && o.type === 'user' && o.parentUuid !== tip && !o.entrypoint?.startsWith('sdk') && promptAt(o) !== undefined)
      await dropBranch(sessionId, file, tip, o.parentUuid ?? undefined, emit, true);
    tip = o.uuid;
  }
  if (tip) tips.set(sessionId, tip);
}

/** typed: the new prompt was typed on the computer (not a fork the desktop app made on a rewind). */
async function dropBranch(sessionId: string, file: string, tip: string, kept: string | undefined, emit: Rewinders['emit'], typed = false) {
  const byId = new Map<string, any>();
  for (const l of (await readFile(file, 'utf8')).split('\n')) { if (!l.includes('"uuid"')) continue; const o = lineJson(l); if (inChain(o)) byId.set(o.uuid, o); }
  const dropped: string[] = [];
  let cur: string | undefined = tip, relay = false;
  while (cur && cur !== kept) {
    const o = byId.get(cur);
    if (!o) return;
    const t = promptAt(o);
    if (t !== undefined) { dropped.unshift(t.trim()); relay ||= !!o.entrypoint?.startsWith('sdk'); }
    cur = o.parentUuid ?? undefined;
  }
  if (cur !== kept || !dropped.length) return; // not a rewind of this branch (or nothing a person typed was dropped)
  // Typed on the computer past a turn Relay's own Claude ran (two writers on one session: the computer's copy still had
  // its older chat in memory). Nobody rewound: the phone's turn stays, the computer just never saw it.
  if (typed && relay) {
    emit(sessionId, 'relay_error', { message: "Your computer didn't see the turn run from your phone: Claude there went on from before it" });
    return;
  }
  // Only if they're the chat's latest prompts, in order (prompts between them are from older dropped branches): a
  // rewind made from the phone already hid them.
  const shown = inContext(sessionId, visiblePrompts.all(sessionId) as { seq: number; json: string }[]);
  const like = (r: { json: string }, d: string) => { const t = String(JSON.parse(r.json).text ?? '').trim(); return t === d || (!!t && d.includes(t)); };
  let i = shown.length, j = dropped.length;
  while (j > 0 && i > 0) if (like(shown[--i], dropped[j - 1])) j--;
  const same = j === 0 && like(shown.at(-1)!, dropped.at(-1)!);
  if (same) emit(sessionId, 'relay_rewind', { from: shown[i].seq, at: null, text: dropped[0], on: 'computer' });
}

/** /clear: the session leaves its conversation for a new one; null = the next message starts it. */
export function startOver(sessionId: string, sdkId: string | null, emit: Rewinders['emit']) {
  tips.delete(sessionId);
  sessions.update(sessionId, { sdk_session_id: sdkId });
  sessions.setSynced(sessionId, sdkId ? 0 : null); // one begun on the computer is read from its start
  emit(sessionId, 'relay_clear', {});
}

// ---------------------------------------------------------------- the desktop app's rewind: a fork
// The desktop app rewinds by forking: a new session (new file, new id) holding the kept messages under their own uuids,
// then the new prompt. Seen when its mod first reports that new id: the Relay session whose transcript holds those
// uuids follows it (its sdk id moves to the fork) instead of the fork coming in as a second copy.

// Ids a Relay session moved off when it followed a fork: never followed back, nor brought in again as a session of their
// own (a window still open on the old one keeps polling).
db.exec(`CREATE TABLE IF NOT EXISTS left_sdk (sdk_id TEXT PRIMARY KEY, session_id TEXT NOT NULL)`);
const leftGet = db.prepare(`SELECT session_id FROM left_sdk WHERE sdk_id = ?`);
const leftSet = db.prepare(`INSERT OR REPLACE INTO left_sdk (sdk_id, session_id) VALUES (?, ?)`);
export const wasLeft = (sdkId: string) => !!leftGet.get(sdkId);
/** The Relay session that followed a fork off this id (kept over a restart), if one did. */
export const leftFor = (sdkId: string) => (leftGet.get(sdkId) as { session_id: string } | undefined)?.session_id;

/** The Relay session `forkId` was forked from, or null. Points it at the fork and hides what the fork dropped. */
export async function followFork(forkId: string, cwd: string, emit: Rewinders['emit']): Promise<string | null> {
  if (wasLeft(forkId)) return null;
  const forkFile = await transcriptFile(forkId);
  if (!forkFile) return null;
  const raw = await readFile(forkFile);
  const whole = raw.subarray(0, raw.lastIndexOf(10) + 1); // a line still being written is read with the next sync
  const forkIds = whole.toString('utf8').split('\n').map(lineJson).filter(inChain);
  const firstPrompt = forkIds.find((o) => o.type === 'user' && promptAt(o) !== undefined)?.uuid;
  if (!firstPrompt) return null;
  const needle = Buffer.from(`"uuid":"${firstPrompt}"`);
  for (const s of sessions.list()) {
    if (s.cwd !== cwd || !s.sdk_session_id || s.sdk_session_id === forkId || s.agent === 'codex') continue;
    const file = await transcriptFile(s.sdk_session_id);
    if (!file) continue;
    const mineRaw = await readFile(file);
    if (mineRaw.indexOf(needle) < 0) continue;
    // Still open on the computer: a side chat ("btw") beside it, a conversation of its own, not a rewind of it.
    if (heldOnComputer(s.sdk_session_id)) return null;
    const mine = mineRaw.toString('utf8').split('\n').map(lineJson).filter(inChain);
    const have = new Set(mine.map((o) => o.uuid));
    const at = forkIds.findIndex((o) => !have.has(o.uuid)); // the fork's first own message
    const tip = mine.at(-1)?.uuid;
    leftSet.run(s.sdk_session_id, s.id);
    sessions.update(s.id, { sdk_session_id: forkId });
    if (at >= 0 && tip) await dropBranch(s.id, file, tip, forkIds[at].parentUuid ?? undefined, emit);
    // Read the fork on from its first own message (what came before is the session's already): that line's first byte.
    const own = at < 0 ? -1 : whole.indexOf(Buffer.from(`"uuid":"${forkIds[at].uuid}"`));
    sessions.setSynced(s.id, own < 0 ? whole.length : whole.lastIndexOf(10, own) + 1);
    if (at > 0) tips.set(s.id, forkIds[at - 1].uuid);
    return s.id;
  }
  return null;
}
