// Work that goes on by itself: Claude Code's schedules (a self-paced /loop, which sets its own next wakeup at each run, and
// cron jobs) and Codex's goals. One list per session, whatever the agent. The event log is the store: every change is a
// relay_loops event with the whole list, and the last one counts, so a restart, a reboot or a crash loses nothing.
//
// Claude Code keeps the schedules in its process. Resumed, it brings its cron jobs back but not a wakeup, so Relay keeps
// that process open while it can, starts it again for the jobs when it's gone, and sends a lost wakeup's prompt itself, once.
import { db, sessions } from './db.js';
import { bridgeOf, endLoopThere } from './bridge.js';
import { rewinding } from './rewind.js';
import * as codex from './codex.js';
import { bgTasks, emit, interrupt, isLive, notice, release, roomFor, sendPrompt, waitingOn, wake } from './runner.js';
import { heldOnComputer, transcriptExists } from './terminal.js';

export type Loop = {
  id: string; // 'wakeup' (a session has one at most), a cron job's own id, or 'goal'
  kind: 'wakeup' | 'cron' | 'goal';
  text: string; // what it does, one short line
  every?: string; // a cron job: "Every 5 minutes"
  once?: true; // a cron job that runs one time
  at?: number; // its next run, as last heard
  state: 'waiting' | 'working' | 'paused' | 'blocked' | 'limited' | 'stopping';
  held?: true; // in Relay's hands: a wakeup it sends at `at`, a goal it paused and sets going again
  there?: 'theirs' | 'lent'; // it runs in a Claude Code on the computer: set up there, or here before that one resumed the session
  prompt?: string; since?: number; // since: the event that made it, for a rewind
};

const loops = new Map<string, Loop[]>();
for (const r of db.prepare(`SELECT e.session_id AS id, e.json FROM sessions s JOIN events e ON e.session_id = s.id AND e.type = 'relay_loops'
  WHERE NOT EXISTS (SELECT 1 FROM events x WHERE x.session_id = s.id AND x.type = 'relay_loops' AND x.seq > e.seq)`).all() as { id: string; json: string }[]) {
  const l = JSON.parse(r.json).loops as Loop[];
  if (l.length) loops.set(r.id, l);
}

export const listOf = (id: string): Loop[] => loops.get(id) ?? [];
/** For the apps. */
export const shown = (id: string) => listOf(id).map(({ prompt, since, ...l }) => l);

function set(id: string, next: Loop[], again = false) {
  if (!again && JSON.stringify(next) === JSON.stringify(listOf(id))) return;
  if (next.length) loops.set(id, next); else loops.delete(id);
  emit(id, 'relay_loops', { loops: next });
}
const patch = (id: string, lid: string, p: Partial<Loop> | null) => set(id, listOf(id).flatMap((l) => (l.id !== lid ? [l] : p ? [{ ...l, ...p }] : [])));
const put = (id: string, l: Loop) => set(id, [...listOf(id).filter((x) => x.id !== l.id), l]);
const find = (id: string, lid: string) => listOf(id).find((l) => l.id === lid);

const oneLine = (s: unknown) => { const t = String(s ?? '').replace(/^\s*\/loop\b\s*/, '').replace(/\s+/g, ' ').trim(); return t.length > 120 ? `${t.slice(0, 120)}…` : t; };
/** A /loop with no words of its own comes as a marker only that process understands: a bare /loop asks for the same. */
const promptOf = (p: unknown) => (/^<<.*>>$/.test(String(p ?? '').trim()) ? '/loop' : String(p ?? ''));
const textOf = (p: unknown) => oneLine(promptOf(p)) || 'Keeps working on its own';
const tell = (id: string, preview: string, error = false) => notice({ kind: 'done', sessionId: id, title: sessions.get(id)?.title ?? 'Session', preview, error });

// The turn a schedule started. quiet: it said nothing changed. dead: it belongs to a loop that was stopped.
const ticks = new Map<string, { quiet?: boolean; dead?: boolean }>();
/** Its self-paced loop was stopped here, but its process still holds the wakeup: the process closes as soon as it can
 *  (tick), and a wakeup that comes first is cut off (fired). turn: the stopped turn still runs. all: archived, nothing may run. */
