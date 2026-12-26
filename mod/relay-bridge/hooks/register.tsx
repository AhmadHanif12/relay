import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { RelayAsk } from '../types'

// Relay bridge. Relay (https://github.com/AhmadHanif12/relay) puts your Claude Code sessions on your phone. Without this
// mod, a prompt sent from the phone for a session open here runs in a second Claude process, and the two copies drift
// apart. With it, the prompt runs in this session: you see it here as if typed, and the phone follows along live.
//
// - Polls Relay on this computer (its socket or loopback port, from ~/.local/share/relay/bridge.json) for prompts and
//   Stop presses from the phone.
// - Tells Relay when turns start and end, so the phone shows "working" and notifies when a turn it started is done.
// - Puts permission prompts on the phone too (whichever side answers first wins). While the phone started the turn,
//   or after `/relay away`, the band above the prompt says so and offers "Answer here" to take one back.
// - Keeps the permission mode the same on both: a change here shows on the phone, and one made there applies here
//   (see `want` for how).
// Off in Relay's own sessions (RELAY_SESSION) and in `claude -p` runs (nothing drawn, nobody to hand over to).

const away = atom({ plugin: 'relay-bridge', key: 'away' } as const, false)
const asking = atom({ plugin: 'relay-bridge', key: 'asking' } as const, null as RelayAsk | null)
const connected = atom({ plugin: 'relay-bridge', key: 'connected' } as const, false)
// Kept through a reload, which would otherwise forget a turn under way (the phone would show idle and its Stop do
// nothing). Relay drops a poll whose n is older than a turn event it has heard (the two can cross on the way).
const turn = atom({ plugin: 'relay-bridge', key: 'turn' } as const, { id: Math.random().toString(36).slice(2), n: 0, turnId: null as string | null })
const turnNow = async ($: EngineInterface) => (await read($, turn)) ?? turn.initial
/** A turn started (its id) or ended (null): counted, for Relay. */
const turnSet = ($: EngineInterface, turnId: string | null) => update($, turn, s => ({ ...(s ?? turn.initial), n: (s?.n ?? 0) + 1, turnId }))

type Conf = { socket?: string; port?: number; token: string }
type Cmd = { id: string; kind: 'prompt'; text: string } | { id: string; kind: 'interrupt' } | { id: string; kind: 'rename'; title: string }
  | { id: string; kind: 'rewind'; uuid: string; raw: string; dup: number } | { id: string; kind: 'mode'; mode: string }
  | { id: string; kind: 'reload' } | { id: string; kind: 'endloop'; loop: string }
type Answer = { decision: 'allow' | 'deny'; always?: boolean; message?: string; answers?: Record<string, string>; mode?: string }

const SELF = 'relay-bridge'
// Bumped with each local release: a session running an older load of this file is told to reload it.
const BUILD = 8
const MODE = { plugin: 'engine', key: 'mode' } as const
// Looser to the right, as Relay ranks them.
const RANK: Record<string, number> = { plan: 0, default: 1, dontAsk: 1, acceptEdits: 2, auto: 3, bypassPermissions: 4 }
const EDITS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit'])
const READS = new Set(['Read', 'Glob', 'Grep', 'LS', 'NotebookRead', 'TodoWrite', 'ToolSearch', 'TaskGet', 'TaskList', 'TaskOutput'])
// Calls only a person answers, whatever the mode: a question, a plan to approve.
const PERSON = new Set(['AskUserQuestion', 'ExitPlanMode'])

