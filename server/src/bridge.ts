import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dir, events, sessions, type Session } from './db.js';
import { insideRoot } from './fsguard.js';
import { outsideSession, outsideRead, modelAlias, heldOnComputer, heldWhere, holderEntry, joinsMidTurn, desktopDetached, atLeast, modInstalled, installedModBuild, desktopFamily } from './terminal.js';
import * as loops from './loops.js';
import { followFork, leftFor, startOver, wasLeft } from './rewind.js';
import * as codex from './codex.js';
import { withFiles, type Upload } from './attach.js';
import { turnStarting, turnChanges, handOver, ask, cancelAsk, emit, expectEcho, forgetEcho, holdEcho, settleEcho, isLive, partial, release, sendPrompt, setStatus, syncOutside, withImages, turnEnded, uploadPath, type Answer, type Image } from './runner.js';

// The bridge: Relay's mod (mod/relay-bridge) runs inside Claude Code in a terminal or the desktop app and connects here.
// A prompt sent from the phone for a session open on the computer then runs in that session itself: one process, one
// conversation, shown live on both. The mod long-polls for commands, reports when turns start and end, and puts
// permission prompts to the phone when asked to (see the mod for when). Relay follows the transcript file for the rest.

// to: the one process (its mod's inst) the command is for; otherwise it goes to target(), whichever that is when it polls.
type Cmd = ({ id: string; kind: 'prompt'; text: string; seq?: number; queued?: boolean } | { id: string; kind: 'interrupt' } | { id: string; kind: 'rename'; title: string }
  | { id: string; kind: 'rewind'; uuid: string; raw: string; dup: number } | { id: string; kind: 'mode'; mode: string } | { id: string; kind: 'reload' } | { id: string; kind: 'endloop'; loop: string }) & { to?: string };
type Bridge = {
  sdkId: string; surface: string; cwd: string; seen: number;
  running: boolean; away: boolean; fromPhone: boolean; // fromPhone: the running turn was started from the phone
  queue: Cmd[]; wake?: () => void; family?: boolean;
  // Every poll held now: an older mod's side report (away, a mode change) or an old copy of the mod after a reload can
  // hold one beside the loop's. wake ends them all, so none is left holding a command until it times out.
  waiting?: Set<() => void>;
  // A Stop on the computer: its Claude Code takes no prompt from the mod until someone types there. The phone's prompts
  // wait here (queued in the apps) until then, or until the phone takes the session over.
  // Also the desktop app not connected (detached: see desktopDetached): its prompts wait here until the app is back.
  held?: { since: number; prompts: { text: string; seq?: number }[]; detached?: true };
  // Sent mid-turn to a Claude Code that would only queue it out of sight until the turn ends: kept here instead (the
  // phone can still take it back), one handed over at each turn's end.
  later: { text: string; seq?: number }[];
  // Prompts the mod took and hasn't put in yet: mid-turn already, for the phone's next. Ended by the mod's word: (v7) it
  // went in (taken) or was turned down (dropped), or a poll no longer lists it; older mods: the next turn start or end.
  handed?: { at: number; to: string; cmds: { id: string; text: string; seq?: number }[] };
  v: number; // the mod's protocol: 2 = runs "rename", 3 = "rewind", 4 = "mode", 5 = "reload" and slash commands, 7 = says which prompts it's still putting in, 8 = "endloop"
  build?: number; reloadAsked?: number; // the mod's BUILD, and the installed BUILD it was last told to reload for
  // Each Claude Code process on this session (the desktop app and a terminal's `claude --resume` can both hold it), by
  // the id its mod picked: running = any of them mid-turn. turns: its count of turn events, last heard. at: when it was
  // first heard or last had a turn event. surface: where it draws.
  procs?: Record<string, { turns: number; running: boolean; seen: number; at: number; surface?: string }>;
  relay?: string; // the Relay session the phone's prompts here came from: still known once it follows a fork off sdkId
  cleared?: { inst: string; pid?: number; at: number }; // the process that took the phone's /clear: its next session is this one, started over
  inRegistry?: boolean; // its Claude Code was seen in the registry (one that never writes there isn't judged by it)
};
const bridges = new Map<string, Bridge>();
const ALIVE_MS = 45_000; // polls come every <= 25 s

/** What one process says it's doing. False = out of date: a poll built before the turn event it crossed on the way.
 *  Older mods send no id or count: the last word wins. */
function heard(b: Bridge, inst = '', turns: number | undefined, running: boolean | undefined) {
  const me = ((b.procs ??= {})[inst] ??= { turns: -1, running: false, seen: 0, at: Date.now() });
  me.seen = Date.now();
  if (turns !== undefined && turns < me.turns) return false;
  if (turns !== undefined && turns !== me.turns) me.at = Date.now();
  me.turns = turns ?? me.turns;
  me.running = running ?? me.running;
  return true;
}
/** The process the phone's commands go to, and whose surface the phone shows: the one mid-turn, else the one started or
 *  used most recently. Not whichever polls first, so two processes on one session (the desktop app, and `claude
 *  --resume` in a terminal) don't take turns at it. */