const dead = new Map<string, 'turn' | 'wakeup' | 'all'>();
export const goalOn = (id: string) => find(id, 'goal')?.state === 'working';

/** Whether a turn's end is nothing to tell the phone about: a run that found nothing new, or a goal that goes on. */
export const quiet = (id: string, failed: boolean) => !!ticks.get(id)?.dead || (!failed && (!!ticks.get(id)?.quiet || goalOn(id)));

// ---------------------------------------------------------------- what the agents say
const calls = new Map<string, { name: string; input: any }>(); // ponytail: in memory, as plan.ts; the Stop hook's list corrects a missed one

/** Every event just logged (runner.ts emit), wherever it ran. */
export function after(id: string, type: string, data: any, seq: number) {
  if (type === 'relay_prompt') ticks.delete(id);
  else if (type === 'relay_status') { if (data.status !== 'running') turnOver(id); }
  else if (type === 'relay_rewind') rewound(id, data.from);
  else if ((type === 'assistant' || type === 'user') && !data?.parent_tool_use_id && Array.isArray(data?.message?.content))
    for (const b of data.message.content) {
      if (b?.type === 'tool_use' && /^(CronCreate|CronDelete|ScheduleWakeup)$/.test(b.name)) calls.set(b.id, { name: b.name, input: b.input ?? {} });
      const c = b?.type === 'tool_result' && calls.get(b.tool_use_id);
      if (!c) continue;
      calls.delete(b.tool_use_id);
      if (!b.is_error) called(id, c.name, c.input, data.tool_use_result ?? {}, seq);
    }
}

function called(id: string, name: string, input: any, r: any, seq: number) {
  const there = (old?: Loop) => (isLive(id) ? undefined : old?.there ?? 'theirs' as const);
  if (name === 'CronCreate' && r.id) {
    put(id, { id: String(r.id), kind: 'cron', text: textOf(input.prompt), prompt: promptOf(input.prompt), every: r.humanSchedule ?? input.cron, ...((r.recurring ?? input.recurring) === false && { once: true as const }),
      ...(r.nextFireAt && { at: Math.round(r.nextFireAt) }), state: 'waiting', since: seq, there: there() });
  } else if (name === 'CronDelete') {
    patch(id, String(r.id ?? input.id), null);
    if (r.endedLoopWakeup) patch(id, 'wakeup', null);
  } else if (name === 'ScheduleWakeup') {
    const was = dead.get(id);
    if (was === 'turn' || was === 'all') return; // said before the Stop reached it
    if (input.stop || !r.scheduledFor) return patch(id, 'wakeup', null);
    dead.delete(id);
    const old = find(id, 'wakeup'), t = ticks.get(id);
    put(id, { id: 'wakeup', kind: 'wakeup', text: textOf(input.prompt), prompt: promptOf(input.prompt), at: Math.round(r.scheduledFor), state: 'waiting', since: old?.since ?? seq, there: there(old) });
    if (t && input.noop) t.quiet = true;
  }
}

/** Claude Code's own list, from Relay's Stop hook: all that's scheduled in that process, as a turn ends. */
export function seen(id: string, crons: any) {
  if (!Array.isArray(crons)) return; // an older Claude Code: the calls have to do
  tries.delete(id);
  const had = listOf(id);
  const next = crons.flatMap((c): Loop[] => {
    if (c.loop && dead.has(id)) return [];
    const lid = c.loop ? 'wakeup' : String(c.id), old = had.find((l) => l.id === lid);
    return [{ id: lid, kind: c.loop ? 'wakeup' : 'cron', text: old?.text ?? textOf(c.prompt), prompt: old?.prompt ?? promptOf(c.prompt), ...(!c.loop && { every: old?.every ?? c.schedule }),
      ...(!c.loop && c.recurring === false && { once: true as const }), ...(c.next_fire_at && { at: Math.round(c.next_fire_at) }), state: 'waiting', ...(old?.since && { since: old.since }) }];
  });
  const gone = had.filter((l) => !next.some((n) => n.id === l.id));
  // A wakeup in Relay's hands isn't in that process, and one whose run is under way is judged when the turn is over.
  set(id, [...next, ...gone.filter((l) => l.kind === 'wakeup')]);
  for (const l of gone) if (l.kind === 'cron' && !l.once) codex.note(id, `No longer scheduled: ${l.text}`); // they end by themselves after a week
}

