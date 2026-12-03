import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dir, events, sessions, type Session } from './db.js';
import { insideRoot } from './fsguard.js';
import { outsideSession, outsideEvents, modelAlias, heldOnComputer } from './terminal.js';
import { turnStarting, turnChanges, ask, cancelAsk, emit, expectEcho, forgetEcho, isLive, partial, release, sendPrompt, setStatus, syncOutside, withImages, turnEnded, uploadPath, type Answer, type Image } from './runner.js';

// The bridge: Relay's mod (mod/relay-bridge) runs inside Claude Code in a terminal or the desktop app and connects here.
// A prompt sent from the phone for a session open on the computer then runs in that session itself: one process, one
// conversation, shown live on both. The mod long-polls for commands, reports when turns start and end, and puts
// permission prompts to the phone when asked to (see the mod for when). Relay follows the transcript file for the rest.

type Cmd = { id: string; kind: 'prompt'; text: string } | { id: string; kind: 'interrupt' } | { id: string; kind: 'rename'; title: string };
type Bridge = {
  sdkId: string; surface: string; cwd: string; seen: number;
  running: boolean; away: boolean; fromPhone: boolean; // fromPhone: the running turn was started from the phone
  queue: Cmd[]; wake?: () => void;
  v: number; // the mod's protocol: 2 = runs "rename"
};
const bridges = new Map<string, Bridge>();
const ALIVE_MS = 45_000; // polls come every <= 25 s
const HOLD_MS = 25_000;

/** Shared secret for /api/bridge/*, readable only by this user (bridge.json, 0600). */
export const TOKEN = randomBytes(24).toString('hex');
export const goodToken = (t: unknown) => typeof t === 'string' && t.length === TOKEN.length && timingSafeEqual(Buffer.from(t), Buffer.from(TOKEN));
/** Where the mod finds us: the socket (Linux) or loopback port, and the token. */
export function advertise(at: { socket?: string; port?: number }) {
  writeFileSync(join(dir, 'bridge.json'), JSON.stringify({ ...at, token: TOKEN, pid: process.pid }), { mode: 0o600 });
}

const alive = (b?: Bridge) => (b && Date.now() - b.seen < ALIVE_MS ? b : null);
/** The computer session holding this Claude session, if its mod is connected. */
export const bridgeOf = (sdkId: string | null | undefined) => (sdkId ? alive(bridges.get(sdkId)) : null);
/** A turn is running in a terminal or the desktop app (keeps the computer awake, see awake.ts). */
export const bridgeRunning = () => [...bridges.values()].some((b) => b.running && alive(b));
/**
 * Also one whose mod has gone quiet (a short gap, an older mod in a hidden session) while its process still runs:
 * prompts wait for it rather than start a second copy of the conversation here.
 */
const holder = (sdkId: string | null | undefined) => {
  const b = sdkId ? bridges.get(sdkId) : undefined;
  return alive(b) ?? (b && heldOnComputer(b.sdkId) ? b : null);
};
/** For the app: where the session is open and what it's doing; offline = its mod isn't answering right now. */
export const bridgeInfo = (sdkId: string | null | undefined) => {
  const b = holder(sdkId);
  return b && { surface: b.surface, running: b.running, away: b.away, ...(!alive(b) && { offline: true }) };
};

/**
 * The Relay session for a Claude session: brought in from its transcript the first time (it needs one line at least).
 * The mod's poll, turn and ask calls (and the app's Resume) often name a new session at the same moment; they share
 * one import, else each would make its own copy.
 */
const importing = new Map<string, Promise<Session | null>>();
function relaySession(sdkId: string, mode = 'default'): Promise<Session | null> {
  const have = sessions.bySdk(sdkId);
  if (have) return Promise.resolve(have);
  let p = importing.get(sdkId);
  if (!p) importing.set(sdkId, (p = load(sdkId, mode).finally(() => importing.delete(sdkId))));
  return p;
}
async function load(sdkId: string, mode: string) {
  const o = await outsideSession(sdkId);
  if (!o || !insideRoot(o.cwd)) return null;
  const rid = randomUUID();
  sessions.create({ id: rid, cwd: o.cwd, agent: 'claude', model: modelAlias(o.model), permission_mode: mode, effort: null, compact_window: null, title: o.title });
  sessions.update(rid, { sdk_session_id: o.id });
  for (const e of await outsideEvents(o)) if (e.type !== 'relay_title') events.append(rid, e.type, withImages(e)); // the title is o's
  sessions.setSynced(rid, (await stat(o.file)).size); // later additions are picked up from here
  return sessions.get(rid)!;
}
export { relaySession as bringIn };