// Module state; a reload starts it over (the poll restarts with session.start's hook only once per load).
// asks: permission prompts out on the phone, id -> the tool they're about. Each goes when its own call is answered (here
// or there) or aborted, never because another call of the same tool finished (a subagent's, a parallel one).
// mode: the permission mode last told to Relay. want: one picked on the phone that this session isn't in yet. A mod
// can't set the mode outright; an answer to a permission prompt can. So until a prompt comes, the phone's mode decides
// what asks: looser, calls it allows go ahead (and switch the mode here); stricter, calls this mode lets through ask.
// A change made here, either way, ends it. modeOf: the session `mode` was told for (/clear and /resume change it). pick:
// the phone's last pick; planQueued: a /plan this mod queued that hasn't landed yet (a later pick still stands then).
// where: the surface last seen. The desktop app keeps a session's process running after you switch to another session
// (and with the screen locked), with no surface attached: it still runs prompts, so it keeps reporting as there.
// stops: the phone's Stops so far (a prompt still being retried gives up when it changes). beat: the turn running here, as
// beat() tells it; beating: its timer is set; ended: the count of the last turn end here (a poll built before it is late).
// fromPhone: the last words said to this session were the phone's; it lasts past the turn, so a background command's report
// is the phone's too. other: the turn under way (or next) is neither's: a schedule's, another session's.
// delivering: the phone's prompts (by command id) being put in now; Relay counts the session busy until each is in or refused.
type Beat = { session: string; inst: string; turns: number }
const my: { conf: Conf | null; fromPhone: boolean; other: boolean; started: boolean; asks: Map<string, string>; where?: string; stopping?: boolean; mode?: string; modeOf?: string; want?: string; pick?: string; planQueued?: boolean; stops: number; beat?: Beat; beating?: boolean; ended?: number; delivering: Set<string> } =
  { conf: null, fromPhone: false, other: false, started: false, asks: new Map(), stops: 0, delivering: new Set() }


/** The turn is the phone's: Relay notifies when it ends, and its permission prompts wait there. */
const phones = () => my.fromPhone && !my.other
/** Someone spoke: the phone (its prompt, through this mod), or a person here. */
const spoke = (phone: boolean) => { my.fromPhone = phone; my.other = false }
const PEOPLE = new Set(['composer', 'sdk', 'bridge', 'unclassified', 'auto-continuation'])

async function config($: EngineInterface): Promise<Conf | null> {
  if (my.conf) return my.conf
  const home = (await $.env.get('HOME')) ?? (await $.env.get('USERPROFILE'))
  const data = (await $.env.get('RELAY_DATA')) ?? (home && `${home}/.local/share/relay`)
  if (!data) return null
  try {
    const c = JSON.parse(await $.fs.read(`${data}/bridge.json`)) as Conf
    return (my.conf = c.token && (c.socket || c.port) ? c : null)
  } catch {
    return null // Relay isn't installed here, or is older than the bridge
  }
}

