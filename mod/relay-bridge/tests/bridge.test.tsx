import { expect, mock, test } from 'claude-code/testing'

const BAND = {
  plugin: 'relay-bridge',
  component: 'AbovePrompt',
  requestId: 'band',
  props: { hasSurvey: false, isCollapsed: false, isWorking: true, maxRows: 4, bodyColumns: 100, scroll: { offset: 0, bodyRows: 4 }, view: {} },
} as const
const RUN = { origin: { kind: 'composer' }, presentation: { isFullscreen: false, columns: 100 } } as const
const CONF = JSON.stringify({ port: 8787, token: 't0k' })

test('a prompt waiting on the phone shows on every surface; Answer here takes it back', async ($, on) => {
  const fetched: string[] = []
  on('state.get', (_, e) => ({ value: { value: e.key === 'asking' ? { id: 'a1', tool: 'Bash' } : false, version: 1 } }))
  on('env.get', (_, e) => ({ value: e.name === 'HOME' ? '/home/me' : undefined }))
  on('fs.read', () => ({ value: CONF }))
  on('http.fetch', (_, e) => {
    fetched.push(e.url)
    return { value: { status: 200, ok: true, headers: {}, text: '{"ok":true}' } }
  })
  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    expect((await ui.find({ type: 'Text', text: /Waiting for your phone/ }))?.text).toContain('Bash')
    await ui.unmount()
  }
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  await ui.press({ key: 'here' })
  expect(fetched).toEqual(['http://127.0.0.1:8787/api/bridge/ask/a1/cancel'])
  await ui.unmount()
})

test('nothing above the prompt while the computer is in charge', async ($, on) => {
  on('state.get', () => ({ value: { value: null, version: 1 } }))
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>engine</Text>
  })
  const ui = await $.ui.mount({ ...BAND, surface: 'desktop' })
  expect((await ui.find({ type: 'Text' }))?.text).toBe('engine')
  await ui.unmount()
})

test('/relay away and back', async ($, on) => {
  let away = false
  let version = 1
  on('state.get', (_, e) => ({ value: { value: e.key === 'away' ? away : e.key === 'connected' ? true : null, version } }))
  on('state.set', (_, e) => {
    if (e.key === 'away') away = e.value as boolean
    return { value: { isSet: true as const, version: ++version } }
  })
  const told: unknown[] = [] // Relay hears at once, not at the next poll
  on('session.surfaces', () => ({ value: ['terminal'] }))
  on('session.id', () => ({ value: 's1' }))
  on('session.cwd', () => ({ value: '/w' }))
  on('env.get', (_, e) => ({ value: e.name === 'HOME' ? '/home/me' : undefined }))
  on('fs.read', () => ({ value: CONF }))
  on('http.fetch', (_, e) => {
    told.push(JSON.parse(String(e.init?.body)).away)
    return { value: { status: 200, ok: true, headers: {}, text: '{"cmds":[]}' } }
  })
  const a = await $.command.run({ ...RUN, command: 'relay', args: 'away' })
  expect(away).toBe(true)
  expect(told).toEqual([true])
  expect(a.text).toContain('Away')
  const b = await $.command.run({ ...RUN, command: 'relay', args: 'back' })
  expect(away).toBe(false)
  expect(told).toEqual([true, false])
  expect(b.text).toContain('Connected')
})

