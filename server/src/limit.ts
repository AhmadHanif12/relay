// A plan limit stopped a turn and its reset time is known (relay_limit {resetsAt}): the chat offers "Continue then", and
// Relay sends the follow-up once the limit has reset. relay_limit_set {seq, state, at?} says what became of that offer:
// scheduled | cancelled | sent. The event log is the store: what's scheduled is read back from it after a restart.
import { db, sessions } from './db.js';
import { bridgeOf } from './bridge.js';
import { limitOver } from './loops.js';
import { rewinding } from './rewind.js';
import { emit, notice, sendPrompt, syncOutside, waitingOn } from './runner.js';
import { heldOnComputer } from './terminal.js';

const HELD_MS = 2 * 60_000; // how long a session open on the computer gets for its mod to connect
const MARGIN = 60_000; // the reset time is to the second, and this clock may be a little ahead
export const CONTINUE = 'The usage limit has reset. Carry on from where you left off.';

type Due = { seq: number; at: number; again?: boolean; held?: number }; // again: the one second try, after the limit still held; held: since when it's out of reach
const due = new Map<string, Due>();
/** Sessions going on what Relay sent, until the model answers or the user says something: a limit hit now is the old one. */
const sentHere = new Map<string, { again: boolean }>();

const latest = db.prepare(`SELECT seq, json FROM events WHERE session_id = ? AND type = 'relay_limit' ORDER BY seq DESC LIMIT 1`);
const movedOn = db.prepare(`SELECT 1 FROM events WHERE session_id = ? AND seq > ? AND type IN ('relay_prompt', 'relay_rewind') AND COALESCE(json_extract(json, '$.from'), '') <> 'child' LIMIT 1`);
const left = db.prepare(`SELECT e.session_id AS id, e.json FROM sessions s JOIN events e ON e.session_id = s.id AND e.type = 'relay_limit_set'
  WHERE json_extract(e.json, '$.state') = 'scheduled' AND NOT EXISTS (SELECT 1 FROM events x WHERE x.session_id = s.id AND x.type = 'relay_limit_set' AND x.seq > e.seq)`);

function plan(id: string, d: Due) {
  due.set(id, d);
  emit(id, 'relay_limit_set', { ...d, state: 'scheduled' });
}

/** The user's "Continue then" on the offer at `seq`. Returns why not, or null. */
export function schedule(id: string, seq: number, now = Date.now()): string | null {
  const o = latest.get(id) as { seq: number; json: string } | undefined;
  if (!o || o.seq !== seq || movedOn.get(id, seq)) return 'The session has moved on since';
  if (due.get(id)?.seq === seq) return null; // tapped twice
  cancel(id);
  plan(id, { seq, at: Math.max(now, JSON.parse(o.json).resetsAt + MARGIN) });
  return null;
}

/** Also what Stop does (runner.ts interrupt). false = nothing was scheduled (it went out, or was cancelled). */
export function cancel(id: string): boolean {
  sentHere.delete(id);
  const d = due.get(id);
  if (!d) return false;
  due.delete(id);
  emit(id, 'relay_limit_set', { seq: d.seq, state: 'cancelled' });
  return true;
}

/** Every event about to be logged (runner.ts emit), wherever it came from: the phone, the computer, a laptop on Codex. */
export function before(id: string, type: string, data: any) {
  if ((type === 'relay_prompt' && data?.from !== 'child') || type === 'relay_rewind') cancel(id);
  else if (type === 'assistant' && !data?.parent_tool_use_id && !data?.error && data?.message?.model !== '<synthetic>') sentHere.delete(id); // it got through
}

/** A relay_limit was just logged. The limit still held when Relay carried on: once more at the new reset, then it's the user's call. */
export function hit(id: string, seq: number, resetsAt: number) {
  const mine = sentHere.get(id);
  if (!mine) return;
  sentHere.delete(id);
  if (!mine.again) plan(id, { seq, at: resetsAt + MARGIN, again: true });
  tell(id, mine.again ? "Still at the usage limit, so Relay stopped trying. Open the chat to continue at the next reset" : 'Still at the usage limit. Relay tries once more when it resets');
}

const tell = (id: string, preview: string, error = false) => notice({ kind: 'done', sessionId: id, title: sessions.get(id)?.title ?? 'Session', preview, error });

export async function tick(now = Date.now()) {
  for (const [id, d] of [...due]) {
    const s = sessions.get(id);
    if (!s) { due.delete(id); continue; }
    if (s.archived) { cancel(id); continue; } // also from the desktop app (mirrorArchived)
    if (now < d.at || s.status === 'running') continue; // busy with something else (a sub-session's report): after that
    await syncOutside(id); // something typed on the computer meanwhile cancels it
    if (due.get(id) !== d || sessions.get(id)?.status === 'running') continue;
    if (rewinding.has(id) || waitingOn(id).length) continue; // a rewind cancels it; a question still open is answered first, not dismissed
    // Open on the computer without the mod: running it here too would make a second copy. The mod may still be on its way.
    if (s.agent === 'claude' && s.sdk_session_id && heldOnComputer(s.sdk_session_id) && !bridgeOf(s.sdk_session_id)) {
      if (now - (d.held ??= now) < HELD_MS) continue;
      cancel(id);
      emit(id, 'relay_error', { message: "The limit has reset, but this session is open on your computer without the Relay mod, so Relay didn't carry on. Continue it there, or close it there and send a message here." });
      tell(id, "The limit has reset, but it's open on your computer: continue it there", true);
      continue;
    }
    due.delete(id);
    emit(id, 'relay_limit_set', { seq: d.seq, state: 'sent' }); // first: a crash in between must not send it twice
    try {
      sendPrompt(id, CONTINUE);
      limitOver(id);
      sentHere.set(id, { again: !!d.again });
      tell(id, 'The usage limit has reset: carrying on');
    } catch (e) {
      emit(id, 'relay_limit_set', { seq: d.seq, state: 'cancelled' });
      emit(id, 'relay_error', { message: `Couldn't carry on after the limit: ${(e as Error).message}` });
      tell(id, '', true);
    }
  }
}

/** At startup, before anything can be said that cancels one. */
export function restore() {
  for (const r of left.all() as { id: string; json: string }[]) { const { seq, at, again } = JSON.parse(r.json); due.set(r.id, { seq, at, again }); }
}

/** A clock looked at every few seconds, not one long timer: those stand still while the computer sleeps. */
export function start(everyMs = 15_000) {
  setInterval(() => void tick().catch((e) => console.error('limit', e)), everyMs).unref();
}