function target(b: Bridge): string | undefined {
  const live = Object.entries(b.procs ?? {}).filter(([, x]) => Date.now() - x.seen < ALIVE_MS);
  return live.sort(([, x], [, y]) => Number(y.running) - Number(x.running) || y.at - x.at)[0]?.[0];
}
const pin = (b: Bridge) => { const s = b.procs?.[target(b) ?? '']?.surface; if (s) b.surface = s; };
// ponytail: a process gone without a turn end stops counting after ALIVE_MS, noticed at the next poll or turn event.
const procsRunning = (b: Bridge) => Object.values(b.procs ?? {}).some((x) => x.running && Date.now() - x.seen < ALIVE_MS);
const HOLD_MS = Number(process.env.RELAY_HOLD_MS) || 25_000; // tests: short, else every held poll costs them 25 s
// How often a desktop session's mod is asked for the desktop app's archive list (one session per ask).
const ARCHIVES_MS = 60_000;
let archivesAsked = 0;
// A hand-over lasts until the mod says how it went; one gone quiet (crashed, closed) has nothing in hand.
// ponytail: mods before v7 never say they're done putting one in: theirs stops counting after 30 s.
const busy = (b: Bridge) => b.running || (!!b.handed && (b.v >= 7 ? !!alive(b) : Date.now() - b.handed.at < 30_000));
const SLASH = /^\/[\w:-]+(\s|$)/; // a slash command, run as such (no turn of its own to wait for)
/** Keeps the hand-over's prompts that pass; none left, and no turn running: the phone's next waiting one goes in. */
function settle(b: Bridge, keep: (c: { id: string }) => boolean) {
  if (!b.handed) return;
  b.handed.cmds = b.handed.cmds.filter(keep);
  if (b.handed.cmds.length) return;
  b.handed = undefined;
  if (!b.running) next(b);
}
/** The turn is over: the next prompt the phone sent during it goes in now; the rest stay cancellable until theirs. */
function next(b: Bridge) {
  const n = b.later.shift();
  if (n) { b.queue.push({ id: randomUUID(), kind: 'prompt', text: n.text, seq: n.seq, queued: true }); b.wake?.(); }
}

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
const oldModOf = (b: Bridge) => (b.build ?? 0) < installedModBuild();
/** What its Claude Code can't take from the phone: the apps grey it out and offer Take over (Relay's own has it all).
 *  plan: the desktop app's engine has no /plan (terminal-only, still so in 2.1.335). rewind: no $.session.load before
 *  2.1.333. midturn: a prompt sent mid-turn waits here for the turn's end (sendToBridge). */
const lacksOf = (b: Bridge, version = holderEntry(b.sdkId)?.version) =>
  [b.surface === 'desktop' && 'plan', atLeast(version, 333) === false && 'rewind', !atLeast(version, 335) && 'midturn'].filter((x): x is string => !!x);
/** For the app: where the session is open and what it's doing; offline = its mod isn't answering right now.
 *  The registry too: a mod quiet through a long engine call is still Live while its Claude Code says busy or waiting;
 *  one whose Claude Code quit (no goodbye from the mod) isn't, though it polled a moment ago. */
export const bridgeInfo = (sdkId: string | null | undefined) => {
  const b = holder(sdkId);
  if (!b) return null;
  const h = holderEntry(b.sdkId), st = h?.status;
  if (st) b.inRegistry = true;
  const detached = desktopDetached(b.sdkId);
  const offline = detached || (alive(b) ? !st && b.inRegistry : !st || st === 'idle' || st === 'shell');
  // oldMod: running an older copy of the mod than the installed one (a local release); a mod from before BUILD counts as 0.
  const oldMod = oldModOf(b);
  // by: whose prompt the running turn is (the mod says: typed there, or sent from the phone).
  const lacks = lacksOf(b, h?.version);
  return { surface: b.surface, running: b.running, ...(b.running && { by: b.fromPhone ? 'phone' as const : 'computer' as const }), away: b.away, ...(offline && { offline: true }), ...(detached && { detached: true }), ...(b.held && { held: b.held.since }), ...(oldMod && { oldMod: true }), ...(lacks.length && { lacks }) };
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
  if (wasLeft(sdkId)) return null; // its Relay session followed a fork off it (a window still open on it polls on)
  const o = await outsideSession(sdkId);
  if (!o || !insideRoot(o.cwd)) return null;
  // A rewind in the desktop app forks the session: the Relay session it came from follows it.
  const was = await followFork(sdkId, o.cwd, emit).catch((e) => { console.error('followFork', e); return null; });
  if (was) {
    console.log(JSON.stringify({ msg: 'followed a fork', relay: was, sdk: sdkId }));
    // Another process holds the fork (continued in a background session, issue 58) while Relay's own Claude still runs
    // the old id: that copy stops, so one conversation has one writer. The phone's prompts go to the new holder now.
    if ((holder(sdkId) || heldOnComputer(sdkId)) && handOver(was))
      emit(was, 'relay_error', { message: 'Continued in another Claude Code session on your computer: Relay stopped its own copy, and what you send goes there now.' });
    // What the phone sent that was still waiting under the old id goes to the fork now, not at the next orphan check.
    for (const ob of [...bridges.values()]) if (ob.sdkId !== sdkId && (ob.relay === was || leftFor(ob.sdkId) === was)) toFork(ob, sessions.get(was)!);
    void syncOutside(was);
    return sessions.get(was)!;
  }
  const rid = randomUUID();
  sessions.create({ id: rid, cwd: o.cwd, agent: 'claude', model: modelAlias(o.model), permission_mode: mode, effort: null, compact_window: null, title: o.title });
  sessions.update(rid, { sdk_session_id: o.id });
  const read = await outsideRead(o);
  for (const e of read.events) if (e.type !== 'relay_title' && e.type !== 'relay_wake') events.append(rid, e.type, withImages(e)); // the title is o's
  sessions.setSynced(rid, read.size); // what was read: later additions (and a line half-written now) are picked up from here
  return sessions.get(rid)!;
}
export { relaySession as bringIn };

