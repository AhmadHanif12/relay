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
// Off in Relay's own sessions (RELAY_SESSION) and in `claude -p` runs (nothing drawn, nobody to hand over to).

const away = atom({ plugin: 'relay-bridge', key: 'away' } as const, false)
const asking = atom({ plugin: 'relay-bridge', key: 'asking' } as const, null as RelayAsk | null)
const connected = atom({ plugin: 'relay-bridge', key: 'connected' } as const, false)

type Conf = { socket?: string; port?: number; token: string }
type Cmd = { id: string; kind: 'prompt'; text: string } | { id: string; kind: 'interrupt' } | { id: string; kind: 'rename'; title: string }
type Answer = { decision: 'allow' | 'deny'; always?: boolean; message?: string; answers?: Record<string, string>; mode?: string }

const SELF = 'relay-bridge'

// Module state; a reload starts it over (the poll restarts with session.start's hook only once per load).
// asks: permission prompts out on the phone, id -> the tool they're about.
// ponytail: matched by tool name; two prompts for the same tool at once both go when either call finishes.
// where: the surface last seen. The desktop app keeps a session's process running after you switch to another session
// (and with the screen locked), with no surface attached: it still runs prompts, so it keeps reporting as there.
const my: { conf: Conf | null; turnId?: string; fromPhone: boolean; started: boolean; asks: Map<string, string>; where?: string; stopping?: boolean } =
  { conf: null, fromPhone: false, started: false, asks: new Map() }

/** Takes the phone's cards back: the call was answered here, ran, or its turn ended. */
async function withdraw($: EngineInterface, tool?: string) {
  for (const [id, t] of [...my.asks]) if (tool === undefined || t === tool) {
    my.asks.delete(id)
    await call($, `/api/bridge/ask/${id}/cancel`, {})
  }
}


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

/** Where the session draws, or last drew. Null only if it never drew anywhere: a -p run. */
async function surface($: EngineInterface) {
  const now = (await $.session.surfaces())[0]
  if (now) my.where = now
  return my.where ?? null
}

/** Tells Relay where this session is and what it's doing; Relay holds the answer until it has a command (or 25 s). */
async function report($: EngineInterface, where: string) {
  const r = await call<{ cmds: Cmd[] }>($, '/api/bridge/poll', {
    session: await $.session.id(),
    cwd: await $.session.cwd(),
    surface: where,
    running: my.turnId !== undefined,
    away: await read($, away),
    v: 2, // runs "rename"
  })
  if ((await read($, connected)) !== !!r) await update($, connected, () => !!r)
  for (const cmd of r?.cmds ?? []) await run($, cmd)
  return !!r
}

// One long poll at a time, for as long as the session runs.
async function poll($: EngineInterface) {
  let wait = 0
  try {
    const where = await surface($)
    if (!where) wait = 5000 // a -p run, or the desktop app hasn't attached yet (never drawn anywhere)
    else if (!(await report($, where))) wait = 10_000
  } catch {
    wait = 10_000
  }
  $.clock.after(wait, () => void poll($))
}

/** Away on or off: Relay hears now, not at the next poll. */
async function setAway($: EngineInterface, on: boolean) {
  await update($, away, () => on)
  const where = await surface($)
  if (where) await report($, where)
}

async function run($: EngineInterface, cmd: Cmd) {
  if (cmd.kind === 'rename') {
    // Renamed on the phone: the same title here, in this session's lists and the resume picker.
    await $.command.run({ command: 'rename', args: cmd.title })
    return
  }
  if (cmd.kind === 'interrupt') {
    // Ending the turn sends a command still running to the background (tool.call below stops it, as Esc here would).
    if (my.turnId !== undefined) { my.stopping = true; await $.turn.abort({ turnId: my.turnId }) }
    return
  }
  my.fromPhone = true
  $.ui.toast('Prompt from your phone')
  void deliver($, cmd.text)
}

/** As if typed here: idle, it starts a turn; mid-turn, it joins the running one after the tool calls under way (as a
 *  prompt typed here mid-turn does). Right after a Stop the session refuses a mod's prompts for a moment: try again,
 *  and if it still won't take it, the phone hears so instead of showing it as sent. */
async function deliver($: EngineInterface, text: string) {
  let why = ''
  for (const ms of [0, 1000, 3000, 8000]) {
    if (ms) await new Promise<void>(r => $.clock.after(ms, () => r()))
    const r = await $.prompt.submit({ text, asUser: true, ...(my.turnId !== undefined && { wait: false }) })
      .catch((e: unknown) => ({ drop: String((e as Error)?.message ?? e) }))
    if (!r || !('drop' in r)) return
    why = String(r.drop)
  }
  await call($, '/api/bridge/dropped', { session: await $.session.id(), text, why })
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
    // takes the session back. Others (a background task's report) carry on whoever started the work.
    if (o.kind === 'plugin' && o.name === SELF) my.fromPhone = true
    else if (o.kind === 'composer' || o.kind === 'sdk' || o.kind === 'bridge' || o.kind === 'unclassified') my.fromPhone = false
    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) {
      my.turnId = e.turnId
      my.stopping = false
      void call($, '/api/bridge/turn', { session: await $.session.id(), phase: 'start', fromPhone: my.fromPhone })
    }
    return next(e)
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
    if (my.asks.size) await withdraw($, String(e.tool))
    return r
  })

  // The reply as it's written, for the phone: the transcript only has it once each block is done.
  on('turn.step', async function* ($, e, next) {
    const it = next(e)[Symbol.asyncIterator]()
    const live = e.agentId === undefined && my.conf !== null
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
      if (my.asks.size) await withdraw($)
      my.turnId = undefined
      const failed = 'reason' in e && e.reason === 'refusal'
      void call($, '/api/bridge/turn', { session: await $.session.id(), phase: 'end', text: e.answer?.slice(0, 2000), failed })
      my.fromPhone = false
    }
    return next(e)
  })

  // Every permission prompt goes to the phone too, beside the dialog here: whichever answers first settles it, and the
  // other goes away. The band says so only while the phone is in charge (it started the turn, or "away").
  on('classic.PermissionRequest', async ($, e, next) => {
    if (!(await read($, connected))) return next(e)
    const band = my.fromPhone || (await read($, away))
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
    try {
      // Each wait is held up to 25 s; one that comes back at once over and over means something's off: ask here.
      for (let quick = 0; quick < 5 && my.asks.has(asked.id); ) {
        const t = await $.clock.now()
        const r = await call<{ answer?: Answer; done: boolean }>($, `/api/bridge/ask/${asked.id}/wait`, {})
        if (!r) break // Relay went away: ask here
        if (r.done) { answer = r.answer; break }
        quick = (await $.clock.now()) - t < 1000 ? quick + 1 : 0
      }
    } finally {
      my.asks.delete(asked.id)
      next.signal.removeEventListener('abort', gone)
      await update($, asking, cur => (cur?.id === asked.id ? null : cur))
    }
    if (!answer) return next(e) // "Answer here", or the phone's card went away
    if (answer.decision === 'deny')
      return { decision: { behavior: 'deny' as const, message: answer.message?.trim() || 'The user denied this from their phone.' } }
    const input = e.tool_input as Record<string, unknown>
    const updates = [
      ...(answer.always ? (e.permission_suggestions ?? []) : []),
      ...(answer.mode ? [{ type: 'setMode' as const, mode: answer.mode as 'default', destination: 'session' as const }] : []),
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