async function call<T>($: EngineInterface, path: string, body: unknown): Promise<T | null> {
  const c = await config($)
  if (!c) return null
  try {
    const r = await $.http.fetch(c.socket ? `http://localhost${path}` : `http://127.0.0.1:${c.port}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-relay-bridge': c.token },
      body: JSON.stringify(body),
      ...(c.socket ? { socketPath: c.socket } : {}),
    })
    if (r.status === 403 || r.status === 404) my.conf = null // Relay restarted (new token) or moved: read the file again
    return r.ok ? (JSON.parse(r.text) as T) : null
  } catch {
    my.conf = null
    return null
  }
}

/** Where the session draws, or last drew. A desktop app session started in the background (by another session, never
 *  opened on screen) has drawn nowhere yet, but the app names it in the environment. Null: a -p run, the SDK. */
async function surface($: EngineInterface) {
  const now = (await $.session.surfaces())[0]
  if (now) my.where = now
  if (!my.where && (await desktopRegistered($))) my.where = 'desktop'
  return my.where ?? null
}

/** This process is the desktop app's for a session: its registry entry (~/.claude/sessions/<pid>.json) names the app's
 *  session id from the environment and this session's id. A `claude -p` run from that session's shell inherits the
 *  variable but registers under its own session id. ponytail: re-read each poll until one draws; -p runs are short. */
async function desktopRegistered($: EngineInterface): Promise<boolean> {
  const host = await $.env.get('CLAUDE_CODE_HOST_SESSION_ID')
  const home = await $.env.get('HOME')
  if (!host?.startsWith('local_') || !home) return false
  const id = await $.session.id()
  const dir = `${home}/.claude/sessions`
  let files: Awaited<ReturnType<typeof $.fs.list>> = []
  try { files = await $.fs.list(dir) } catch { return false }
  for (const f of files) {
    if (f.kind !== 'file' || !f.name.endsWith('.json')) continue
    try {
      const r = JSON.parse(String(await $.fs.read(`${dir}/${f.name}`))) as { hostSessionId?: string; sessionId?: string }
      if (r.hostSessionId === host && r.sessionId === id) return true
    } catch { /* half-written */ }
  }
  return false
}

/** Tells Relay where this session is and what it's doing; Relay holds the answer until it has a command (or 25 s).
 *  side: told beside the poll loop (away, a mode change): answered at once, its commands left for the loop. */
async function report($: EngineInterface, where: string, side = false) {
  const session = await $.session.id()
  const mode = await read($, MODE)
  // Marked told as it's sent, so a change while this poll is out goes with the next one (in order); told again if Relay
  // didn't take it (unreachable, or no session there yet: a transcript not written yet).
  const tell = mode !== my.mode || session !== my.modeOf
  if (tell) { my.mode = mode; my.modeOf = session }
  const t = await turnNow($)
  if (t.turnId !== null && !my.beat) beat($, { session, inst: t.id, turns: t.n }) // a reload mid-turn
  const r = await call<{ cmds: Cmd[]; relay?: string | null; archives?: boolean }>($, '/api/bridge/poll', {
    session,
    cwd: await $.session.cwd(),
    surface: where,
    running: t.turnId !== null,
    inst: t.id,
    turns: t.n,
    away: await read($, away),
    ...(tell && { mode }),
    fromPhone: phones(), // a Relay restarted mid-turn learns who started it from here
    v: 8, // runs "rename", "rewind", "mode", "reload", "endloop" and slash commands; sends the desktop app's archive list; says how each prompt went
    build: BUILD,
    ...(side ? { now: true } : { delivering: [...my.delivering] }), // the loop's polls only: one at a time, in order
  })
  if (tell && !r?.relay) my.mode = undefined
  if ((await read($, connected)) !== !!r) await update($, connected, () => !!r)
  // Relay already took them off its queue: one refused (a rename past a Stop here, a Stop as the turn ends anyway)
  // mustn't lose the rest. A phone prompt's own refusal reaches Relay from deliver.
  if (r?.archives) void archives($)
  for (const cmd of r?.cmds ?? []) await run($, cmd).catch(() => {})
  return !!r
}

/** The desktop app keeps its archive list on the computer its window runs on; its session tool (this session's own MCP
 *  server from the app) reads it. Relay hides what's archived there. This session isn't in the list: it's open. */
async function archives($: EngineInterface) {
  try {
    const r = await $.mcp.call('ccd_session_mgmt', 'list_sessions', { include_archived: true, limit: 5000 })
    if (r.isError) return
    const text = r.content.map((c) => (c.type === 'text' ? c.text ?? '' : '')).join('\n')
    // The list, then a note from the app: the longest bracketed stretch that parses.
    type Row = { sessionId?: string; isArchived?: boolean }
    let list: Row[] | null = null
    const start = text.indexOf('[')
    for (let end = text.lastIndexOf(']'); !list && start >= 0 && end > start; end = text.lastIndexOf(']', end - 1))
      try { list = JSON.parse(text.slice(start, end + 1)) as Row[] } catch { /* a bracket in the note */ }
    if (!Array.isArray(list)) return
    const ids = (archived: boolean) => list!.filter((s) => s.sessionId && !!s.isArchived === archived).map((s) => s.sessionId!)
    await call($, '/api/bridge/archives', { archived: ids(true), open: ids(false) })
  } catch { /* not the desktop app, or the app's tool changed: Relay asks again in a minute */ }
}

// One long poll at a time, for as long as the session runs. A step that never settles (an engine call that hangs) is
// given up on after a minute, so the loop never stops for good: Relay would think the session closed.
async function poll($: EngineInterface) {
  const step = async () => {
    const where = await surface($)
    if (!where) return 5000 // a -p run, or the desktop app hasn't attached yet (never drawn anywhere)
    return (await report($, where)) ? 0 : 10_000
  }
  let wait = 10_000
  try {
    wait = await Promise.race([step(), new Promise<number>(ok => $.clock.after(60_000, () => ok(10_000)))])
  } catch { /* wait 10 s */ }
  $.clock.after(wait, () => void poll($))
}

/** While a turn runs here, Relay hears so every 10 s beside the long poll: a long tool call can hold the poll up, and the
 *  phone would show the session idle. The clock and the network only, nothing that waits on the engine. */
const BEAT_MS = 10_000
function beat($: EngineInterface, b: Beat) {
  if (b.turns <= (my.ended ?? -1)) return
  my.beat = b
  if (my.beating) return
  my.beating = true
  const tick = () => {
    if (!my.beat) { my.beating = false; return }
    void call($, '/api/bridge/beat', my.beat)
    $.clock.after(BEAT_MS, tick)
  }
  $.clock.after(BEAT_MS, tick)
}

/** Away on or off: Relay hears now, not at the next poll. */
async function setAway($: EngineInterface, on: boolean) {
  await update($, away, () => on)
  const where = await surface($)
  if (where) await report($, where, true)
}

async function run($: EngineInterface, cmd: Cmd) {
  if (cmd.kind === 'rename') {
    // Renamed on the phone: the same title here, in this session's lists and the resume picker.
    void $.command.run({ command: 'rename', args: cmd.title }).catch(() => {}) // runs once idle: no wait (a Stop after it mustn't)
    return
  }
  if (cmd.kind === 'rewind') {
    const r = await rewind($, cmd).catch((e: unknown) => ({ ok: false, why: String((e as Error)?.message ?? e) }))
    await call($, '/api/bridge/rewound', { id: cmd.id, ...r })
    return
  }
  if (cmd.kind === 'mode') {
    const now = await read($, MODE)
    my.pick = cmd.mode
    if (cmd.mode === now) { my.want = undefined; return }
    // Turned down here: Relay hears why, and this session's own mode again (the phone shows it).
    const refuse = async (why: string) => {
      my.pick = undefined
      await call($, '/api/bridge/mode-refused', { session: await $.session.id(), mode: cmd.mode, why })
      my.mode = undefined
      const where = await surface($)
      if (where) void report($, where, true)
    }
    if (cmd.mode === 'bypassPermissions' && (await bypassOff($))) return refuse("your organization's settings turn Bypass off on this computer")
    if (cmd.mode === 'plan') {
      // Plan mode has a command of its own in a terminal; the desktop app's engine has none, and asking before each call
      // isn't plan mode.
      if (!(await $.command.list().catch(() => [])).some((c) => c.name === 'plan')) return refuse('the desktop app takes Plan mode only from its own mode menu')
      my.planQueued = true
      void $.command.run({ command: 'plan', args: '' }).catch(() => {}) // runs once idle: no wait
      return
    }
    my.want = cmd.mode
    return
  }
  if (cmd.kind === 'reload') {
    // A newer copy of this mod is installed: load it (runs once the session is idle, as if typed here).
    void $.command.run({ command: 'reload-plugins', args: '' }).catch(() => {})
    return
  }
  if (cmd.kind === 'interrupt') {
    // Ending the turn sends a command still running to the background (tool.call below stops it, as Esc here would).
    my.stops++ // a phone prompt not in yet won't be
    const { turnId } = await turnNow($)
    if (turnId !== null) { my.stopping = true; await $.turn.abort({ turnId }) }
    return
  }
  if (cmd.kind === 'endloop') {
    // A loop or scheduled job stopped on the phone: Claude Code's own tools take it off, no turn needed. Which one: 'wakeup'
    // is the self-paced loop, the rest are job ids.
    let why = ''
    const tool = cmd.loop === 'wakeup' ? { tool: 'ScheduleWakeup', stop: true, delaySeconds: 60, reason: 'Stopped from the phone', prompt: '', noop: true } : { tool: 'CronDelete', id: cmd.loop }
    try {
      const r = (await $.tool.call(tool as never)) as { deny?: string; isError?: boolean; text?: string } | undefined
      if (r?.deny || r?.isError) why = r.deny || r.text || 'it was refused'
    } catch (e) { why = String((e as Error)?.message ?? e) }
    await call($, '/api/bridge/loop-ended', { session: await $.session.id(), loop: cmd.loop, ok: !why, why })
    return
  }
  spoke(true)
  $.ui.toast('Prompt from your phone')
  my.delivering.add(cmd.id)
  void deliver($, cmd.id, cmd.text).finally(() => my.delivering.delete(cmd.id))
}

/** An organization's settings that turn bypass off here hold for the phone too. */
async function bypassOff($: EngineInterface) {
  const p = (await $.settings.read({ key: 'permissions' }).catch(() => undefined)) as { disableBypassPermissionsMode?: string } | undefined
  return p?.disableBypassPermissionsMode === 'disable'
}

/** The phone's mode lets this call run where this session's would ask. */
const wantAllows = (tool: string) =>
  my.want === 'bypassPermissions' || ((my.want === 'acceptEdits' || my.want === 'auto') && EDITS.has(tool))

/** Rewound on the phone: the conversation goes back to just before the prompt, as /rewind here does. A load takes the
 *  rows with their handles: a terminal reads them by id, the desktop app only plainly. The prompt's row: by uuid where
 *  rows can be read with theirs (a read by count), else by its words, counting back from the end past `dup` repeats. */
async function rewind($: EngineInterface, at: { uuid: string; raw: string; dup: number }): Promise<{ ok: boolean; why?: string }> {
  const id = await $.session.id()
  let rows: Awaited<ReturnType<typeof $.session.messages>>
  try { rows = await $.session.messages({ id }) } catch { rows = await $.session.messages() }
  if (!Array.isArray(rows)) return { ok: false, why: 'This session would not read its conversation' }
  let row = -1
  try {
    const ids = await $.session.messages({ last: 4096 })
    const i = Array.isArray(ids) ? ids.findIndex(r => r.uuid === at.uuid) : -1
    if (i >= 0) row = i - (ids as unknown[]).length + rows.length
  } catch { /* the desktop app: no reads by count */ }
  if (row < 0) for (let i = rows.length - 1, skip = at.dup; i >= 0; i--) {
    const r = rows[i]
    if (r?.role !== 'user' || r.toolResults?.length || r.text !== at.raw) continue
    if (skip-- === 0) { row = i; break }
  }
  if (row < 0 || rows[row]?.role !== 'user')
    return { ok: false, why: 'That prompt is no longer in this conversation (compacted, or rewound here)' }
  if (row === 0) return { ok: false, why: "That's the first prompt here: run /clear on the computer instead" }
  let r: Awaited<ReturnType<typeof $.session.load>>
  try { r = await $.session.load({ id, messages: rows.slice(0, row) }) } catch (e) {
    // Older engines (the desktop app's, as of 2.1.325) have no load for mods.
    if (/not a function|undefined|no implementation/.test(String(e))) return { ok: false, why: "This Claude Code can't be rewound from the phone yet. Rewind it on the computer; Relay follows" }
    throw e
  }
  return r.skip !== undefined ? { ok: false, why: r.skip } : { ok: true }
}

/** As if typed here: idle, it starts a turn; mid-turn, it joins the running one after the tool calls under way (as a
 *  prompt typed here mid-turn does). A refusal may pass in a moment: try again; if it won't, Relay hears why. After a
 *  Stop here the session takes no mod's prompt until someone types in it (no time limit): Relay keeps the prompt then. */
const STOP_HOLD = /stopped and nobody has sent input/
async function deliver($: EngineInterface, id: string, text: string) {
  let why = ''
  // A slash command: run as if typed here (the engine takes no "/" text as a prompt from a mod). Its refusal won't pass.
  const slash = text.trim().match(/^\/([\w:-]+)(?:\s+([\s\S]*))?$/) // "/tmp/x is broken" is a prompt
  if (slash) {
    try { await $.command.run({ command: slash[1]!, args: (slash[2] ?? '').trim() }); return } catch (e) { why = String((e as Error)?.message ?? e) }
    await call($, '/api/bridge/dropped', { session: await $.session.id(), text, why, id })
    return
  }
  const stops = my.stops
  for (const ms of [0, 1000, 3000, 8000]) {
    if (ms) await new Promise<void>(r => $.clock.after(ms, () => r()))
    const busy = (await turnNow($)).turnId !== null
    if (my.stops !== stops) return // stopped on the phone before it went in
    const r = await $.prompt.submit({ text, asUser: true, ...(busy && { wait: false }) })
      .catch((e: unknown) => ({ drop: String((e as Error)?.message ?? e) }))
    // In: its turn started, or it joined the running one. Relay hears so now, not at the next turn's start or end.
    if (!r || !('drop' in r)) { await call($, '/api/bridge/taken', { session: await $.session.id(), id }); return }
    why = String(r.drop)
    if (STOP_HOLD.test(why)) break // waiting won't lift it
  }
  await call($, '/api/bridge/dropped', { session: await $.session.id(), text, why, id })
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const r = await next(e)
    if (my.started || (await $.env.get('RELAY_SESSION'))) return r
    my.started = true
    await $.command.register({
      name: 'relay',
      description: 'Relay on your phone: away (finished turns notify the phone), back, or status',
      argumentHint: 'away | back | status',
    })
    void poll($)
    return r
  })

  on('command.run', { command: 'relay' }, async ($, e) => {
    const arg = String((e as { args?: string }).args ?? '').trim().toLowerCase()
    if (arg === 'away' || arg === 'back') await setAway($, arg === 'away')
    const isAway = await read($, away)
    const isOn = await read($, connected)
    const state = !isOn
      ? 'Relay is not reachable on this computer. Is it installed and running?'
      : isAway
        ? 'Away: finished turns notify your phone. /relay back when you are here again.'
        : 'Connected. Prompts sent from your phone run here, and approvals show on the phone too. /relay away also notifies the phone when turns finish.'
    return { text: state }
  })

  on('prompt.submit', ($, e, next) => {
    const o = e.origin
    // One this mod submitted came from the phone; one a person typed here (terminal, desktop app, Remote Control)
    // takes the session back. A background task's report carries on for whoever started the work; any other turn
    // (a schedule, another session's message) is nobody's here.
    if (o.kind === 'plugin' && o.name === SELF) spoke(true)
    else if (PEOPLE.has(o.kind) && !e.isMeta) spoke(false)
    else if (e.turnId === undefined) my.other = o.kind !== 'task-notification' // mid-turn, it joins a turn that has its owner
    return next(e)
  })

  // A slash command typed here is the person's too; this mod's own (/rename, /plan) say nothing about who is where.
  on('command.run', ($, e, next) => {
    if (PEOPLE.has(e.origin.kind)) spoke(false)
    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      if (e.text?.startsWith('<bash-')) spoke(false) // a `!` command typed here: no prompt.submit says so
      const t = await turnSet($, e.turnId)
      my.stopping = false
      // A `claude -p` run draws nowhere: Relay hears nothing of it (it would list every scripted run as a session).
      if (await surface($)) {
        const session = await $.session.id()
        void call($, '/api/bridge/turn', { session, phase: 'start', fromPhone: phones(), inst: t.id, turns: t.n })
        beat($, { session, inst: t.id, turns: t.n })
      }
    }
    return next(e)
  })

  // The mode changed here (by the person, or by an answer below): that's the mode now, on the phone too.
  on('state.set', { plugin: 'engine', key: 'mode' }, async ($, e, next) => {
    const r = await next(e)
    // A /plan queued here that lands after the phone picked something else: that later pick still stands.
    const late = my.planQueued && my.pick !== undefined && my.pick !== 'plan' && (await read($, MODE)) === 'plan'
    my.planQueued = false
    my.want = late ? my.pick : undefined
    if (!late) my.pick = undefined
    const where = my.conf && (await surface($))
    if (where) void report($, where, true)
    return r
  })

  // A stricter mode picked on the phone: what this session's mode would let through asks instead (a rule the person
  // wrote still allows), until one answer switches the mode here.
  on('tool.check', async ($, e, next) => {
    const v = await next(e)
    if (!my.want || v.decision !== 'allow' || v.rule || v.hook || READS.has(e.tool)) return v
    if ((RANK[my.want] ?? 1) >= (RANK[(await read($, MODE)) ?? 'default'] ?? 1)) return v
    if (my.want !== 'default' && my.want !== 'plan' && EDITS.has(e.tool)) return v
    return { decision: 'ask' as const, reason: 'Permissions were changed from your phone' }
  })

  // The dialog here and the phone's card are up together: whichever answers first, the other goes.
  on('tool.call', async ($, e, next) => {
    const r = await next(e)
    // Stopped from the phone: the command the Stop sent to the background ends (as Esc here would end it), rather than
    // running on and waking Claude when it's done.
    const res = (r as { result?: { backgroundTaskId?: string; backgroundedByTurnAbort?: boolean } }).result
    // Outside this call: from inside the aborted turn's hook it would be refused along with the turn.
    const id = my.stopping && res?.backgroundedByTurnAbort ? res.backgroundTaskId : undefined
    if (id) $.clock.after(300, () => void $.tool.call({ tool: 'TaskStop', task_id: id } as never).catch(() => {}))
    return r
  })

  // The reply as it's written, for the phone: the transcript only has it once each block is done.
  on('turn.step', async function* ($, e, next) {
    const it = next(e)[Symbol.asyncIterator]()
    const live = e.agentId === undefined && my.conf !== null && my.where !== undefined
    const session = live ? await $.session.id() : ''
    let fresh = true
    let text: string[] = []
    let sent = await $.clock.now()
    const flush = () => {
      if (!text.length && !fresh) return
      void call($, '/api/bridge/stream', { session, text, fresh })
      text = []
      fresh = false
    }
    for (;;) {
      const r = await it.next()
      if (r.done) {
        if (live) flush()
        return r.value
      }
      if (live && r.value.kind === 'text') {
        text.push(r.value.text)
        const now = await $.clock.now()
        if (now - sent > 300) { flush(); sent = now }
      }
      yield r.value
    }
  })

  on('turn.complete', async ($, e, next) => {
    if (e.agentId === undefined) {
      const t = await turnSet($, null)
      my.beat = undefined
      my.ended = t.n
      const failed = 'reason' in e && e.reason === 'refusal'
      if (await surface($)) void call($, '/api/bridge/turn', { session: await $.session.id(), phase: 'end', text: e.answer?.slice(0, 2000), failed, inst: t.id, turns: t.n })
      my.other = false
    }
    return next(e)
  })

  // Every permission prompt goes to the phone too, beside the dialog here: whichever answers first settles it, and the
  // other goes away. The band says so only while the phone is in charge (it started the turn, or "away").
  on('classic.PermissionRequest', async ($, e, next) => {
    if (!(await read($, connected))) return next(e)
    // A looser mode picked on the phone that allows this: it runs, and this session switches to that mode.
    const want = my.want
    if (want && !PERSON.has(e.tool_name) && wantAllows(e.tool_name))
      return { decision: { behavior: 'allow' as const, updatedPermissions: [{ type: 'setMode' as const, mode: want as 'default', destination: 'session' as const }] } }
    const band = phones() || (await read($, away))
    const asked = await call<{ id: string }>($, '/api/bridge/ask', {
      session: await $.session.id(),
      tool: e.tool_name,
      input: e.tool_input,
      canAlways: !!e.permission_suggestions?.length,
    })
    if (!asked) return next(e)
    my.asks.set(asked.id, e.tool_name)
    if (band) await update($, asking, () => ({ id: asked.id, tool: e.tool_name }))
    const gone = () => void call($, `/api/bridge/ask/${asked.id}/cancel`, {})
    next.signal.addEventListener('abort', gone, { once: true })
    let answer: Answer | undefined
    let settled = false // Relay says it's over: answered, or cancelled there ("Answer here", its card gone)
    try {
      // Each wait is held up to 25 s; one that comes back at once over and over means something's off: ask here.
      for (let quick = 0; quick < 5 && my.asks.has(asked.id); ) {
        const t = await $.clock.now()
        const r = await call<{ answer?: Answer; done: boolean }>($, `/api/bridge/ask/${asked.id}/wait`, {})
        if (!r) break // Relay went away: ask here
        if (r.done) { answer = r.answer; settled = true; break }
        quick = (await $.clock.now()) - t < 1000 ? quick + 1 : 0
      }
    } finally {
      my.asks.delete(asked.id)
      next.signal.removeEventListener('abort', gone)
      // Gave up waiting (Relay unreachable, or answering oddly): the dialog here decides, so the phone's card goes.
      if (!settled && !next.signal.aborted) gone()
      await update($, asking, cur => (cur?.id === asked.id ? null : cur))
    }
    if (!answer) return next(e) // "Answer here", or the phone's card went away
    if (answer.decision === 'deny')
      return { decision: { behavior: 'deny' as const, message: answer.message?.trim() || 'The user denied this from their phone.' } }
    const input = e.tool_input as Record<string, unknown>
    const updates = [
      ...(answer.always ? (e.permission_suggestions ?? []) : []),
      // The phone's own pick, else one it made earlier that this session isn't in yet.
      ...(answer.mode ?? my.want ? [{ type: 'setMode' as const, mode: (answer.mode ?? my.want) as 'default', destination: 'session' as const }] : []),
    ]
    return {
      decision: {
        behavior: 'allow' as const,
        ...(answer.answers ? { updatedInput: { ...input, answers: answer.answers } } : {}),
        ...(updates.length ? { updatedPermissions: updates } : {}),
      },
    }
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const ask = await read($, asking)
    const isAway = await read($, away)
    if (!ask && !isAway) return next(e)
    const { Box, Button, Text } = $.ui.resolve(e)
    if (ask)
      return (
        <Box>
          <Text>Waiting for your phone to approve {ask.tool} </Text>
          <Button key="here" label="Answer here" onPress={() => void call($, `/api/bridge/ask/${ask.id}/cancel`, {})} />
        </Box>
      )
    return (
      <Box>
        <Text dimColor>Away: finished turns notify your phone </Text>
        <Button key="back" label="I'm back" onPress={() => void setAway($, false)} />
      </Box>
    )
  })
}