// mode: the computer's permission mode, sent when it changed there (and on the mod's first poll). inst, turns: see heard.
// delivering (v7, the loop's polls only): the ids of the prompts that mod is still putting in.
export type PollIn = { session: string; cwd?: string; surface?: string; running?: boolean; away?: boolean; v?: number; build?: number; mode?: string; inst?: string; turns?: number; fromPhone?: boolean; now?: boolean; delivering?: string[] };

export const isClear = (text: string) => /^\/clear(\s|$)/.test(text.trim());
export const CLEARED = 'Context cleared. The messages above stay here, but are no longer part of the conversation';
const clearing = (b: Bridge) => !!b.cleared && Date.now() - b.cleared.at < 60_000;
/** The phone's /clear ran there: that process is in a new session now, and the chat goes on in it. (/clear typed there
 *  starts a chat of its own.) */
async function followClear(b: Bridge, inst: string) {
  const ran = [...bridges.values()].filter((x) => x !== b && clearing(x));
  if (!ran.length || sessions.bySdk(b.sdkId)) return;
  // By its pid: the mod's own id changes with a /clear once it was reloaded. The registry may name the new session a moment later.
  let pid = holderEntry(b.sdkId)?.pid;
  for (let i = 0; !pid && i < 20; i++) { await new Promise((r) => setTimeout(r, 100)); pid = holderEntry(b.sdkId)?.pid; }
  const from = ran.find((x) => x.cleared && (pid && x.cleared.pid ? x.cleared.pid === pid : !!inst && x.cleared.inst === inst)), s = from && sessions.bySdk(from.sdkId);
  if (!s || sessions.bySdk(b.sdkId)) return;
  from.cleared = undefined;
  startOver(s.id, b.sdkId, emit);
  codex.note(s.id, CLEARED);
  Object.assign(b, { surface: from.surface, v: from.v });
  toFork(from, sessions.get(s.id)!); // what the phone sent meanwhile
}