export type PollIn = { session: string; cwd?: string; surface?: string; running?: boolean; away?: boolean; v?: number };

/** Heartbeat + long poll: answers queued commands at once, else waits up to HOLD_MS for one. */
export async function poll(p: PollIn, gone: AbortSignal): Promise<{ cmds: Cmd[]; relay: string | null }> {
  let b = bridges.get(p.session);
  // Answered at once when new (so the computer knows it's connected) or when "away" changed (the mod reports that itself).
  const now = !b || !alive(b) || b.away !== !!p.away;
  if (!b) bridges.set(p.session, (b = { sdkId: p.session, surface: 'terminal', cwd: '', seen: 0, running: false, away: false, fromPhone: false, queue: [], v: 1 }));
  Object.assign(b, { seen: Date.now(), surface: p.surface ?? b.surface, cwd: p.cwd ?? b.cwd, away: !!p.away, v: p.v ?? 1 });
  if (p.running !== undefined && p.running !== b.running) await turn({ session: p.session, phase: p.running ? 'start' : 'end' });
  const s = await relaySession(p.session).catch(() => null);
  if (s && isLive(s.id)) release(s.id, b.running); // Relay's own copy of the session steps aside while idle
  if (!b.queue.length && !now) {
    await new Promise<void>((done) => {
      const t = setTimeout(done, HOLD_MS);
      const end = () => { clearTimeout(t); done(); };
      b!.wake = end;
      gone.addEventListener('abort', end, { once: true });
    });
    b.wake = undefined;
  }
  b.seen = Date.now();
  return { cmds: b.queue.splice(0), relay: s?.id ?? null };
}

/** The phone's prompt, for a session a computer holds: queued for its mod. False = no bridge (Relay runs it). */
export function sendToBridge(sessionId: string, text: string, images: Image[] = [], from: 'user' | 'child' = 'user'): boolean {
  const s = sessions.get(sessionId);
  const b = holder(s?.sdk_session_id);
  // One conversation, one writer: Relay's own idle copy steps aside; only one mid-turn keeps the prompt here.
  if (!s || !b || (isLive(sessionId) && !release(sessionId, b.running))) return false;
  // Claude Code takes no images in a mod's prompt: name the files instead, Claude reads them.
  const full = [text, ...images.map((i) => `[Image from my phone: ${uploadPath(i)}]`)].filter(Boolean).join('\n\n');
  expectEcho(sessionId, full.trim());
  emit(sessionId, 'relay_prompt', { text, from, ...(images.length ? { images } : {}), bridged: b.surface });
  b.queue.push({ id: randomUUID(), kind: 'prompt', text: full });
  b.fromPhone = true; // the turn it starts; the mod confirms with turn start
  b.wake?.();
  return true;
}

// Prompts waiting for a computer whose Claude Code has since quit (app closed, crashed) run here instead: Relay then
// holds the only copy, so nothing forks, and nothing sent from the phone is lost.
export function runOrphaned() {
  for (const b of bridges.values()) {
    if (alive(b) || !b.queue.some((c) => c.kind === 'prompt') || heldOnComputer(b.sdkId)) continue;
    const s = sessions.bySdk(b.sdkId);
    const prompts = b.queue.filter((c) => c.kind === 'prompt');
    b.queue = [];
    if (s) for (const c of prompts) sendPrompt(s.id, c.text, 'user', [], true);
  }
}
setInterval(runOrphaned, 10_000).unref();

/** Renamed on the phone: the computer's session runs /rename, so its own title (and the resume lists) match.
 *  False = no mod that can (Relay writes the title into the transcript instead). */
export function renameOnComputer(sessionId: string, title: string): boolean {
  const b = bridgeOf(sessions.get(sessionId)?.sdk_session_id);
  if (!b || b.v < 2) return false;
  b.queue.push({ id: randomUUID(), kind: 'rename', title });
  b.wake?.();
  return true;
}

export function interruptBridge(sessionId: string): boolean {
  const b = bridgeOf(sessions.get(sessionId)?.sdk_session_id);
  if (!b) return false;
  b.queue = b.queue.filter((c) => c.kind !== 'prompt'); // and anything still waiting
  b.queue.push({ id: randomUUID(), kind: 'interrupt' });
  b.wake?.();
  return true;
}

