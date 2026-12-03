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
  on('session.surfaces', () => ({ value: shown }))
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