/** Heartbeat + long poll: answers queued commands at once, else waits up to HOLD_MS for one. */
export async function poll(p: PollIn, gone: AbortSignal): Promise<{ cmds: Cmd[]; relay: string | null; archives?: true }> {
  let b = bridges.get(p.session);
  const was = alive(b);
  if (!b) bridges.set(p.session, (b = { sdkId: p.session, surface: 'terminal', cwd: '', seen: 0, running: false, away: false, fromPhone: false, queue: [], later: [], v: 1 }));
  const me = p.inst ?? '';
  await followClear(b, me);
  const fresh = heard(b, me, p.turns, p.running);
  // The desktop app is back: what waited for it goes in, in order, one per turn as any waiting prompt.
  if (b.held?.detached && !desktopDetached(b.sdkId)) { b.later.unshift(...b.held.prompts); b.held = undefined; if (!busy(b)) next(b); }
  b.procs![me]!.surface = p.surface ?? b.procs![me]!.surface;
  const mine = target(b) === me;
  // Answered at once when new (so the computer knows it's connected) or when "away" or the mode changed (the mod reports
  // those itself).
  const now = !was || (mine && b.away !== !!p.away);
  b.seen = Date.now();
  // Another process on this session: it counts for running (above), the rest is the target's.
  pin(b);
  if (mine) Object.assign(b, { cwd: p.cwd ?? b.cwd, away: !!p.away, v: p.v ?? 1, build: p.build });
  // The loop's polls go one at a time, each after the last one's commands were taken in hand: a prompt it no longer
  // lists went in (its turn tells the rest) or was turned down (dropped said so), or that copy of the mod is gone.
  if (b.handed?.to === me && p.delivering && !p.now) settle(b, (c) => p.delivering!.includes(c.id));
  // A newer copy of the mod is installed (a local release): an idle session loads it, once per installed build.
  // ponytail: asked once per bridge, so a second process on it with the old build waits for the next build.
  // Not in the desktop app: it runs Claude Code as a non-interactive session, where /reload-plugins runs only when
  // typed there by the person (a mod's command is refused, and the refusal lands in their chat). Those load the new
  // copy when the app restarts their process.
  const inst = (p.v ?? 1) >= 5 && p.surface !== 'desktop' ? installedModBuild() : 0;
  if (inst > (p.build ?? 0) && b.reloadAsked !== inst && !p.running) { b.reloadAsked = inst; b.queue.push({ id: randomUUID(), kind: 'reload', to: me }); }
  if (p.running !== undefined && fresh && procsRunning(b) !== b.running)
    await turn({ session: p.session, phase: p.running ? 'start' : 'end', inst: p.inst, turns: p.turns, fromPhone: p.fromPhone });
  const s = await relaySession(p.session, p.mode).catch(() => null);
  // Added on the computer while idle (a rename, a prompt typed there): the phone sees it within a poll, not only on open.
  if (s && !following.has(s.id)) void syncOutside(s.id);
  // Running there but not here: marked idle while its mod was quiet (a long engine call), now it's back.
  if (s && p.running && b.running && sessions.get(s.id)?.status !== 'running') { setStatus(s.id, 'running'); follow(s.id); }
  // Permissions changed on the computer: the phone shows them (the last change wins, wherever it was made).
  if (s && p.mode && p.mode !== s.permission_mode) {
    sessions.update(s.id, { permission_mode: p.mode });
    emit(s.id, 'relay_settings', { permission_mode: p.mode });
  }
  // Which desktop session started this one, for the list (retried on later polls until the app's registry has it).
  if (s && !b.family && b.surface === 'desktop') void desktopFamily(p.session).then((f) => { if (f?.host) { b!.family = true; sessions.setFamily(s.id, f.host, f.parentHost); } }).catch(() => {});
  if (s && isLive(s.id)) release(s.id, b.running); // Relay's own copy of the session steps aside while idle
  // A mode told (it changed there, or Relay hadn't taken it): answered at once once the session is here, so the poll it
  // rode on isn't held beside the next one. Not before: the mod tells it with every poll until then.
  const forMe = (c: Cmd) => (c.to ?? target(b!) ?? me) === me;
  if (!b.queue.some(forMe) && !now && !p.now && !(p.mode !== undefined && s)) {
    const all = (b.waiting ??= new Set());
    b.wake = () => all.forEach((f) => f());
    let end = () => {};
    await new Promise<void>((done) => {
      const t = setTimeout(done, clearing(b!) ? Math.min(1000, HOLD_MS) : HOLD_MS); // it may still name the old session: soon again
      end = () => { clearTimeout(t); done(); };
      all.add(end);
      gone.addEventListener('abort', end, { once: true });
    });
    all.delete(end);
  }
  b.seen = Date.now();
  // A side report (p.now): its commands are left for the mod's poll loop, woken for them.
  const cmds = p.now ? [] : b.queue.filter(forMe);
  b.queue = b.queue.filter((c) => !cmds.includes(c));
  // Queued prompts the computer now has: out of the phone's reach (it can't take them back from there).
  if (s) for (const c of cmds) if (c.kind === 'prompt' && c.queued && c.seq) emit(s.id, 'relay_delivered', { seq: c.seq });
  if (cmds.some((c) => c.kind === 'prompt' && isClear(c.text))) b.cleared = { inst: me, pid: holderEntry(b.sdkId)?.pid, at: Date.now() };
  // A prompt the computer is about to run: the phone's next waits as if mid-turn (the desktop app's engine would merge them).
  const took = cmds.flatMap((c) => (c.kind === 'prompt' && !SLASH.test(c.text.trim()) ? [{ id: c.id, text: c.text, seq: c.seq }] : []));
  if (took.length) b.handed = { at: Date.now(), to: me, cmds: [...(b.handed?.to === me ? b.handed.cmds : []), ...took] };
  // The desktop app's archive list lives on the computer the app's window runs on, which Relay can't read: a desktop
  // session's mod (v6) fetches it for Relay through the app's own session tool, see mirrorArchives.
  const archives = p.surface === 'desktop' && (p.v ?? 1) >= 6 && Date.now() - archivesAsked > ARCHIVES_MS;
  if (archives) archivesAsked = Date.now();
  return { cmds, relay: s?.id ?? null, ...(archives && { archives: true as const }) };
}

/** Sessions archived in the desktop app leave Relay's list too, and come back when unarchived there. One Relay is
 *  running itself stays (the phone is using it). */
export function mirrorArchives(archived: string[], open: string[]) {
  return sessions.mirrorArchived(archived, open, isLive);
}
/** Tests: the next desktop poll is asked again. */
export const askArchivesNow = () => { archivesAsked = 0; };

/** The phone's prompt, for a session a computer holds: queued for its mod. False = no bridge (Relay runs it). */
export function sendToBridge(sessionId: string, text: string, images: Image[] = [], from: 'user' | 'child' = 'user', files: Upload[] = []): boolean {
  const s = sessions.get(sessionId);
  const b = holder(s?.sdk_session_id) ?? awaitMod(s?.sdk_session_id);
  // One conversation, one writer: Relay's own idle copy steps aside; only one mid-turn keeps the prompt here.
  if (!s || !b || (isLive(sessionId) && !release(sessionId, b.running))) return false;
  b.relay = sessionId;
  // Claude Code takes no images in a mod's prompt: name the files instead, Claude reads them (attached files too).
  const full = withFiles([text, ...images.map((i) => `[Image from my phone: ${uploadPath(i)}]`)].filter(Boolean).join('\n\n'), files);
  // Older mods hand "/compact" to the engine as a prompt, which it refuses: say why now rather than after its retries.
  if (b.v < 5 && SLASH.test(text.trim())) {
    emit(sessionId, 'relay_error', { message: `The Relay mod on your computer is too old to run ${text.trim().split(/\s/)[0]} from the phone. Type /reload-plugins in that session on your computer once to update it.` });
    return true;
  }
  // The desktop app isn't connected (laptop offline): its Claude Code would run this unseen, its desktop tools timing out.
  // It waits here instead, and the phone is told why and offered Take over. Not mid-turn: that one waits for its end.
  const detach = !b.held && !busy(b) && desktopDetached(b.sdkId);
  if (detach) b.held = { since: Date.now(), prompts: [], detached: true };
  // Mid-turn: it waits for that turn to end (the desktop app's engine), or joins it (newer Claude Code) — the apps say
  // "Queued" until its copy shows up in the transcript.
  const queued = busy(b) || !!b.held || undefined;
  const e = emit(sessionId, 'relay_prompt', { text, from, ...(images.length ? { images } : {}), ...(files.length ? { files } : {}), bridged: b.surface, ...(queued && { queued }) });
  expectEcho(sessionId, full.trim(), e?.seq, queued);
  // Held by a Stop there: the mod would only be turned down. It waits here for the computer, or a Take over.
  if (b.held) { b.held.prompts.push({ text: full, seq: e?.seq }); if (detach) emit(sessionId, 'relay_held', { surface: b.surface, detached: true }); return true; }
  // Mid-turn, and that Claude Code would hide it in its own queue: it waits here until the turn ends.
  if (busy(b) && !joinsMidTurn(b.sdkId)) { b.later.push({ text: full, seq: e?.seq }); return true; }
  b.queue.push({ id: randomUUID(), kind: 'prompt', text: full, seq: e?.seq, queued });
  b.fromPhone = true; // the turn it starts; the mod confirms with turn start
  b.wake?.();
  return true;
}