/** A turn started or ended in the computer's session. */
export async function turn(p: { session: string; phase: 'start' | 'end'; fromPhone?: boolean; text?: string; failed?: boolean }) {
  const b = bridges.get(p.session);
  if (b) { b.running = p.phase === 'start'; b.seen = Date.now(); }
  const s = await relaySession(p.session).catch(() => null);
  if (!s) return;
  if (p.phase === 'start') {
    if (b && p.fromPhone !== undefined) b.fromPhone = p.fromPhone;
    turnStarting(s.id); // the repo as the turn found it, for the files-changed card at its end
    if (s.status !== 'running') setStatus(s.id, 'running');
    follow(s.id);
    return;
  }
  // Claude Code writes the turn's last lines just after it reports the end: give them a moment, then look again later.
  await new Promise((r) => setTimeout(r, 700));
  await syncOutside(s.id);
  for (const ms of [2000, 5000]) setTimeout(() => void syncOutside(s.id), ms);
  if (b?.running) return; // the next turn (a queued prompt) already started
  if (s.status === 'running' || sessions.get(s.id)?.status === 'running') {
    // Notify the phone only when it's in the conversation: it sent the prompt, or the computer said "away".
    if (b?.fromPhone || b?.away) turnEnded(s.id, p.text, !!p.failed);
    else { turnChanges(s.id); setStatus(s.id, 'idle'); }
  }
  if (b) b.fromPhone = false;
}

/** The computer's Claude Code wouldn't take a phone prompt (it refuses a mod's input for a while after a Stop there). */
export function dropped(sdkId: string, text: string, why: string) {
  const s = sessions.bySdk(sdkId);
  if (!s) return;
  forgetEcho(s.id, text.trim());
  emit(s.id, 'relay_error', { message: `Your computer didn't take "${text.length > 60 ? `${text.slice(0, 60)}…` : text}"${why ? ` (${why})` : ''}. Claude there was just stopped; send it again, or type anything there first.` });
}

/** The reply as the model writes it (the transcript only has it once a block is done): live-only, like Relay's own. */
export function stream(sdkId: string, text: string[], fresh: boolean) {
  const s = sessions.bySdk(sdkId);
  if (!s) return;
  if (fresh) partial(s.id, { type: 'message_start' });
  for (const t of text) partial(s.id, { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: t } });
}

// While a computer turn runs, its transcript is read every second so the phone sees it as it happens.
const following = new Set<string>();
function follow(relayId: string) {
  if (following.has(relayId)) return;
  following.add(relayId);
  const tick = async () => {
    const s = sessions.get(relayId);
    const b = bridgeOf(s?.sdk_session_id);
    await syncOutside(relayId);
    if (s && b?.running) setTimeout(tick, 1000);
    else {
      following.delete(relayId);
      if (s?.status === 'running' && !b) setStatus(relayId, 'idle'); // the computer went away mid-turn
    }
  };
  setTimeout(tick, 1000);
}

// ---------------------------------------------------------------- approvals
// The mod asks, then waits in HOLD_MS slices (no request stays open past a proxy's patience); cancel = answered on the computer.
type Asked = { answer?: Answer; done?: boolean; wake?: () => void; waited: number };
const asked = new Map<string, Asked>();
// A computer that stopped waiting (closed, crashed) leaves no card behind on the phone.
setInterval(() => { for (const [id, a] of asked) if (!a.done && !a.wake && Date.now() - a.waited > 60_000) cancelPhone(id); }, 30_000).unref();

export async function askPhone(p: { session: string; tool: string; input: Record<string, unknown>; canAlways?: boolean }): Promise<{ id: string } | null> {
  const s = await relaySession(p.session).catch(() => null);
  if (!s) return null;
  const a: Asked = { waited: Date.now() };
  const id = ask(s.id, p.tool, p.input ?? {}, !!p.canAlways, (answer) => { a.answer = answer; a.done = true; a.wake?.(); });
  asked.set(id, a);
  return { id };
}

export async function waitAnswer(id: string, gone: AbortSignal): Promise<{ answer?: Answer; done: boolean }> {
  const a = asked.get(id);
  if (!a) return { done: true }; // cancelled or unknown: the computer decides
  if (!a.done) await new Promise<void>((done) => {
    const t = setTimeout(done, HOLD_MS);
    a.wake = () => { clearTimeout(t); done(); };
    gone.addEventListener('abort', a.wake, { once: true });
  });
  a.wake = undefined;
  a.waited = Date.now();
  if (a.done) asked.delete(id);
  return { answer: a.answer, done: !!a.done };
}

export function cancelPhone(id: string) {
  const a = asked.get(id);
  asked.delete(id);
  cancelAsk(id, 'elsewhere');
  if (a) { a.done = true; a.wake?.(); }
}