/** A schedule started a turn: the chat says which one. True = it was stopped, so the turn should be too. */
export function fired(id: string, source: string, prompt?: string): boolean {
  const own = listOf(id).filter((l) => l.kind !== 'goal'), now = Date.now(), was = dead.get(id);
  const waits = own.some((l) => l.state === 'limited' && l.at! > now); // for the limit's reset: a background task kept its process open
  if (was === 'all' || (was && source === 'loop_wakeup') || waits) { ticks.set(id, { dead: true }); return true; }
  const jobs = own.filter((l) => l.kind === 'cron').sort((a, b) => Number(b.prompt === prompt) - Number(a.prompt === prompt) || Number(a.state === 'working') - Number(b.state === 'working') || Math.abs((a.at ?? 0) - now) - Math.abs((b.at ?? 0) - now));
  const l = (source === 'loop_wakeup' && own.find((x) => x.kind === 'wakeup')) || jobs[0];
  ticks.set(id, {});
  codex.note(id, l ? `${l.kind === 'wakeup' ? 'Loop' : l.once || !l.every ? 'Scheduled' : l.every}: ${l.text}` : 'Started by a schedule');
  if (l) patch(id, l.id, { state: 'working', held: undefined });
  return false;
}

/** Idle again. A loop that ran and set no next wakeup is over. */
function turnOver(id: string) {
  ticks.delete(id);
  if (dead.get(id) === 'turn') dead.set(id, 'wakeup');
  const ran = listOf(id).filter((l) => l.kind !== 'goal' && l.state === 'working');
  if (!ran.length) return;
  set(id, listOf(id).flatMap((l) => (!ran.includes(l) ? [l] : l.kind === 'wakeup' || l.once ? [] : [{ ...l, state: 'waiting' as const }])));
  for (const l of ran) if (l.kind === 'wakeup') codex.note(id, `${bgTasks(id) ? 'The loop set no next run (a background task it started still runs, and may bring it back)' : 'The loop is over, nothing more is scheduled'}: ${l.text}`);
}

/** Codex's goal changed (null: cleared). It says so at every turn, with new token counts: only its words and status matter. */
export function goal(id: string, g: { objective: string; status: string } | null) {
  const old = find(id, 'goal'), text = oneLine(g?.objective);
  if (!g || g.status === 'complete') {
    if (!old) return;
    patch(id, 'goal', null);
    codex.note(id, `${g ? 'Goal reached' : 'Goal cleared'}: ${old.text}`);
  } else {
    const state = ({ active: 'working', paused: 'paused', blocked: 'blocked' } as const)[g.status] ?? 'limited';
    const e = old?.text !== text ? codex.note(id, `Goal: ${text}`) : undefined;
    put(id, { id: 'goal', kind: 'goal', text, state, since: e?.seq ?? old?.since, ...(state === 'paused' && old?.held && { held: true as const }) });
    if (old && old.state !== state && (state === 'blocked' || state === 'limited'))
      codex.note(id, state === 'blocked' ? "Codex can't get further with its goal by itself" : `The goal stopped at ${g.status === 'budgetLimited' ? 'its token budget' : 'the usage limit'}`);
  }
  // Its turn's end tells the phone; with none running nothing else would.
  const now = find(id, 'goal')?.state;
  if (g && old?.state === 'working' && now !== 'working' && now !== 'paused' && sessions.get(id)?.status !== 'running')
    tell(id, now === 'blocked' ? `The goal is blocked: ${text}` : now ? `The goal stopped at a limit: ${text}` : `Goal reached: ${text}`);
}

