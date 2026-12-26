// Turns, against a stand-in for `codex app-server` on Relay's socket: stopping, mode changes, restarts, /compact.
import { test, after, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { WebSocketServer, type WebSocket } from 'ws';

process.env.RELAY_DATA = mkdtempSync(join(tmpdir(), 'relay-turns-'));
process.env.CODEX_BIN = 'false';
const codex = await import('./codex.ts');
const { applySettings, answerApproval, RANK } = await import('./runner.ts');
const { sessions, events } = await import('./db.ts');
const skip = process.platform === 'win32' && 'a unix socket';

type Turn = { id: string; status: string; items: any[]; completedAt?: number };
type FakeThread = { id: string; sessionId: string; parentThreadId: string | null; turns: Turn[]; terminals: { itemId: string; processId: string }[]; settings?: any; asking?: string };
/** Behaves as Codex 0.179 did when tried: a turn can't be stopped before it began, an interrupt leaves commands and sub-agents running. */
class Fake {
  threads = new Map<string, FakeThread>();
  calls: { method: string; params: any }[] = [];
  sock?: WebSocket; draining = false; startDelay = 5; stubborn = false; replay: any[] = [];
  http = createServer(); wss = new WebSocketServer({ server: this.http });
  constructor() {
    this.wss.on('connection', (ws) => { ws.on('message', (d) => {
      const m = JSON.parse(String(d));
      if (m.method === 'initialize') this.sock = ws; // not one that only looks whether Codex is there
      if (m.id === undefined || !m.method) return;
      this.calls.push(m);
      try { ws.send(JSON.stringify({ id: m.id, result: this.handle(m.method, m.params ?? {}) })); }
      catch (e) { ws.send(JSON.stringify({ id: m.id, error: { code: -32600, message: (e as Error).message, data: (e as any).data } })); }
      if (m.method === 'thread/resume') for (const r of this.replay.splice(0)) ws.send(JSON.stringify(r));
    }); });
  }
  listen = () => new Promise<void>((r) => this.http.listen(codex.SOCKET, r));
  close = () => new Promise<void>((r) => { this.wss.clients.forEach((c) => c.terminate()); this.wss.close(); this.http.close(() => r()); });
  say(method: string, params: any) { this.sock!.send(JSON.stringify({ method, params })); }
  thread(id: string, parentThreadId: string | null = null, sessionId = id) {
    const t: FakeThread = { id, sessionId, parentThreadId, turns: [], terminals: [] };
    this.threads.set(id, t);
    return t;
  }
  running = (t: FakeThread) => t.turns.find((x) => x.status === 'inProgress');
  end(t: FakeThread, status = 'completed') {
    const turn = this.running(t)!;
    turn.status = status; turn.completedAt = Math.floor(Date.now() / 1000);
    this.say('turn/completed', { threadId: t.id, turn });
  }
  ask(t: FakeThread, itemId: string) { this.sock!.send(JSON.stringify({ id: `ask-${itemId}`, method: 'item/commandExecution/requestApproval', params: { threadId: t.id, itemId, command: 'x' } })); t.asking = `ask-${itemId}`; }
  command(t: FakeThread, id: string) {
    const item = { id, type: 'commandExecution', command: 'sleep 99', status: 'inProgress', processId: `p-${id}` }, turn = this.running(t)!;
    turn.items.push(item); t.terminals.push({ itemId: id, processId: item.processId });
    this.say('item/started', { threadId: t.id, turnId: turn.id, item });
  }
  limits: any = {}; // account/rateLimits/read
  handle(method: string, p: any): any {
    const t = this.threads.get(p.threadId);
    if (this.draining && /^(turn\/(start|steer)|thread\/(resume|start))$/.test(method)) throw Object.assign(new Error('Server is draining; retry after reconnecting'), { data: { reason: 'serverShuttingDown' } });
    switch (method) {
      case 'model/list': return { data: [{ id: 'gpt-5', displayName: 'x', description: '', defaultReasoningEffort: 'medium', supportedReasoningEfforts: [] }] };
      case 'account/rateLimits/read': return this.limits;
      case 'thread/loaded/list': return { data: [...this.threads.keys()], nextCursor: null };
      case 'thread/read': return { thread: { id: t!.id, sessionId: t!.sessionId, parentThreadId: t!.parentThreadId, status: { type: this.running(t!) ? 'active' : 'idle' } } };
      case 'thread/resume': return { thread: { id: t!.id, status: { type: this.running(t!) ? 'active' : 'idle' } }, sandbox: t!.settings?.sandboxPolicy, approvalPolicy: t!.settings?.approvalPolicy, approvalsReviewer: t!.settings?.approvalsReviewer };
      case 'thread/turns/list': return { data: t!.turns.slice(-1), nextCursor: null };
      case 'thread/compact/start': case 'turn/start': {
        const turn: Turn = { id: randomUUID(), status: 'pending', items: [] };
        t!.turns.push(turn);
        setTimeout(() => { turn.status = 'inProgress'; this.say('turn/started', { threadId: t!.id, turn: { id: turn.id } }); }, this.startDelay);
        return { turn: { id: turn.id } };
      }
      case 'turn/steer': if (this.running(t!)?.id !== p.expectedTurnId) throw new Error('no active turn to steer'); return {};
      case 'turn/interrupt': {
        const turn = this.running(t!);
        if (!turn || (p.turnId && turn.id !== p.turnId)) throw new Error('no active turn to interrupt');
        if (!this.stubborn && t!.asking) this.say('serverRequest/resolved', { threadId: t!.id, requestId: t!.asking });
        if (!this.stubborn) this.end(t!, 'interrupted');
        return {};
      }
      case 'thread/backgroundTerminals/list': return { data: [...t!.terminals], nextCursor: null };
      case 'thread/backgroundTerminals/terminate': {
        const x = t!.terminals.find((c) => c.processId === p.processId)!;
        t!.terminals.splice(t!.terminals.indexOf(x), 1);
        this.say('item/completed', { threadId: t!.id, turnId: '', item: { id: x.itemId, type: 'commandExecution', command: 'sleep 99', status: 'failed', exitCode: -1 } });
        return { terminated: true };
      }
      default: return {};
    }
  }
}
let fake = new Fake();
if (!skip) await fake.listen();
after(async () => { await codex.quit(); await fake.close().catch(() => {}); });

function session(permission_mode = 'bypassPermissions') {
  const id = randomUUID(), threadId = randomUUID();
  sessions.create({ id, cwd: tmpdir(), title: 't', agent: 'codex', model: 'gpt-5', permission_mode, effort: null, compact_window: null });
  sessions.update(id, { sdk_session_id: threadId, status: 'running' });
  return { id, thread: fake.thread(threadId) };
}
async function until(what: string, f: () => unknown, ms = 5000) {
  for (const end = Date.now() + ms; !f(); await sleep(5)) if (Date.now() > end) assert.fail(`timed out: ${what}`);
}
const data = (id: string, type: string) => events.after(id, 0).filter((e) => e.type === type).map((e) => e.data as any);
const said = (id: string) => [...data(id, 'relay_error').map((d) => d.message), ...data(id, 'user').map((d) => d.message.content).filter((c) => typeof c === 'string')].join('\n');
const starts = (t: FakeThread) => fake.calls.filter((c) => c.method === 'turn/start' && c.params.threadId === t.id).map((c) => c.params);
const setMode = async (id: string, permission_mode: string) => { sessions.update(id, { permission_mode }); await applySettings(id, { permission_mode }); };
const it = (name: string, fn: (t: TestContext) => Promise<void> | void) => test(name, { skip, timeout: 20_000 }, fn);

it('which mode changes stop a running turn: every pair', () => {
  const modes = ['plan', 'default', 'acceptEdits', 'auto', 'bypassPermissions'];
  assert.deepEqual(Object.keys(RANK), modes);
  const stops = Object.fromEntries(modes.map((from) => [from, modes.filter((to) => codex.stricter(from, to))]));
  assert.deepEqual(stops, {
    plan: [], default: ['plan'], acceptEdits: ['plan', 'default'],
    auto: ['plan', 'default', 'acceptEdits'], // its reviewer answers what the others ask the user
    bypassPermissions: ['plan', 'default', 'acceptEdits', 'auto'],
  });
});

it('a stricter mode stops the turn, its command and its sub-agents, before the chat shows it', async () => {
  const { id, thread } = session(), other = session();
  await codex.send(id, 'go', []); await codex.send(other.id, 'go', []);
  const kid = fake.thread(randomUUID(), thread.id, thread.id);
  kid.turns.push({ id: 'k', status: 'inProgress', items: [] });
  fake.say('item/completed', { threadId: thread.id, item: { id: 'a1', type: 'subAgentActivity', kind: 'started', agentThreadId: kid.id, agentPath: '/root/x' } });
  fake.command(thread, 'c1'); fake.command(kid, 'c2'); fake.command(other.thread, 'c3');
  fake.ask(kid, 'c2');
  await until('the sub-agent asks', () => data(id, 'relay_approval').length);
  await setMode(id, 'plan');
  await until('its command\'s end', () => data(id, 'user').some((d) => d.message.content[0]?.tool_use_id === 'c2'));
  assert.equal(data(id, 'relay_approval_result')[0]?.decision, 'cancelled');
  assert.deepEqual(data(id, 'user').find((d) => d.message.content[0]?.tool_use_id === 'a1')?.message.content[0].is_error, true, 'its Agent row ended');
  assert.equal(data(id, 'assistant').filter((d) => d.message.content[0].id === 'c2').length, 1, 'no second row');
  assert.deepEqual([fake.running(thread), fake.running(kid), thread.terminals, kid.terminals], [undefined, undefined, [], []]);
  assert.ok(fake.running(other.thread) && other.thread.terminals.length, 'another session goes on');
  const types = events.after(id, 0).map((e) => e.type);
  assert.ok(types.lastIndexOf('result') < types.lastIndexOf('relay_settings'));
  assert.match(said(id), /looser mode/);
  await codex.send(id, 'next', []);
  assert.deepEqual(starts(thread).map((p) => p.sandboxPolicy.type), ['dangerFullAccess', 'readOnly']);
});

it('a stricter mode picked before the turn has begun stops it as it begins', async () => {
  const { id, thread } = session();
  fake.startDelay = 80;
  const sent = codex.send(id, 'go', []);
  await until('turn asked for', () => starts(thread).length);
  await setMode(id, 'default');
  fake.startDelay = 5;
  await sent;
  await until('stopped', () => thread.turns[0].status === 'interrupted');
});

it('a turn that will not stop is told to the user, and no message joins it', async () => {
  const { id, thread } = session();
  await codex.send(id, 'go', []);
  fake.stubborn = true;
  try { await setMode(id, 'plan'); } finally { fake.stubborn = false; }
  assert.match(said(id), /didn't stop/);
  await codex.send(id, 'next', []); // stops it now
  assert.equal(fake.calls.filter((c) => c.method === 'turn/steer' && c.params.threadId === thread.id).length, 0);
  assert.equal(starts(thread).at(-1)!.sandboxPolicy.type, 'readOnly');
});

it('a looser mode waits for the next message, which starts a new turn; a sub-session report does not', async () => {
  const { id, thread } = session('plan');
  await codex.send(id, 'go', []);
  await setMode(id, 'acceptEdits');
  assert.ok(fake.running(thread));
  await codex.send(id, 'report', [], undefined, false);
  assert.equal(starts(thread).length, 1);
  await codex.send(id, 'do it', []);
  assert.deepEqual(starts(thread).map((p) => p.sandboxPolicy.type), ['readOnly', 'workspaceWrite']);
});

it('Stop ends the turn\'s own command, whose result lands on its row; one from an earlier turn stays', async () => {
  const { id, thread } = session();
  await codex.send(id, 'start a dev server', []);
  fake.command(thread, 'dev'); fake.end(thread);
  await until('first turn over', () => data(id, 'result').length === 1);
  await codex.send(id, 'go', []);
  fake.command(thread, 'c1');
  await until('row', () => data(id, 'assistant').length === 2);
  await codex.interrupt(id);
  assert.deepEqual(thread.terminals.map((c) => c.itemId), ['dev']);
  await until('its result', () => data(id, 'user').length);
  assert.equal(data(id, 'user')[0].message.content[0].tool_use_id, 'c1');
  assert.equal(data(id, 'assistant').length, 2, 'no second row');
});

it('Stop right after sending still stops: before the turn is asked for, and before it has begun', async () => {
  const a = session(), b = session();
  const early = codex.send(a.id, 'go', []);
  await codex.interrupt(a.id);
  await early;
  assert.equal(starts(a.thread).length, 0);
  assert.equal(sessions.get(a.id)!.status, 'idle');
  fake.startDelay = 80;
  const sent = codex.send(b.id, 'go', []);
  await until('turn asked for', () => starts(b.thread).length);
  await codex.interrupt(b.id);
  await sent;
  fake.startDelay = 5;
  await until('stopped', () => b.thread.turns[0].status === 'interrupted');
});

it('Model default names the model\'s own effort', async () => {
  const { id, thread } = session();
  sessions.update(id, { effort: 'high' });
  await codex.send(id, 'a', []); fake.end(thread);
  await until('over', () => data(id, 'result').length);
  sessions.update(id, { effort: null });
  await codex.send(id, 'b', []);
  assert.deepEqual(starts(thread).map((p) => [p.effort, p.collaborationMode.settings.reasoning_effort]), [['high', 'high'], ['medium', 'medium']]);
});

it('/compact during a turn runs when it ends', async () => {
  const { id, thread } = session();
  const compacts = () => fake.calls.filter((c) => c.method === 'thread/compact/start' && c.params.threadId === thread.id).length;
  await codex.send(id, 'go', []);
  await codex.send(id, '/compact', []);
  assert.equal(compacts(), 0);
  assert.equal(fake.calls.filter((c) => c.method === 'turn/steer' && c.params.threadId === thread.id).length, 0);
  assert.match(said(id), /compacts the conversation when this turn ends/);
  fake.end(thread);
  await until('compacting', () => compacts() === 1);
});

it('retries show once, warnings once per chat', async () => {
  const { id, thread } = session();
  await codex.send(id, 'go', []);
  for (let i = 1; i < 5; i++) codex.onNotify('error', { threadId: thread.id, willRetry: true, error: { message: `Reconnecting... ${i}/4` } });
  for (let i = 0; i < 2; i++) codex.onNotify('mcpServer/startupStatus/updated', { threadId: thread.id, name: 'gh', status: 'failed', error: 'no such file' });
  codex.onNotify('model/rerouted', { threadId: thread.id, fromModel: 'a', toModel: 'b' });
  codex.onNotify('warning', { threadId: 'a sub-agent', message: 'x' });
  assert.equal(data(id, 'relay_error').length, 0);
  const lines = said(id).split('\n');
  assert.equal(lines.length, 3, said(id));
  assert.match(lines[0], /keeps trying/); assert.match(lines[1], /MCP server gh.*no such file/); assert.match(lines[2], /with b instead of a/);
});

it('"Codex stopped" repeats what it said, not a line of its log', () => {
  assert.equal(codex.lastWords('\x1b[2m2026-12-26T06:00:00.1Z\x1b[0m \x1b[31mERROR\x1b[0m codex_core: old\n'), '');
  assert.equal(codex.lastWords("thread 'main' panicked\n2026-12-26T06:00:00.1Z  WARN x: y\n"), "thread 'main' panicked");
});

it('a message to a Codex that is shutting down waits for the next one', async () => {
  const { id, thread } = session();
  await codex.send(id, 'go', []);
  fake.draining = true;
  const sent = codex.send(id, 'and this', [], 'its-id');
  await until('refused', () => fake.calls.some((c) => c.method === 'turn/steer' && c.params.threadId === thread.id));
  fake.end(thread);
  await until('turn over', () => data(id, 'result').length === 1);
  const threads = fake.threads;
  await fake.close();
  fake = new Fake(); fake.threads = threads;
  await fake.listen();
  await sent;
  assert.deepEqual(starts(thread).map((p) => [p.input[0].text, p.clientUserMessageId]), [['and this', 'its-id']]);
  assert.equal(said(id), '');
});

it('only Relay went away: the turn is followed on, with what it said meanwhile and its approval', async () => {
  const { id, thread } = session('acceptEdits');
  sessions.update(id, { status: 'idle' });
  const settings = { sandboxPolicy: { type: 'workspaceWrite' }, approvalPolicy: 'on-request', approvalsReviewer: 'user' };
  thread.settings = settings;
  thread.turns.push({ id: 'u', status: 'inProgress', items: [{ id: 'm', type: 'agentMessage', text: 'looking' }, { id: 'c', type: 'commandExecution', command: 'x', status: 'inProgress' }] });
  fake.replay = [{ id: 7, method: 'item/commandExecution/requestApproval', params: { threadId: thread.id, command: 'x' } }];
  assert.equal(await codex.pickUp(id), true);
  assert.equal(sessions.get(id)!.status, 'running');
  assert.deepEqual(data(id, 'assistant').map((d) => d.message.content[0].text ?? d.message.content[0].name), ['looking', 'Bash']);
  assert.ok(answerApproval(id, data(id, 'relay_approval')[0].id, { decision: 'allow' }));
  await codex.interrupt(id);
  assert.equal(thread.turns[0].status, 'interrupted');

  // Picked up under a mode made stricter meanwhile: stopped.
  const b = session('plan');
  b.thread.settings = settings;
  b.thread.turns.push({ id: 'v', status: 'inProgress', items: [] });
  await codex.pickUp(b.id);
  assert.equal(b.thread.turns[0].status, 'interrupted');

  // Finished meanwhile: its answer is told. Cut off, or an older turn: not.
  const c = session(), now = Math.floor(Date.now() / 1000);
  c.thread.turns.push({ id: 'w', status: 'completed', completedAt: now + 1, items: [{ id: 'm', type: 'agentMessage', text: 'done' }] });
  assert.equal(await codex.pickUp(c.id), true);
  assert.equal(data(c.id, 'result')[0].result, 'done');
  for (const turn of [{ status: 'interrupted', completedAt: now + 1 }, { status: 'completed', completedAt: now - 60 }]) {
    const d = session();
    d.thread.turns.push({ id: 'z', items: [], ...turn });
    assert.equal(await codex.pickUp(d.id), false);
  }
});

it('a turn stopped by the plan limit offers to continue when the used-up window resets, and only then', async () => {
  const soon = Math.floor(Date.now() / 1000) + 3600, fail = (codexErrorInfo: string) => ({ message: "You've hit your usage limit.", codexErrorInfo });
  const run = async (codexErrorInfo: string, primary: number, secondary: number) => {
    const { id, thread } = session();
    fake.limits = { rateLimits: { primary: { usedPercent: primary, resetsAt: soon }, secondary: { usedPercent: secondary, resetsAt: soon + 9000 } } };
    await codex.send(id, 'go', []);
    await until('running', () => fake.running(thread));
    Object.assign(fake.running(thread)!, { error: fail(codexErrorInfo) });
    fake.end(thread, 'failed');
    await until('ended', () => data(id, 'result').length);
    await sleep(50);
    return data(id, 'relay_limit');
  };
  assert.deepEqual(await run('usageLimitExceeded', 100, 40), [{ resetsAt: soon * 1000 }]);
  assert.deepEqual(await run('usageLimitExceeded', 100, 100), [{ resetsAt: (soon + 9000) * 1000 }]);
  assert.deepEqual(await run('usageLimitExceeded', 60, 40), [], 'out of credits: no reset helps');
  assert.deepEqual(await run('serverOverloaded', 100, 40), []);
});

it('stopped along with Codex: turns are cut short, and stay marked running for the next Relay to tell', async () => {
  const { id, thread } = session();
  await codex.send(id, 'go', []);
  await codex.quit();
  await sleep(50);
  assert.equal(thread.turns[0].status, 'interrupted');
  assert.equal(sessions.get(id)!.status, 'running');
  assert.equal(data(id, 'result').length, 0);
});