/**
 * No poll from this session's mod since Relay started (a restart, or a mod that stalled) while the computer still holds
 * the session: its prompt waits for the mod, as for one gone quiet, rather than start a second copy here (two writers on
 * one transcript). runOrphaned runs it here if that Claude Code quits first.
 */
function awaitMod(sdkId: string | null | undefined): Bridge | null {
  const where = sdkId && modInstalled() ? heldWhere(sdkId) : null;
  if (!sdkId || !where) return null;
  const b: Bridge = { sdkId, surface: where, cwd: '', seen: 0, running: false, away: false, fromPhone: false, queue: [], later: [], v: 1 };
  bridges.set(sdkId, b);
  return b;
}

// Prompts waiting for a computer whose Claude Code has since quit (app closed, crashed) run here instead: Relay then
// holds the only copy, so nothing forks, and nothing sent from the phone is lost.
// One look at the registry can miss a Claude Code that's there (its record caught mid-write): a session is given up on
// only when a second look, 10 s or more after the first, still finds nobody.
const notHeld = new Map<string, number>();
export function runOrphaned(now = Date.now()) {
  for (const b of bridges.values()) {
    const waiting = [...b.queue.filter((c) => c.kind === 'prompt'), ...b.later, ...(b.held?.prompts ?? [])] as { text: string; seq?: number }[];
    if (alive(b) || !waiting.length || heldOnComputer(b.sdkId)) { notHeld.delete(b.sdkId); continue; }
    const since = notHeld.get(b.sdkId) ?? now;
    notHeld.set(b.sdkId, since);
    if (now - since < 10_000) continue;
    notHeld.delete(b.sdkId);
    const rid = b.relay ?? leftFor(b.sdkId); // after a restart b.relay is gone; the fork table isn't
    const s = sessions.bySdk(b.sdkId) ?? (rid ? sessions.get(rid) : undefined);
    if (!s) { b.queue = []; b.later = []; b.held = undefined; continue; }
    if (toFork(b, s)) continue;
    b.queue = []; b.later = []; b.held = undefined;
    for (const c of waiting) { settleEcho(s.id, c.text.trim(), 'ran', c.seq); sendPrompt(s.id, c.text, 'user', [], true); }
  }
}

/** The session followed a fork (a rewind in the desktop app) that a computer holds: what the phone sent that waited
 *  under the old id waits for that one's mod instead, in the order sent. False = no such computer. */
function toFork(b: Bridge, s: { id: string; sdk_session_id: string | null }): boolean {
  const nb = s.sdk_session_id && s.sdk_session_id !== b.sdkId ? holder(s.sdk_session_id) ?? bridges.get(s.sdk_session_id) ?? awaitMod(s.sdk_session_id) : null;
  if (!nb) return false;
  const waiting = [...b.queue.filter((c) => c.kind === 'prompt'), ...b.later, ...(b.held?.prompts ?? [])] as { text: string; seq?: number }[];
  b.queue = b.queue.filter((c) => c.kind !== 'prompt'); b.later = []; b.held = undefined;
  nb.relay = s.id;
  if (!waiting.length) return true;
  if (nb.held) nb.held.prompts.push(...waiting);
  else if (busy(nb) && !joinsMidTurn(nb.sdkId)) nb.later.push(...waiting);
  else { nb.queue.push(...waiting.map((c) => ({ id: randomUUID(), kind: 'prompt' as const, text: c.text, seq: c.seq, queued: true }))); nb.wake?.(); }
  return true;
}
setInterval(runOrphaned, 10_000).unref();