// ---------------------------------------------------------------- stopping
/** Stop was pressed (or the session archived): a self-paced loop goes with the turn. Cron jobs go on, and keep their own Stop. */
export function stopped(id: string) {
  const s = sessions.get(id), list = listOf(id), l = list.find((x) => x.kind === 'wakeup');
  if (!s || s.agent === 'codex') return; // codex.ts interrupt pauses the goal
  if (s.archived) {
    if (isLive(id)) dead.set(id, 'all');
    return set(id, []);
  }
  if (!l || s.status !== 'running') return;
  const rest = list.length - 1;
  if (l.there && !l.held) { const why = endLoopThere(id, 'wakeup'); if (why) codex.note(id, `The loop goes on. ${why}`); return; }
  drop(id, l, `Stopped, and the loop with it: ${l.text}${rest ? `. ${rest === 1 ? 'A scheduled job goes' : `${rest} scheduled jobs go`} on` : ''}`);
}
/** Takes a wakeup of Relay's own off the list. The process that holds it can't be told: see `dead`. */
function drop(id: string, l: Loop, say: string) {
  if (isLive(id) && !l.held) dead.set(id, sessions.get(id)?.status === 'running' ? 'turn' : 'wakeup');
  patch(id, l.id, null);
  codex.note(id, say);
}

/** The app's Stop, Pause and Resume on one of them. Returns why not, or null. */
export async function act(id: string, lid: string, what: string): Promise<string | null> {
  const l = find(id, lid), s = sessions.get(id);
  if (!l || !s) return "It isn't running anymore";
  if (l.kind === 'goal') {
    await codex.goal(id, what === 'stop' ? 'clear' : what as 'pause' | 'resume');
    if (what === 'stop' && l.state === 'working' && sessions.get(id)?.status === 'running') await interrupt(id); // the turn it's on, too
    return null;
  }
  if (what !== 'stop') return 'Only a goal can be paused';
  if (l.there && !l.held) {
    const why = endLoopThere(id, lid);
    if (!why) patch(id, lid, { state: 'stopping' });
    return why;
  }
  if (l.state === 'working') await interrupt(id); // which ends a self-paced one
  if (l.kind === 'wakeup') { if (find(id, lid)) drop(id, l, `Loop stopped: ${l.text}`); return null; }
  // Only Claude can take a cron job off its list: asked in its place, unseen. Until it has, the job shows as stopping.
  if (!isLive(id) && s.sdk_session_id && heldOnComputer(s.sdk_session_id)) return 'This session is open on your computer: stop it there';
  const idle = sessions.get(id)?.status !== 'running';
  codex.note(id, `Stopping what runs on a schedule: ${l.text}`);
  sendPrompt(id, `[The user pressed Stop on a scheduled job in Relay, their phone app. Call CronDelete with id "${lid}" now and do nothing else. Then reply with only: Stopped.]`, 'child', [], true);
  if (idle) ticks.set(id, { quiet: true });
  patch(id, lid, { state: 'stopping' });
  return null;
}
/** What became of a Stop sent to the computer (its mod). */
export function endedThere(id: string, lid: string, ok: boolean, why = '') {
  const l = find(id, lid);
  if (!l) return;
  patch(id, lid, ok ? null : { state: 'waiting' });
  codex.note(id, ok ? `${l.kind === 'wakeup' ? 'Loop stopped' : 'No longer scheduled'}: ${l.text}` : `Your computer couldn't stop it: ${why}`);
}

/** Rewound past what made it: gone, as far as Relay runs it. The list is told again, the chat dropped the events after `from`. */
function rewound(id: string, from: number) {
  if (!loops.has(id)) return;
  const kept = listOf(id).filter((l) => l.there || !l.since || l.since < from);
  if (sessions.get(id)?.agent === 'codex' && !kept.length) void codex.goal(id, 'clear').catch(() => {});
  set(id, kept, true);
}

// ---------------------------------------------------------------- keeping them going
/** The next run of a session's loops: later ones make room for others first. Infinity = it has none; overdue or unknown = 0. */
export const nextRun = (id: string) => Math.min(Infinity, ...listOf(id).filter((l) => !l.there && l.kind !== 'goal').map((l) => l.at ?? 0));
/** The computer shouldn't sleep: a goal goes on, or something runs within the hour. */
export const soon = (now = Date.now()) => [...loops.values()].some((list) => list.some((l) => (l.kind === 'goal' ? l.state === 'working' : (l.at ?? 0) - now < 3_600_000)));
/** The words of a schedule, not something the user sent (runner.ts resumeCutOff). */
export const isPrompt = (id: string, text: string) => /^<<.*>>$/.test(text.trim()) || listOf(id).some((l) => l.prompt === text);

