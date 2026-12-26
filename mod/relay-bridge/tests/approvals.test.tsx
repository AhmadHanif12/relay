import { expect, mock, test } from 'claude-code/testing'

// Approvals put to the phone, and permission modes picked there (issues #22, #23, #24, #9).
const CONF = JSON.stringify({ port: 8787, token: 't0k' })
const ok = (body: unknown) => ({ value: { status: 200, ok: true, headers: {}, text: JSON.stringify(body) } })

type Opts = {
  mode?: string // the engine's permission mode
  surface?: string
  cmds?: unknown[] // what Relay's first poll answers
  relay?: (n: number) => string | null // the Relay session each poll answers with
  wait?: (n: number) => unknown // the answer to the n-th /wait (a value, or a promise of one)
  commands?: string[]
  settings?: unknown
  archives?: boolean // Relay asks for the desktop app's archive list on the first poll
}

function setup(on: any, o: Opts) {
  const urls: string[] = []
  const bodies: Record<string, any[]> = {}
  let polls = 0, waits = 0
  on('session.surfaces', () => ({ value: [o.surface ?? 'terminal'] }))
  on('session.id', () => ({ value: 's1' }))
  on('session.cwd', () => ({ value: '/w' }))
  on('env.get', (_: unknown, e: any) => ({ value: e.name === 'HOME' ? '/home/me' : undefined }))
  on('fs.read', () => ({ value: CONF }))
  on('state.get', (_: unknown, e: any) => ({ value: { value: e.key === 'mode' ? (o.mode ?? 'default') : e.key === 'connected' ? true : undefined, version: 1 } }))
  on('state.set', () => ({ value: { isSet: true as const, version: 2 } }))
  on('command.register', (_: unknown, e: any) => ({ value: { command: e.name } }))
  on('command.list', () => ({ value: (o.commands ?? ['plan']).map((name) => ({ name })) }))
  on('command.run', () => ({ value: { text: '' } }) as never)
  on('settings.read', () => ({ value: o.settings ?? {} }) as never)
  on('ui.toast', () => ({ value: undefined }) as never)
  on('http.fetch', async (_: unknown, e: any) => {
    const path = String(e.url).replace(/^http:\/\/[^/]+/, '')
    urls.push(path)
    ;(bodies[path] ??= []).push(e.init?.body ? JSON.parse(String(e.init.body)) : undefined)
    if (path === '/api/bridge/poll') {
      const n = polls++
      return n === 0 ? ok({ cmds: o.cmds ?? [], relay: o.relay ? o.relay(n) : 'r1', ...(o.archives && { archives: true }) }) : n < 4 ? ok({ cmds: [], relay: o.relay ? o.relay(n) : 'r1' }) : { value: { status: 503, ok: false, headers: {}, text: '' } }
    }
    if (path === '/api/bridge/ask') return ok({ id: 'ask1' })
    if (path.endsWith('/wait')) return await (o.wait?.(waits++) ?? ok({ done: false }))
    return ok({ ok: true })
  })
  on('session.start', (_: unknown, e: any) => ({ cwd: e.cwd }))
  return { urls, bodies }
}

async function started($: any, on: any) {
  const clock = mock.clock(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await clock.advance(1)
  return clock
}

test('#22 Bypass picked on the phone: a question still goes to a person', async ($, on) => {
  const { urls } = setup(on, { cmds: [{ id: 'c1', kind: 'mode', mode: 'bypassPermissions' }], wait: () => ok({ done: true, answer: { decision: 'allow', answers: { 'Which?': 'A' } } }) })
  await started($, on)
  const r: any = await $.classic.PermissionRequest({ tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: 'Which?' }] } } as never)
  expect(urls).toContain('/api/bridge/ask')
  expect(r.decision.updatedInput.answers).toEqual({ 'Which?': 'A' })
  const plan: any = await $.classic.PermissionRequest({ tool_name: 'ExitPlanMode', tool_input: { plan: 'p' } } as never)
  expect(urls.filter((u) => u === '/api/bridge/ask').length).toBe(2) // the plan too
  expect(plan.decision.behavior).toBe('allow')
})

test("#23 another call of the same tool finishing (a subagent's) leaves the phone's card up", async ($, on) => {
  let release: (v: unknown) => void = () => {}
  const { urls } = setup(on, { wait: () => new Promise((r) => { release = r }) })
  on('tool.call', () => ({ result: { type: 'text', text: 'ok' } }) as never)
  const clock = await started($, on)
  const pending = $.classic.PermissionRequest({ tool_name: 'Bash', tool_input: { command: 'rm -rf build' } } as never)
  for (let i = 0; i < 20 && !urls.some((u) => u.endsWith('/wait')); i++) await clock.advance(1)
  expect(urls).toContain('/api/bridge/ask/ask1/wait') // on the phone, waiting
  await $.tool.call({ tool: 'Bash', command: 'ls', agentId: 'a1' } as never)
  await $.turn.complete({ turnId: 't1', agentId: 'a1', answer: '' } as never).catch(() => {})
  expect(urls.filter((u) => u.endsWith('/cancel'))).toEqual([])
  release(ok({ done: true, answer: { decision: 'allow' } }))
  expect(((await pending) as any).decision.behavior).toBe('allow')
})

test('#24 a wait that fails: the computer asks, and the phone card is taken back', async ($, on) => {
  const { urls } = setup(on, { wait: () => ({ value: { status: 500, ok: false, headers: {}, text: '' } }) })
  on('classic.PermissionRequest', () => ({}) as never) // the dialog here (the bottom of the chain)
  await started($, on)
  await $.classic.PermissionRequest({ tool_name: 'Bash', tool_input: { command: 'ls' } } as never)
  expect(urls).toContain('/api/bridge/ask/ask1/cancel')
})