// ---------------------------------------------------------------- across a restart
// What the phone sent that no computer has taken yet lives in `bridges`: kept over a restart (index.ts writes it as
// Relay is stopped and reads it back as it starts), so it still reaches that computer, or runs here if it has quit.
type Kept = { text: string; seq?: number; queued?: boolean };
export type Waiting = { sdkId: string; surface: string; queue: Kept[]; later: Kept[]; held?: { since: number; prompts: Kept[] } };
export function waitingNow(): Waiting[] {
  return [...bridges.values()].flatMap((b) => {
    const queue = b.queue.flatMap((c) => (c.kind === 'prompt' ? [{ text: c.text, seq: c.seq, queued: c.queued }] : []));
    return queue.length || b.later.length || b.held?.prompts.length ? [{ sdkId: b.sdkId, surface: b.surface, queue, later: b.later, held: b.held }] : [];
  });
}
export function restoreWaiting(list: Waiting[]) {
  for (const w of list) {
    if (!w?.sdkId || bridges.has(w.sdkId)) continue;
    bridges.set(w.sdkId, { sdkId: w.sdkId, surface: w.surface ?? 'terminal', cwd: '', seen: 0, running: false, away: false, fromPhone: false, v: 1,
      queue: (w.queue ?? []).map((c) => ({ id: randomUUID(), kind: 'prompt' as const, ...c })), later: w.later ?? [], ...(w.held && { held: w.held }) });
  }
}

/** Renamed on the phone: the computer's session runs /rename, so its own title (and the resume lists) match.
 *  False = no mod that can (Relay writes the title into the transcript instead). */
export function renameOnComputer(sessionId: string, title: string): boolean {
  const b = holder(sessions.get(sessionId)?.sdk_session_id);
  if (!b || b.v < 2) return false;
  b.queue.push({ id: randomUUID(), kind: 'rename', title });
  b.wake?.();
  return true;
}

/**
 * Permissions changed on the phone: the computer's session takes them on (its mod says how), even one gone quiet for a
 * moment (it gets them at its next poll). 'none' = no computer holds it (Relay runs it); 'refused' = one does, but its
 * mod can't take them (too old, or not back since Relay restarted): the chat says so and the caller puts the mode back.
 */
export function modeOnComputer(sessionId: string, mode: string): 'sent' | 'refused' | 'none' {
  const b = holder(sessions.get(sessionId)?.sdk_session_id);
  if (!b) return 'none';
  if (b.v < 4) {
    emit(sessionId, 'relay_error', { message: b.seen
      ? 'Your computer keeps its own permissions until you update the Relay mod there (/plugin, relay-bridge, Update)'
      : "Your computer hasn't reconnected to Relay yet, so it keeps its own permissions: change them there, or try again in a moment" });
    return 'refused';
  }
  b.queue.push({ id: randomUUID(), kind: 'mode', mode });
  b.wake?.();
  return 'sent';
}

/** The computer's mod turned a mode from the phone down (why: its words); its own mode comes with its next poll. */
export function modeRefused(sdkId: string, mode: string, why: string) {
  const s = sessions.bySdk(sdkId);
  if (s) emit(s.id, 'relay_error', { message: `Your computer stays in its own permissions instead of ${mode}: ${why}.` });
}

/** Rewound on the phone: the computer's session rewinds itself (its mod, $.session.load) and says how it went.
 *  Null = no mod there (Relay's own CLI, or nobody, holds the session). */
const rewinds = new Map<string, (r: { ok: boolean; why?: string }) => void>();
export function rewindOnComputer(sdkId: string, at: { uuid: string; raw: string; dup: number }): Promise<{ ok: boolean; why?: string }> | null {
  const b = bridgeOf(sdkId);
  if (!b) return null;
  if (b.v < 3) return Promise.resolve({ ok: false, why: 'Update the Relay mod on your computer to rewind from the phone (/plugin, relay-bridge, Update)' });
  const id = randomUUID();
  b.queue.push({ id, kind: 'rewind', uuid: at.uuid, raw: at.raw.slice(0, 4000), dup: at.dup });
  b.wake?.();
  return new Promise((done) => {
    const t = setTimeout(() => { rewinds.delete(id); done({ ok: false, why: "Your computer didn't answer" }); }, 20_000);
    rewinds.set(id, (r) => { clearTimeout(t); rewinds.delete(id); done(r); });
  });
}
export const rewound = (id: string, r: { ok: boolean; why?: string }) => rewinds.get(id)?.(r);

/** Stop from the phone: reaches a computer gone quiet mid-turn too (at its next poll), its waiting prompts dropped now. */
export function interruptBridge(sessionId: string): boolean {
  const b = holder(sessions.get(sessionId)?.sdk_session_id);
  if (!b) return false;
  // and anything still waiting, here or held by a Stop there
  for (const c of b.queue) if (c.kind === 'prompt') settleEcho(sessionId, c.text.trim(), 'cancelled', c.seq);
  for (const c of [...(b.held?.prompts ?? []), ...b.later]) settleEcho(sessionId, c.text.trim(), 'cancelled', c.seq);
  b.queue = b.queue.filter((c) => c.kind !== 'prompt');
  b.later = [];
  if (b.held) b.held.prompts = [];
  b.handed = undefined; // one the mod took and hasn't put in yet is dropped there: the phone's next isn't mid-turn
  b.queue.push({ id: randomUUID(), kind: 'interrupt' });
  b.wake?.();
  return true;
}

/** Ends a loop or a scheduled job in the computer's session (its mod does, no turn needed, and says how it went:
 *  loops.endedThere). Returns why it can't, or null. */