/** Relay's Claude Code for the session is gone, whatever closed it: the wakeup it held is Relay's to send now. */
export function closed(id: string) {
  dead.delete(id);
  const l = find(id, 'wakeup');
  if (l && !l.there && l.state !== 'working') patch(id, 'wakeup', { held: true });
}

/** A turn stopped at the plan limit, which resets then. A failed run set no next one, and jobs would fail at each run:
 *  they wait for the reset, the process closed. */
export function limited(id: string, resetsAt: number) {
  const at = resetsAt + 60_000;
  set(id, listOf(id).map((l) => (l.there || l.kind === 'goal' ? l : { ...l, state: 'limited', at: l.kind === 'wakeup' && l.state !== 'working' ? Math.max(at, l.at ?? 0) : at, ...(l.kind === 'wakeup' && { held: true as const }) })));
}
/** Relay carried on after the limit (limit.ts): so does the goal. */
export const limitOver = (id: string) => { if (find(id, 'goal')?.state === 'limited') void codex.goal(id, 'resume').catch(() => {}); };

/** /clear: what was scheduled belonged to the conversation, which goes; its process is closed next. */
export async function forget(id: string) {
  if (find(id, 'goal')) await codex.goal(id, 'clear').catch(() => {});
  set(id, []);
}

/** The computer's Claude Code was closed from the phone (Take over): what ran in it goes on here. */
export const takenOver = (id: string) => set(id, listOf(id).map((l) => (l.there ? { ...l, there: undefined, ...(l.kind === 'wakeup' && { held: true as const }) } : l)));

/** An update waits for the running turn, not for the goal: it's paused, and goes on in the new version. */
export function holdGoals() {
  for (const id of loops.keys()) if (goalOn(id)) void holdGoal(id).catch(() => {});
}
export async function holdGoal(id: string) {
  patch(id, 'goal', { held: true });
  await codex.goal(id, 'pause', true);
}
export const letGo = (id: string) => { if (find(id, 'goal')?.held) patch(id, 'goal', { held: undefined }); };

const HELD_MS = 2 * 60_000; // as limit.ts: how long a session open on the computer gets for its mod to connect
const tries = new Map<string, { n: number; at: number }>(); // starting its Claude Code for the jobs, until one ran
const away = new Map<string, number>(); // when its Claude Code on the computer was first missed
const noMod = new Map<string, number>(); // since when one is due and the computer can't be reached

export async function tick(now = Date.now()) {
  for (const id of dead.keys()) {
    // Not right after a turn: a message queued behind it may be starting its own.
    if (!isLive(id)) dead.delete(id);
    else if (now - (sessions.get(id)?.updated_at ?? 0) > 20_000 && !waitingOn(id).length) release(id);
  }
  for (const id of [...loops.keys()]) {
    const s = sessions.get(id);
    if (!s) { loops.delete(id); continue; }
    if (s.agent === 'codex') continue;
    if (s.archived) { stopped(id); continue; } // also from the desktop app (mirrorArchived)
    if (s.status === 'running' || waitingOn(id).length || rewinding.has(id)) continue;
    const sdk = s.sdk_session_id, there = !!sdk && heldOnComputer(sdk);
    if (there) {
      away.delete(id);
      // Two Claude Codes on one session would each run its jobs: Relay's idle one steps aside.
      if (isLive(id) && !release(id)) continue;
      set(id, listOf(id).map((l) => (l.kind === 'cron' && !l.there ? { ...l, there: 'lent' as const } : l)));
    } else if (listOf(id).some((l) => l.there)) {
      if (!away.has(id)) away.set(id, now);
      if (now - away.get(id)! < 10_000) continue; // one look can miss it (bridge.ts runOrphaned)
      away.delete(id);
      const theirs = listOf(id).filter((l) => l.there === 'theirs');
      set(id, listOf(id).flatMap((l) => (l.there === 'theirs' ? [] : [{ ...l, there: undefined }])));
      for (const l of theirs) codex.note(id, `Ended with Claude Code on your computer, which was closed: ${l.text}`);
    }
    const live = isLive(id);
    if (live && listOf(id).some((l) => l.state === 'limited')) { release(id); continue; }
    // A live one's own clock runs all but a held wakeup, which an earlier process took with it.
    const mine = listOf(id).filter((l) => !l.there), due = mine.find((l) => (l.held || (l.once && !live)) && (l.at ?? 0) <= now);
    if (due) { send(id, due, there && !bridgeOf(sdk), now); continue; }
    if (live) continue;
    const jobs = mine.filter((l) => l.kind === 'cron' && !(l.state === 'limited' && l.at! > now) && !(l.once && l.at! - now < 30_000));
    if (!jobs.length) continue;
    const t = tries.get(id) ?? { n: 0, at: 0 };
    if (now < t.at || !(roomFor() === 'free' || (roomFor() && jobs.some((l) => (l.at ?? 0) - now < 60_000)))) continue;
    const gone = !sdk || !transcriptExists(sdk);
    if (t.n >= 3 || gone) {
      tries.delete(id);
      set(id, listOf(id).filter((l) => l.kind !== 'cron'));
      emit(id, 'relay_error', { message: `${gone ? 'This conversation was deleted on your computer' : "Claude Code didn't start"}, so what was scheduled here no longer runs: ${jobs.map((l) => l.text).join('; ')}.` });
      tell(id, 'What was scheduled here no longer runs', true);
      continue;
    }
    tries.set(id, { n: t.n + 1, at: now + 60_000 * (t.n + 1) });
    for (const l of jobs) if (l.state === 'limited') patch(id, l.id, { state: 'waiting', at: undefined });
    try { wake(id); } catch (e) { console.error('loops', e); }
  }
}