test('#24 answered on the phone: nothing to take back', async ($, on) => {
  const { urls } = setup(on, { wait: () => ok({ done: true, answer: { decision: 'deny' } }) })
  await started($, on)
  const r: any = await $.classic.PermissionRequest({ tool_name: 'Bash', tool_input: { command: 'ls' } } as never)
  expect(r.decision.behavior).toBe('deny')
  expect(urls.filter((u) => u.endsWith('/cancel'))).toEqual([])
})

test('#9 Plan from the phone in the desktop app (no /plan there): refused, with why, and the real mode goes back', async ($, on) => {
  const { bodies } = setup(on, { surface: 'desktop', commands: ['model'], cmds: [{ id: 'c1', kind: 'mode', mode: 'plan' }] })
  const clock = await started($, on)
  await clock.advance(1)
  expect(bodies['/api/bridge/mode-refused']?.[0]).toEqual({ session: 's1', mode: 'plan', why: expect.stringContaining('desktop app') })
  expect(bodies['/api/bridge/poll']!.slice(1).some((b) => b.mode === 'default')).toBe(true)
})

test("#9 Bypass from the phone where the organization turns it off: refused, with why", async ($, on) => {
  const { bodies } = setup(on, { settings: { permissions: { disableBypassPermissionsMode: 'disable' } }, cmds: [{ id: 'c1', kind: 'mode', mode: 'bypassPermissions' }] })
  const clock = await started($, on)
  await clock.advance(1)
  expect(bodies['/api/bridge/mode-refused']?.[0].why).toContain('organization')
})

test('#9 the mode is told until Relay has the session (no transcript yet on the first polls)', async ($, on) => {
  const { bodies } = setup(on, { mode: 'acceptEdits', relay: (n) => (n < 2 ? null : 'r1') })
  const clock = await started($, on)
  for (let i = 0; i < 4; i++) await clock.advance(1)
  expect(bodies['/api/bridge/poll']!.slice(0, 4).map((b) => b.mode)).toEqual(['acceptEdits', 'acceptEdits', 'acceptEdits', undefined])
})

test('#31 every poll says whether the phone started the running turn', async ($, on) => {
  const { bodies } = setup(on, {})
  await started($, on)
  expect(bodies['/api/bridge/poll']![0].fromPhone).toBe(false)
})

test("desktop app archives: asked by Relay, the app's own list goes to Relay, archived and open", async ($, on) => {
  const { bodies } = setup(on, { surface: 'desktop', archives: true })
  const asked: unknown[] = []
  on('mcp.call', (_: unknown, e: any) => {
    asked.push(e)
    const list = [{ sessionId: 'local_a', isArchived: true }, { sessionId: 'local_b', isArchived: false }]
    return { value: { isError: false, content: [{ type: 'text', text: JSON.stringify(list, null, 2) + '\n\nOnly sessions on this SSH connection [note].' }] } } as never
  })
  const clock = await started($, on)
  for (let i = 0; i < 5 && !bodies['/api/bridge/archives']; i++) await clock.advance(1)
  expect(asked[0]).toMatchObject({ server: 'ccd_session_mgmt', tool: 'list_sessions', args: { include_archived: true } })
  expect(bodies['/api/bridge/archives']?.[0]).toEqual({ archived: ['local_a'], open: ['local_b'] })
  expect(bodies['/api/bridge/poll']![0].v).toBe(7)
})

test("the phone's work stays the phone's past its turn (a background command's report) until someone speaks here", async ($, on) => {
  const { bodies } = setup(on, { cmds: [{ id: 'c1', kind: 'prompt', text: 'build it' }] })
  on('prompt.submit', (_: unknown, e: any) => ({ text: e.text }) as never)
  await started($, on)
  let n = 0
  /** Whose turn Relay is told it is: one that starts with this, from there. */
  const turn = async (kind: string | null, text = 'x', more = {}) => {
    if (kind) await $.prompt.submit({ text, wait: false, origin: { kind }, ...more } as never)
    await $.turn.start({ text, turnId: `t${++n}` } as never).catch(() => {})
    await $.turn.complete({ turnId: `t${n}`, answer: 'done' } as never).catch(() => {})
    return bodies['/api/bridge/turn']!.filter((b) => b.phase === 'start').at(-1).fromPhone
  }
  expect(await turn(null, 'build it')).toBe(true) // the phone's prompt (a mod's own submit doesn't reach its hook)
  expect(await turn('task-notification')).toBe(true)
  expect(await turn('scheduled-trigger')).toBe(false) // nobody asked just now
  expect(await turn('peer')).toBe(false)
  expect(await turn('unclassified', 'x', { isMeta: true })).toBe(false)
  expect(await turn('task-notification')).toBe(true)
  await $.prompt.submit({ text: 'x', wait: false, origin: { kind: 'peer' }, turnId: 't9' } as never) // joins the phone's turn
  expect(await turn(null, 'and this')).toBe(true)
  // Typed here, whichever way: off, for the reports after it too.
  for (const typed of [() => turn('composer'), () => turn('sdk'), () => turn('bridge'), () => turn(null, '<bash-stdout>hi</bash-stdout>'),
    async () => { await $.command.run({ command: 'context', args: '', origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 100 } } as never); return turn('task-notification') }]) {
    await $.prompt.submit({ text: 'again', wait: false, origin: { kind: 'plugin', name: 'relay-bridge' } } as never)
    expect(await turn('task-notification')).toBe(true)
    expect(await typed()).toBe(false)
    expect(await turn('task-notification')).toBe(false)
  }
})