export function endLoopThere(sessionId: string, loop: string): string | null {
  const b = holder(sessions.get(sessionId)?.sdk_session_id);
  if (!b) return 'It runs on your computer without the Relay mod: stop it there';
  if (b.v < 8) return b.seen ? 'The Relay mod on your computer is too old to stop it: type /reload-plugins in that session once, or stop it there' : "Your computer hasn't reconnected to Relay yet: try again in a moment";
  b.queue.push({ id: randomUUID(), kind: 'endloop', loop });
  b.wake?.();
  return null;
}

/** A turn started or ended in the computer's session. */
export async function turn(p: { session: string; phase: 'start' | 'end'; fromPhone?: boolean; text?: string; failed?: boolean; inst?: string; turns?: number }) {
  const b = bridges.get(p.session);
  const was = b?.running;
  if (b) {
    if (!heard(b, p.inst, p.turns, p.phase === 'start')) return; // its poll already told of a later one
    b.running = procsRunning(b); b.seen = Date.now();
    if (b.v < 7) b.handed = undefined; // newer mods say when each one went in
    pin(b);
  }
  // The turn is over (reported once: the mod's call and its poll may both say so). Not while the mod still puts one in:
  // the engine would get two at once.
  if (b && was && !b.running && !busy(b)) next(b);
  const s = await relaySession(p.session).catch(() => null);
  if (!s) return;
  if (p.phase === 'start') {
    if (b && p.fromPhone !== undefined) b.fromPhone = p.fromPhone;
    // A turn started there: whoever typed lifted the Stop's hold. What the phone sent meanwhile joins this turn (newer
    // Claude Code), or waits here like any mid-turn prompt, first in line (the desktop app's engine would merge them).
    if (b?.held) {
      if (joinsMidTurn(b.sdkId)) { b.queue.push(...b.held.prompts.map((h) => ({ id: randomUUID(), kind: 'prompt' as const, ...h, queued: true }))); b.wake?.(); }
      else b.later.unshift(...b.held.prompts);
      b.held = undefined;
    }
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
  // Its turn was running here (`was`), even if a quiet spell marked the session idle meanwhile.
  if (was || s.status === 'running' || sessions.get(s.id)?.status === 'running') {
    // Notify the phone only when it's in the conversation: it sent the prompt, or the computer said "away".
    if (b?.fromPhone || b?.away) turnEnded(s.id, p.text, !!p.failed);
    else { turnChanges(s.id); setStatus(s.id, 'idle'); }
  }
  if (b) b.fromPhone = false;
}

/** A turn still running there: the mod beats every 10 s while one runs, beside its long poll (which a long tool call can
 *  hold up). Its process stays alive and running, as a poll saying so would keep it. */
export async function beat(p: { session: string; inst?: string; turns?: number }) {
  const b = bridges.get(p.session);
  if (!b || !heard(b, p.inst, p.turns, true)) return; // its turn already ended (the beat crossed the turn end)
  b.seen = Date.now();
  if (!b.running) return turn({ session: p.session, phase: 'start', inst: p.inst, turns: p.turns });
  const s = sessions.bySdk(p.session);
  if (s && s.status !== 'running') { setStatus(s.id, 'running'); follow(s.id); }
}

/** The computer's Claude Code wouldn't take a phone prompt. */
export const STOP_HOLD = /stopped and nobody has sent input/;
export function dropped(sdkId: string, text: string, why: string, id?: string) {
  const s = sessions.bySdk(sdkId);
  if (!s) return;
  const b = bridges.get(sdkId);
  // Which prompt (v7 names it): matched by its seq, not its words ("yes" sent twice is two prompts).
  const seq = id ? b?.handed?.cmds.find((c) => c.id === id)?.seq : undefined;
  if (b?.handed && id) b.handed.cmds = b.handed.cmds.filter((c) => c.id !== id);
  if (b && (!id || !b.handed?.cmds.length)) b.handed = undefined;
  // A Stop there holds every mod's prompt until someone types in that session (Claude Code's own rule, no time limit):
  // keep it, and say so, rather than lose it.
  if (b && STOP_HOLD.test(why)) {
    const fresh = !b.held;
    b.held ??= { since: Date.now(), prompts: [] };
    if (!b.held.prompts.some((h) => (seq ? h.seq === seq : h.text === text))) b.held.prompts.push({ text, seq: holdEcho(s.id, text.trim(), seq) ?? seq });
    // Those still waiting for a turn's end wait behind it (no turn end is coming), before anything sent from now on.
    for (const l of b.later.splice(0)) { holdEcho(s.id, l.text.trim(), l.seq); b.held.prompts.push(l); }
    if (fresh) emit(s.id, 'relay_held', { surface: b.surface });
    return;
  }
  forgetEcho(s.id, text.trim(), seq);
  if (b && !busy(b)) next(b); // no turn coming for it: the phone's next goes in instead
  emit(s.id, 'relay_error', { message: `Your computer didn't take "${text.length > 60 ? `${text.slice(0, 60)}…` : text}"${why ? ` (${why})` : ''}.${/no command named|takes \{|cannot be submitted/.test(why) ? '' : ' Send it again, or type anything there first.'}` });
}

/** The mod put the phone's prompt in (v7): its turn started, or it joined the running one. */
export function taken(sdkId: string, id: string) {
  const b = bridges.get(sdkId);
  if (b) settle(b, (c) => c.id !== id);
}

/** A prompt still waiting for the computer (held, or not picked up yet): taken back. False = it's already there. */
export function cancelQueued(sessionId: string, seq: number): boolean {
  const b = bridges.get(sessions.get(sessionId)?.sdk_session_id ?? '');
  const h = b?.held?.prompts.find((x) => x.seq === seq) ?? b?.later.find((x) => x.seq === seq);
  const c = b?.queue.find((x) => x.kind === 'prompt' && x.seq === seq) as { text: string } | undefined;
  const text = h?.text ?? c?.text;
  if (!b || text === undefined) return false;
  if (b.held) b.held.prompts = b.held.prompts.filter((x) => x.seq !== seq);
  b.later = b.later.filter((x) => x.seq !== seq);
  b.queue = b.queue.filter((x) => !(x.kind === 'prompt' && x.seq === seq));
  settleEcho(sessionId, text.trim(), 'cancelled', seq);
  return true;
}

/**
 * Take over from a computer whose Claude Code is held by a Stop and nobody's there to type: that Claude Code is closed
 * (as closing the session there would) and Relay runs what the phone sent, in the same conversation. The desktop app
 * reopens it from the transcript, Relay's turns included. Only on the person's own tap in the app.
 * Also one idle on an older mod than the one installed (the desktop app can't reload it): opened there again, it loads the new one.
 * Also one idle whose Claude Code lacks something the phone offers (lacksOf): Relay's own runs it with everything.
 */
export async function takeOver(sessionId: string): Promise<{ ok: true } | { error: string; code: number }> {
  const s = sessions.get(sessionId), sdk = s?.sdk_session_id;
  const b = sdk ? bridges.get(sdk) : undefined;
  // Or one not answering there (the desktop app not connected, its mod gone quiet) while no turn runs there.
  if (!s || !sdk || !b || !(b.held || (!b.running && (oldModOf(b) || bridgeInfo(sdk)?.offline || lacksOf(b).length)))) return { error: 'Not waiting on your computer', code: 409 };
  const who = holderEntry(sdk);
  if (who) {
    // The registry's pid, checked to still be a Claude Code (a pid can be reused once its process is gone).
    let cmd = '';
    try { cmd = readFileSync(`/proc/${who.pid}/cmdline`, 'utf8'); } catch { /* not Linux, or gone */ }
    if (cmd && !/claude/i.test(cmd)) return { error: "Couldn't find Claude Code on your computer", code: 409 };
    try { process.kill(who.pid, 'SIGTERM'); } catch { /* gone already */ }
    for (let i = 0; i < 50 && heldOnComputer(sdk); i++) await new Promise((r) => setTimeout(r, 200));
    if (heldOnComputer(sdk)) return { error: "Claude Code on your computer didn't close", code: 500 };
  }
  bridges.delete(sdk); // its mod is gone with it: what comes next runs here
  // Everything the phone sent that the computer hasn't taken, in the order sent, shown after the Take over note.
  const queued = b.queue.flatMap((c) => (c.kind === 'prompt' ? [{ text: c.text, seq: c.seq }] : []));
  const prompts = [...b.later, ...(b.held?.prompts ?? []), ...queued].sort((x, y) => (x.seq ?? 0) - (y.seq ?? 0));
  b.held = undefined;
  emit(sessionId, 'relay_takeover', { surface: b.surface });
  loops.takenOver(sessionId);
  for (const p of prompts) settleEcho(sessionId, p.text.trim(), 'ran', p.seq);
  if (prompts.length) sendPrompt(sessionId, prompts.map((p) => p.text).join('\n\n'), 'user', [], true);
  return { ok: true };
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
    // Its mod quiet (a long engine call holds its poll) while that Claude Code still says busy, or waits on a
    // permission dialog ('waiting'): still running. Only 'idle' and 'shell' mean the turn is over.
    const st = s?.sdk_session_id ? holderEntry(s.sdk_session_id)?.status : undefined;
    const stalled = !b && !!s?.sdk_session_id && bridges.get(s.sdk_session_id)?.running && !!st && st !== 'idle' && st !== 'shell';
    if (s && (b?.running || stalled)) setTimeout(tick, 1000).unref();
    else {
      following.delete(relayId);
      if (s?.status === 'running' && !b) setStatus(relayId, 'idle'); // the computer went away mid-turn
    }
  };
  setTimeout(tick, 1000).unref();
}

// ---------------------------------------------------------------- approvals
// The mod asks, then waits in HOLD_MS slices (no request stays open past a proxy's patience); cancel = answered on the computer.
type Asked = { answer?: Answer; done?: boolean; wake?: () => void; waited: number; sdkId: string };
const asked = new Map<string, Asked>();
/** A computer that stopped waiting (closed, crashed) leaves no card behind on the phone. Not one whose mod still polls:
 *  a long gap between its waits (an engine stall) isn't the computer going away. */
export function sweepAsks(now = Date.now()) {
  for (const [id, a] of asked) if (!a.done && !a.wake && now - a.waited > 60_000 && !bridgeOf(a.sdkId)) cancelPhone(id);
}
setInterval(sweepAsks, 30_000).unref();

export async function askPhone(p: { session: string; tool: string; input: Record<string, unknown>; canAlways?: boolean }): Promise<{ id: string } | null> {
  const s = await relaySession(p.session).catch(() => null);
  if (!s) return null;
  const a: Asked = { waited: Date.now(), sdkId: p.session };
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