/** Relay runs one itself: the process that would have is gone. */
function send(id: string, l: Loop, unreachable: boolean, now: number) {
  if (unreachable) {
    if (!noMod.has(id)) noMod.set(id, now);
    if (now - noMod.get(id)! < HELD_MS) return;
    patch(id, l.id, null);
    emit(id, 'relay_error', { message: `The loop ended: this session is open on your computer without the Relay mod, so Relay can't run it there (${l.text}). Start it again there, or close it there and send it here.` });
    tell(id, "The loop ended: it's open on your computer", true);
  } else {
    if (!roomFor()) return; // every slot is working: when one is free
    // First: a crash in between must not send it twice.
    patch(id, l.id, l.kind === 'wakeup' ? { state: 'working', held: undefined } : null);
    codex.note(id, `${l.kind === 'wakeup' ? 'Loop' : 'Scheduled'}, run by Relay because its Claude Code was closed meanwhile: ${l.text}`);
    try { sendPrompt(id, l.prompt!); ticks.set(id, {}); }
    catch (e) {
      patch(id, l.id, null);
      emit(id, 'relay_error', { message: `The loop ended, Relay couldn't run it: ${(e as Error).message}` });
      tell(id, '', true);
    }
  }
  noMod.delete(id);
}

/** At startup, before anything runs. cut: the sessions whose turn the restart cut off, which goes on (runner.ts resumeCutOff). */
export function restore(cut: string[]) {
  for (const [id, list] of [...loops]) {
    if (sessions.get(id)?.agent === 'codex') continue;
    const over = list.filter((l) => l.kind === 'wakeup' && !l.there && l.state === 'working' && !cut.includes(id));
    set(id, list.flatMap((l): Loop[] => (l.there || (l.state === 'working' && cut.includes(id)) ? [l] : over.includes(l) ? []
      : [{ ...l, ...(l.state !== 'limited' && { state: 'waiting' as const }), ...(l.kind === 'wakeup' && { held: true as const }) }])));
    for (const l of over) codex.note(id, `The loop ended when Relay stopped in the middle of its run: ${l.text}`);
  }
}

/** Once what a restart cut off is picked up. Codex goes on with a goal as soon as its thread is loaded again. */
export function start(cut: string[], everyMs = 15_000) {
  for (const id of [...loops.keys()]) {
    const l = find(id, 'goal'), s = sessions.get(id);
    if (!l || !s || s.archived) continue;
    if (l.held) void codex.goal(id, 'resume').catch((e) => emit(id, 'relay_error', { message: `The goal is still paused: ${(e as Error).message}` }));
    else if (l.state === 'working' && !cut.includes(id)) void codex.loadThread(s).catch(() => {});
  }
  setInterval(() => void tick().catch((e) => console.error('loops', e)), everyMs).unref();
}