test("stays off in Relay's own sessions", async ($, on) => {
  const registered: string[] = []
  on('env.get', (_, e) => ({ value: e.name === 'RELAY_SESSION' ? '1' : undefined }))
  on('command.register', (_, e) => {
    registered.push(e.name)
    return { value: { command: e.name } }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/', surface: null, isInteractive: false })
  expect(registered).toEqual([])
})

test('keeps reporting after the app stops showing the session (switched away, screen locked)', async ($, on) => {
  let shown: string[] = ['desktop']
  const polls: string[] = []
  on('session.surfaces', () => ({ value: shown }) as never)
  on('session.id', () => ({ value: 's1' }))
  on('session.cwd', () => ({ value: '/w' }))
  on('env.get', (_, e) => ({ value: e.name === 'HOME' ? '/home/me' : undefined }))
  on('fs.read', () => ({ value: CONF }))
  on('state.get', () => ({ value: { value: null, version: 1 } }))
  on('state.set', () => ({ value: { isSet: true as const, version: 2 } }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('http.fetch', (_, e) => {
    if (String(e.url).endsWith('/api/bridge/poll')) polls.push(JSON.parse(String(e.init?.body)).surface)
    return { value: { status: 503, ok: false, headers: {}, text: '' } } // busy: the mod asks again in 10 s
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  const clock = mock.clock(on)
  await $.session.start({ cwd: '/w', surface: 'desktop', isInteractive: true })
  await clock.advance(1)
  shown = [] // the app shows another session now
  await clock.advance(10_000)
  await clock.advance(10_000)
  expect(polls.length).toBe(3)
  expect(polls.every((p) => p === 'desktop')).toBe(true)
})

test('a desktop session started in the background (never on screen) still connects', async ($, on) => {
  const polls: string[] = [], turns: string[] = []
  on('session.surfaces', () => ({ value: [] }))
  on('session.id', () => ({ value: 's1' }))
  on('session.cwd', () => ({ value: '/w' }))
  on('env.get', (_, e) => ({ value: e.name === 'HOME' ? '/home/me' : e.name === 'CLAUDE_CODE_HOST_SESSION_ID' ? 'local_abc' : undefined }))
  on('fs.list', () => ({ value: [{ name: '42.json', kind: 'file' }] }) as never)
  on('fs.read', (_, e: any) => ({ value: String(e.path ?? e).endsWith('42.json') ? JSON.stringify({ pid: 42, sessionId: 's1', hostSessionId: 'local_abc' }) : CONF }))
  on('state.get', () => ({ value: { value: null, version: 1 } }))
  on('state.set', () => ({ value: { isSet: true as const, version: 2 } }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('http.fetch', (_, e) => {
    if (String(e.url).endsWith('/api/bridge/poll')) polls.push(JSON.parse(String(e.init?.body)).surface)
    if (String(e.url).endsWith('/api/bridge/turn')) turns.push(JSON.parse(String(e.init?.body)).phase)
    return { value: { status: 503, ok: false, headers: {}, text: '' } }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  const clock = mock.clock(on)
  await $.session.start({ cwd: '/w', surface: null, isInteractive: true })
  await clock.advance(1)
  expect(polls).toEqual(['desktop'])
  await $.turn.start({ text: 'hi', turnId: 't1' } as never).catch(() => {})
  await clock.advance(1)
  expect(turns).toEqual(['start'])
})

test('a `claude -p` run from a desktop session\'s shell stays out (it inherits the variable)', async ($, on) => {
  const polls: string[] = []
  on('session.surfaces', () => ({ value: [] }))
  on('session.id', () => ({ value: 'child' })) // its own session; the registry's entry is the desktop app's
  on('env.get', (_, e) => ({ value: e.name === 'HOME' ? '/home/me' : e.name === 'CLAUDE_CODE_HOST_SESSION_ID' ? 'local_abc' : undefined }))
  on('fs.list', () => ({ value: [{ name: '42.json', kind: 'file' }] }) as never)
  on('fs.read', (_, e: any) => ({ value: String(e.path ?? e).endsWith('42.json') ? JSON.stringify({ pid: 42, sessionId: 's1', hostSessionId: 'local_abc' }) : CONF }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('http.fetch', (_, e) => { polls.push(String(e.url)); return { value: { status: 503, ok: false, headers: {}, text: '' } } })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  const clock = mock.clock(on)
  await $.session.start({ cwd: '/w', surface: null, isInteractive: false })
  await clock.advance(30_000)
  await $.turn.start({ text: 'hi', turnId: 't1' } as never).catch(() => {}) // its turn isn't reported either
  await clock.advance(1)
  expect(polls).toEqual([])
})

test('an engine call that never answers stalls one poll, not the loop', async ($, on) => {
  let hang = true
  const polls: number[] = []
  on('session.surfaces', () => ({ value: ['desktop'] }))
  on('session.id', () => ({ value: 's1' }))
  on('session.cwd', () => (hang ? new Promise<never>(() => {}) : { value: '/w' }) as never)
  on('env.get', (_, e) => ({ value: e.name === 'HOME' ? '/home/me' : undefined }))
  on('fs.read', () => ({ value: CONF }))
  on('state.get', () => ({ value: { value: null, version: 1 } }))
  on('state.set', () => ({ value: { isSet: true as const, version: 2 } }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('http.fetch', (_, e) => {
    if (String(e.url).endsWith('/api/bridge/poll')) polls.push(1)
    return { value: { status: 503, ok: false, headers: {}, text: '' } }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  const clock = mock.clock(on)
  await $.session.start({ cwd: '/w', surface: 'desktop', isInteractive: true })
  await clock.advance(1)
  expect(polls.length).toBe(0) // stuck reading the cwd
  hang = false
  await clock.advance(60_000) // given up on
  await clock.advance(10_000)
  expect(polls.length).toBe(1)
})

// A rewind from the phone: the rows up to the prompt are loaded back; where reads by count aren't allowed (the desktop
// app), the prompt is found by its words; an engine without load says so.
for (const [name, byCount, hasLoad] of [['terminal', true, true], ['desktop app', false, true], ['old engine', false, false]] as const)
  test(`rewind from the phone (${name})`, async ($, on) => {
    const rows = [
      { role: 'user', text: 'one', toolUses: [], handle: 'h1' }, { role: 'assistant', text: 'ok', toolUses: [], handle: 'h2' },
      { role: 'user', text: 'two', toolUses: [], handle: 'h3' }, { role: 'assistant', text: 'ok', toolUses: [], handle: 'h4' },
    ]
    let sent = false
    const loaded: unknown[] = []
    const answers: any[] = []
    on('session.surfaces', () => ({ value: ['terminal'] }))
    on('session.id', () => ({ value: 's1' }))
    on('session.cwd', () => ({ value: '/w' }))
    on('env.get', (_, e) => ({ value: e.name === 'HOME' ? '/home/me' : undefined }))
    on('fs.read', () => ({ value: CONF }))
    on('state.get', () => ({ value: { value: null, version: 1 } }))
    on('state.set', () => ({ value: { isSet: true as const, version: 2 } }))
    on('command.register', (_, e) => ({ value: { command: e.name } }))
    on('session.messages', (_, e: any) => {
      if (e.last && !byCount) throw new Error('takes { agentId, as } or nothing')
      return { value: e.last ? rows.map((r, i) => ({ ...r, handle: undefined, uuid: `u${i + 1}` })) : rows } as never
    })
    // ponytail: the harness has no core to bind a session, so the stub vetoes; the mod hands the veto back.
    if (hasLoad) on('session.load', (_, e) => {
      loaded.push((e.messages ?? []).map((m: any) => m.handle))
      return { skip: 'bound in test' }
    })
    on('http.fetch', (_, e) => {
      const url = String(e.url)
      if (url.endsWith('/api/bridge/rewound')) answers.push(JSON.parse(String(e.init?.body)))
      if (url.endsWith('/api/bridge/poll') && !sent) {
        sent = true
        return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify({ cmds: [{ id: 'c1', kind: 'rewind', uuid: 'u3', raw: 'two', dup: 0 }] }) } }
      }
      return { value: { status: 503, ok: false, headers: {}, text: '' } }
    })
    on('session.start', (_, e) => ({ cwd: e.cwd }))
    const clock = mock.clock(on)
    await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
    await clock.advance(1)
    if (hasLoad) {
      expect(loaded).toEqual([['h1', 'h2']])
      expect(answers).toEqual([{ id: 'c1', ok: false, why: 'bound in test' }])
    } else {
      expect(answers[0].ok).toBe(false)
      expect(answers[0].why).toContain('Rewind it on the computer')
    }
  })

// A Stop here holds every mod's prompt until someone types in this session: no retrying, Relay keeps the prompt.
for (const [name, why, tries] of [['held by a Stop', 'the session was stopped and nobody has sent input since', 1], ['refused for a moment', 'busy', 4]] as const)
  test(`a phone prompt ${name}`, async ($, on) => {
    let sent = false, submits = 0
    const dropped: any[] = []
    on('session.surfaces', () => ({ value: ['desktop'] }))
    on('session.id', () => ({ value: 's1' }))
    on('session.cwd', () => ({ value: '/w' }))
    on('env.get', (_, e) => ({ value: e.name === 'HOME' ? '/home/me' : undefined }))
    on('fs.read', () => ({ value: CONF }))
    on('state.get', () => ({ value: { value: null, version: 1 } }))
    on('state.set', () => ({ value: { isSet: true as const, version: 2 } }))
    on('command.register', (_, e) => ({ value: { command: e.name } }))
    on('ui.toast', () => ({ value: undefined }) as never)
    on('prompt.submit', () => { submits++; return { drop: why } as never })
    on('http.fetch', (_, e) => {
      const url = String(e.url)
      if (url.endsWith('/api/bridge/dropped')) dropped.push(JSON.parse(String(e.init?.body)))
      if (url.endsWith('/api/bridge/poll') && !sent) {
        sent = true
        return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify({ cmds: [{ id: 'c1', kind: 'prompt', text: 'hi' }] }) } }
      }
      return { value: { status: 503, ok: false, headers: {}, text: '' } }
    })
    on('session.start', (_, e) => ({ cwd: e.cwd }))
    const clock = mock.clock(on)
    await $.session.start({ cwd: '/w', surface: 'desktop', isInteractive: true })
    await clock.advance(1)
    if (tries === 4) await clock.advance(12_500)
    expect(submits).toBe(tries)
    expect(dropped).toEqual([{ session: 's1', text: 'hi', why, id: 'c1' }])
  })

// Permissions picked on the phone: a mod can't set the mode outright, so the phone's mode decides what asks until a
// permission prompt here switches it. A change here goes to the phone.
function modeSetup(on: any, engine: { mode: string }, cmd: string, bodies: any[]) {
  let sent = false
  on('session.surfaces', () => ({ value: ['terminal'] }))
  on('session.id', () => ({ value: 's1' }))
  on('session.cwd', () => ({ value: '/w' }))
  on('env.get', (_: unknown, e: any) => ({ value: e.name === 'HOME' ? '/home/me' : undefined }))
  on('fs.read', () => ({ value: CONF }))
  on('state.get', (_: unknown, e: any) => ({ value: { value: e.key === 'mode' ? engine.mode : e.key === 'connected' ? true : null, version: 1 } }))
  on('state.set', () => ({ value: { isSet: true as const, version: 2 } }))
  on('command.register', (_: unknown, e: any) => ({ value: { command: e.name } }))
  on('http.fetch', (_: unknown, e: any) => {
    if (String(e.url).endsWith('/api/bridge/poll')) {
      bodies.push(JSON.parse(String(e.init?.body)))
      if (!sent) {
        sent = true
        return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify({ cmds: [{ id: 'c1', kind: 'mode', mode: cmd }] }) } }
      }
    }
    return { value: { status: 503, ok: false, headers: {}, text: '' } }
  })
  on('session.start', (_: unknown, e: any) => ({ cwd: e.cwd }))
}

test('a looser mode from the phone: the next ask here goes ahead and switches the mode', async ($, on) => {
  const bodies: any[] = []
  modeSetup(on, { mode: 'default' }, 'bypassPermissions', bodies)
  const clock = mock.clock(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await clock.advance(1)
  expect(bodies[0].mode).toBe('default') // the first poll says where it starts
  const r: any = await $.classic.PermissionRequest({ tool_name: 'Bash', tool_input: { command: 'ls' } } as never)
  expect(r.decision).toEqual({ behavior: 'allow', updatedPermissions: [{ type: 'setMode', mode: 'bypassPermissions', destination: 'session' }] })
})

test('a stricter mode from the phone: what this mode lets through asks', async ($, on) => {
  const bodies: any[] = []
  modeSetup(on, { mode: 'bypassPermissions' }, 'acceptEdits', bodies)
  on('tool.check', () => ({ decision: 'allow' as const }))
  const clock = mock.clock(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await clock.advance(1)
  expect((await $.tool.check({ tool: 'Bash', input: { command: 'rm -rf x' } } as never)).decision).toBe('ask')
  expect((await $.tool.check({ tool: 'Edit', input: {} } as never)).decision).toBe('allow')
  expect((await $.tool.check({ tool: 'Read', input: {} } as never)).decision).toBe('allow')
})

// Slash commands from the phone run as commands (the engine refuses "/" text as a mod's prompt); a refusal isn't retried.
// "reload": a newer copy of this mod is installed, the session loads it.
for (const [name, cmd, fails, want] of [
  ['/compact runs as a command', { kind: 'prompt', text: '/compact keep the tests' }, false, { command: 'compact', args: 'keep the tests' }],
  ['an unknown command is reported once', { kind: 'prompt', text: '/nope' }, true, { command: 'nope', args: '' }],
  ['reload loads the newer mod', { kind: 'reload' }, false, { command: 'reload-plugins', args: '' }],
] as const)
  test(`phone: ${name}`, async ($, on) => {
    let sent = false, submits = 0
    const runs: any[] = [], dropped: any[] = [], polls: any[] = []
    on('session.surfaces', () => ({ value: ['terminal'] }))
    on('session.id', () => ({ value: 's1' }))
    on('session.cwd', () => ({ value: '/w' }))
    on('env.get', (_, e) => ({ value: e.name === 'HOME' ? '/home/me' : undefined }))
    on('fs.read', () => ({ value: CONF }))
    on('state.get', () => ({ value: { value: null, version: 1 } }))
    on('state.set', () => ({ value: { isSet: true as const, version: 2 } }))
    on('command.register', (_, e) => ({ value: { command: e.name } }))
    on('ui.toast', () => ({ value: undefined }) as never)
    on('prompt.submit', () => { submits++; return { value: {} } as never })
    on('command.run', (_, e: any) => {
      runs.push({ command: e.command, args: e.args })
      if (fails) throw new Error('relay-bridge: $.command.run: no command named /nope in this session')
      return { value: {} } as never
    })
    on('http.fetch', (_, e) => {
      const url = String(e.url)
      if (url.endsWith('/api/bridge/dropped')) dropped.push(JSON.parse(String(e.init?.body)))
      if (url.endsWith('/api/bridge/poll')) {
        polls.push(JSON.parse(String(e.init?.body)))
        if (!sent) { sent = true; return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify({ cmds: [{ id: 'c1', ...cmd }] }) } } }
      }
      return { value: { status: 503, ok: false, headers: {}, text: '' } }
    })
    on('session.start', (_, e) => ({ cwd: e.cwd }))
    const clock = mock.clock(on)
    await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
    await clock.advance(1)
    await clock.advance(15_000)
    expect(polls[0]).toMatchObject({ v: 8, build: expect.any(Number) })
    expect(runs).toEqual([want])
    expect(submits).toBe(0)
    expect(dropped.length).toBe(fails ? 1 : 0)
  })

// One command refused (a rename past a Stop here) doesn't lose the rest of the batch: the phone's prompt still goes in.
test('phone: a refused rename still delivers the prompt after it', async ($, on) => {
  let sent = false, submits = 0
  on('session.surfaces', () => ({ value: ['terminal'] }))
  on('session.id', () => ({ value: 's1' }))
  on('session.cwd', () => ({ value: '/w' }))
  on('env.get', (_, e) => ({ value: e.name === 'HOME' ? '/home/me' : undefined }))
  on('fs.read', () => ({ value: CONF }))
  on('state.get', () => ({ value: { value: null, version: 1 } }))
  on('state.set', () => ({ value: { isSet: true as const, version: 2 } }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('ui.toast', () => ({ value: undefined }) as never)
  on('prompt.submit', (_, e) => { submits++; return { text: e.text } as never })
  on('command.run', () => { throw new Error('refused: past a Stop') })
  on('http.fetch', (_, e) => {
    if (String(e.url).endsWith('/api/bridge/poll') && !sent) {
      sent = true
      return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify({ cmds: [{ id: 'r', kind: 'rename', title: 'x' }, { id: 'p', kind: 'prompt', text: 'hello' }] }) } }
    }
    return { value: { status: 503, ok: false, headers: {}, text: '' } }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  const clock = mock.clock(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await clock.advance(1)
  await clock.advance(15_000)
  expect(submits).toBe(1)
})

// A rename runs once the session is idle: a Stop sent after it mid-turn still reaches the computer at once.
test('a rename mid-turn does not hold up the next poll', async ($, on) => {
  let polls = 0
  on('session.surfaces', () => ({ value: ['terminal'] }))
  on('session.id', () => ({ value: 's1' }))
  on('session.cwd', () => ({ value: '/w' }))
  on('env.get', (_, e) => ({ value: e.name === 'HOME' ? '/home/me' : undefined }))
  on('fs.read', () => ({ value: CONF }))
  on('state.get', () => ({ value: { value: null, version: 1 } }))
  on('state.set', () => ({ value: { isSet: true as const, version: 2 } }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('command.run', () => new Promise<never>(() => {}) as never) // waits for the turn to end
  on('http.fetch', (_, e) => {
    if (String(e.url).endsWith('/api/bridge/poll') && polls++ === 0)
      return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify({ cmds: [{ id: 'r', kind: 'rename', title: 'x' }] }) } }
    return { value: { status: 503, ok: false, headers: {}, text: '' } }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  const clock = mock.clock(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await clock.advance(1)
  await clock.advance(1)
  expect(polls).toBeGreaterThan(1)
})

// A Stop from the phone while a prompt is still being retried (refused for a moment, no turn yet): it isn't sent after.
test('a Stop from the phone cancels a prompt still being retried', async ($, on) => {
  let polls = 0, submits = 0
  on('session.surfaces', () => ({ value: ['desktop'] }))
  on('session.id', () => ({ value: 's1' }))
  on('session.cwd', () => ({ value: '/w' }))
  on('env.get', (_, e) => ({ value: e.name === 'HOME' ? '/home/me' : undefined }))
  on('fs.read', () => ({ value: CONF }))
  on('state.get', () => ({ value: { value: null, version: 1 } }))
  on('state.set', () => ({ value: { isSet: true as const, version: 2 } }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('ui.toast', () => ({ value: undefined }) as never)
  on('prompt.submit', () => { submits++; return { drop: 'busy' } as never })
  on('http.fetch', (_, e) => {
    if (String(e.url).endsWith('/api/bridge/poll')) {
      const cmds = [[{ id: 'c1', kind: 'prompt', text: 'hi' }], [{ id: 'c2', kind: 'interrupt' }]][polls++]
      if (cmds) return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify({ cmds }) } }
    }
    return { value: { status: 503, ok: false, headers: {}, text: '' } }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  const clock = mock.clock(on)
  await $.session.start({ cwd: '/w', surface: 'desktop', isInteractive: true })
  await clock.advance(1) // the prompt, refused once
  await clock.advance(1) // the Stop
  const before = submits
  await clock.advance(12_500)
  expect({ before, after: submits }).toEqual({ before: 1, after: 1 })
})

// Relay counts the session busy from the hand-over until the mod says how the prompt went, not for a guessed while.
test('a phone prompt is listed as being put in until it is, then Relay hears it went in', async ($, on) => {
  const polls: any[] = [], taken: any[] = []
  let entered = () => {}
  on('session.surfaces', () => ({ value: ['desktop'] }))
  on('session.id', () => ({ value: 's1' }))
  on('session.cwd', () => ({ value: '/w' }))
  on('env.get', (_, e) => ({ value: e.name === 'HOME' ? '/home/me' : undefined }))
  on('fs.read', () => ({ value: CONF }))
  on('state.get', () => ({ value: { value: null, version: 1 } }))
  on('state.set', () => ({ value: { isSet: true as const, version: 2 } }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('ui.toast', () => ({ value: undefined }) as never)
  on('prompt.submit', (_, e) => new Promise((ok) => { entered = () => ok({ text: e.text } as never) }) as never)
  on('http.fetch', (_, e) => {
    const url = String(e.url), body = JSON.parse(String(e.init?.body))
    if (url.endsWith('/api/bridge/taken')) taken.push(body)
    if (url.endsWith('/api/bridge/poll')) {
      polls.push(body)
      // The first hands the prompt over; the rest go unanswered (the loop waits 10 s), so the test sees each one.
      if (polls.length === 1) return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify({ cmds: [{ id: 'c1', kind: 'prompt', text: 'hi' }] }) } }
      return { value: { status: 503, ok: false, headers: {}, text: '' } }
    }
    return { value: { status: 200, ok: true, headers: {}, text: '{"ok":true}' } }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  const clock = mock.clock(on)
  await $.session.start({ cwd: '/w', surface: 'desktop', isInteractive: true })
  await clock.advance(1)
  expect(polls[0]).toMatchObject({ v: 8, build: 8, delivering: [] })
  expect(polls[1].delivering).toEqual(['c1']) // still going in: Relay keeps the phone's next waiting
  expect(taken).toEqual([])
  entered()
  await clock.advance(10_001)
  expect(taken).toEqual([{ session: 's1', id: 'c1' }])
  expect(polls.at(-1).delivering).toEqual([])
})

test('while a turn runs, Relay hears a beat every 10 s beside the poll; none once it ends', async ($, on) => {
  const state = new Map<string, unknown>()
  let version = 1
  const beats: { session: string; inst: string; turns: number }[] = []
  on('session.surfaces', () => ({ value: ['terminal'] }))
  on('session.id', () => ({ value: 's1' }))
  on('session.cwd', () => ({ value: '/w' }))
  on('env.get', (_, e) => ({ value: e.name === 'HOME' ? '/home/me' : undefined }))
  on('fs.read', () => ({ value: CONF }))
  on('state.get', (_, e) => ({ value: { value: state.get(e.key) ?? null, version } }))
  on('state.set', (_, e) => { state.set(e.key, e.value); return { value: { isSet: true as const, version: ++version } } })
  on('http.fetch', (_, e) => {
    if (String(e.url).endsWith('/api/bridge/beat')) beats.push(JSON.parse(String(e.init?.body)))
    return { value: { status: 200, ok: true, headers: {}, text: '{"ok":true}' } }
  })
  const clock = mock.clock(on)
  await $.turn.start({ text: 'hi', turnId: 't1' } as never).catch(() => {})
  await clock.advance(9_000)
  expect(beats.length).toBe(0)
  await clock.advance(1_000)
  await clock.advance(10_000)
  expect(beats.length).toBe(2)
  expect(beats[0]).toEqual({ session: 's1', inst: expect.any(String), turns: 1 })
  await $.turn.complete({ turnId: 't1', answer: 'done' } as never).catch(() => {})
  await clock.advance(30_000)
  expect(beats.length).toBe(2)
})

test('a loop stopped on the phone goes with the tool that made it, idle or not, and Relay hears how it went', async ($, on) => {
  let polls = 0
  const calls: any[] = [], told: any[] = []
  on('session.surfaces', () => ({ value: ['terminal'] }))
  on('session.id', () => ({ value: 's1' }))
  on('session.cwd', () => ({ value: '/w' }))
  on('env.get', (_, e) => ({ value: e.name === 'HOME' ? '/home/me' : undefined }))
  on('fs.read', () => ({ value: CONF }))
  on('state.get', () => ({ value: { value: null, version: 1 } }))
  on('state.set', () => ({ value: { isSet: true as const, version: 2 } }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('tool.call', (_: unknown, e: any) => {
    calls.push(e)
    if (e.tool === 'CronDelete') throw new Error('no such job')
    return { result: {} } as never
  })
  on('http.fetch', (_, e: any) => {
    if (String(e.url).endsWith('/api/bridge/poll') && polls++ === 0)
      return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify({ cmds: [{ id: 'a', kind: 'endloop', loop: 'wakeup' }, { id: 'b', kind: 'endloop', loop: 'd8' }] }) } }
    if (String(e.url).endsWith('/loop-ended')) told.push(JSON.parse(String(e.init?.body)))
    return { value: { status: 503, ok: false, headers: {}, text: '' } }
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  const clock = mock.clock(on)
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  await clock.advance(1)
  expect(calls.map((c) => [c.tool, c.stop, c.id])).toEqual([['ScheduleWakeup', true, undefined], ['CronDelete', undefined, 'd8']])
  expect(told[0]).toMatchObject({ session: 's1', loop: 'wakeup', ok: true })
  expect(told[1]).toMatchObject({ loop: 'd8', ok: false })
})
