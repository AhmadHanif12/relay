// Turns, against a stand-in for `codex app-server` on Relay's socket: stopping, mode changes, restarts, /compact.
import { test, after, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { WebSocketServer, type WebSocket } from 'ws';

process.env.RELAY_DATA = mkdtempSync(join(tmpdir(), 'relay-turns-'));
process.env.CODEX_BIN = 'false';
const codex = await import('./codex.ts');
const { applySettings, answerApproval, resumeCutOff, sendPrompt, interrupt, btw, emit, noteForAgent, subscribeNotices, RANK, bgTasks, stopTask, stopLostTasks } = await import('./runner.ts');
const { sessions, events, db } = await import('./db.ts');
const limit = await import('./limit.ts');
const loops = await import('./loops.ts');
const { promptsOf } = await import('./rewind.ts');
const { clear } = await import('./clear.ts');
const { tasksOf } = await import('./tasks.ts');
const { busySessions } = await import('./drain.ts');
const skip = process.platform === 'win32' && 'a unix socket';

type Turn = { id: string; shown?: string; status: string; items: any[]; completedAt?: number };
type FakeThread = { goal?: { objective: string; status: string }; id: string; sessionId: string; parentThreadId: string | null; turns: Turn[]; terminals: { itemId: string; processId: string; command?: string }[]; settings?: any; asking?: string };
/** Behaves as Codex 0.179 did when tried: a turn can't be stopped before it began, an interrupt leaves commands and sub-agents running. */
class Fake {
  threads = new Map<string, FakeThread>();
  calls: { method: string; params: any }[] = [];
  sock?: WebSocket; draining = false; startDelay = 5; stubborn = false; replay: any[] = []; samples: (string | null)[] = [];
  http = createServer(); wss = new WebSocketServer({ server: this.http });
  constructor() {
    this.wss.on('connection', (ws) => { ws.on('message', (d) => {
      const m = JSON.parse(String(d));
      if (m.method === 'initialize') this.sock = ws; // not one that only looks whether Codex is there
      if (m.id === undefined || !m.method) return;
      this.calls.push(m);
      try { ws.send(JSON.stringify({ id: m.id, result: this.handle(m.method, m.params ?? {}) })); }
      catch (e) { ws.send(JSON.stringify({ id: m.id, error: { code: -32600, message: (e as Error).message, data: (e as any).data } })); }
      if (m.method === 'thread/resume') for (const r of this.replay.filter((x) => x.params.threadId === m.params.threadId)) { this.replay.splice(this.replay.indexOf(r), 1); ws.send(JSON.stringify(r)); }
      if (m.method === 'thread/resume') this.resumed?.(this.threads.get(m.params.threadId)!);
    }); });
  }
  resumed?: (t: FakeThread) => void; // just after a resume was answered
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
    this.say('turn/completed', { threadId: t.id, turn: { ...turn, id: turn.shown ?? turn.id } });
    this.goalTurn(t);
  }
  goalSays(t: FakeThread) { this.say('thread/goal/updated', { threadId: t.id, turnId: null, goal: t.goal }); }
  goalTurn(t: FakeThread) {
    if (t.goal?.status !== 'active' || this.running(t)) return;
    const turn: Turn = { id: randomUUID(), status: 'inProgress', items: [] };
    t.turns.push(turn);
    this.say('turn/started', { threadId: t.id, turn: { id: turn.id } });
  }
  ask(t: FakeThread, itemId: string) { this.sock!.send(JSON.stringify({ id: `ask-${itemId}`, method: 'item/commandExecution/requestApproval', params: { threadId: t.id, itemId, command: 'x' } })); t.asking = `ask-${itemId}`; }
  command(t: FakeThread, id: string) {
    const item = { id, type: 'commandExecution', command: 'sleep 99', status: 'inProgress', processId: `p-${id}` }, turn = this.running(t)!;
    turn.items.push(item); t.terminals.push({ itemId: id, processId: item.processId, command: item.command });
    this.say('item/started', { threadId: t.id, turnId: turn.shown ?? turn.id, item });
  }
  limits: any = {}; // account/rateLimits/read
  handle(method: string, p: any): any {
    const t = this.threads.get(p.threadId);
    if (this.draining && /^(turn\/(start|steer)|thread\/(resume|start))$/.test(method)) throw Object.assign(new Error('Server is draining; retry after reconnecting'), { data: { reason: 'serverShuttingDown' } });
    switch (method) {
      case 'model/list': return { data: [{ id: 'gpt-5', displayName: 'x', description: '', defaultReasoningEffort: 'medium', supportedReasoningEfforts: [], serviceTiers: [{ id: 'priority', name: 'Fast', description: '2x speed.' }] }, { id: 'gpt-5-mini', displayName: 'y', description: '', supportedReasoningEfforts: [] }] };
      case 'account/rateLimits/read': return this.limits;
      case 'thread/start': return { thread: { id: this.thread(randomUUID()).id } };
      case 'thread/loaded/list': return { data: [...this.threads.keys()], nextCursor: null };
      case 'thread/read': return { thread: { id: t!.id, sessionId: t!.sessionId, parentThreadId: t!.parentThreadId, status: { type: this.running(t!) ? 'active' : 'idle' } } };
      case 'thread/resume': if (p.config) t!.terminals = []; return { thread: { id: t!.id, status: { type: this.running(t!) ? 'active' : 'idle' } }, sandbox: t!.settings?.sandboxPolicy, approvalPolicy: t!.settings?.approvalPolicy, approvalsReviewer: t!.settings?.approvalsReviewer };
      case 'thread/turns/list': return { data: t!.turns.slice(-p.limit).reverse(), nextCursor: null };
      case 'thread/compact/start': case 'turn/start': {
        const turn: Turn = { id: randomUUID(), status: 'pending', items: p.input ? [{ id: randomUUID(), type: 'userMessage', clientId: p.clientUserMessageId }] : [] };
        t!.turns.push(turn);
        setTimeout(() => { turn.status = 'inProgress'; this.say('turn/started', { threadId: t!.id, turn: { id: turn.id } }); }, this.startDelay);
        return { turn: { id: turn.id } };
      }
      // A review runs under one id (turn/started, interrupt) and is told of under another: its items' and its end's.
      case 'review/start': {
        const shown = randomUUID(), turn: Turn = { id: randomUUID(), shown, status: 'inProgress', items: [] };
        t!.turns.push(turn);
        const item = (x: any) => this.say('item/completed', { threadId: t!.id, turnId: shown, item: x });
        setTimeout(() => {
          this.say('item/started', { threadId: t!.id, turnId: shown, item: { id: 'e', type: 'enteredReviewMode', review: 'current changes' } });
          this.say('turn/started', { threadId: t!.id, turn: { id: turn.id, rootTurnId: shown } });
          item({ id: 'q', type: 'userMessage', clientId: null, content: [{ type: 'text', text: 'Review the current code changes' }] });
        }, this.startDelay);
        return { turn: { id: shown }, reviewThreadId: t!.id };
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
        const x = t!.terminals.find((c) => c.processId === p.processId);
        if (!x) return { terminated: false };
        t!.terminals.splice(t!.terminals.indexOf(x), 1);
        this.say('item/completed', { threadId: t!.id, turnId: '', item: { id: x.itemId, type: 'commandExecution', command: 'sleep 99', status: 'failed', exitCode: -1 } });
        return { terminated: true };
      }
      // A goal's turns follow each other by themselves, with no message in them; paused, the running one is the last.
      case 'thread/goal/set': {
        const had = t!.goal;
        t!.goal = { objective: p.objective ?? had?.objective, status: p.status };
        this.goalSays(t!);
        this.goalTurn(t!);
        return { goal: t!.goal };
      }
      case 'thread/goal/clear': t!.goal = undefined; this.say('thread/goal/cleared', { threadId: t!.id }); return { cleared: true };
      case 'thread/sample': {
        if (t!.turns.at(-1)?.id !== p.expectedTurnId) throw new Error('sample source turn must be the latest finished turn');
        const text = this.samples.shift(); if (text === undefined) throw new Error('usage limit'); return { text };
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

it('a thread set up in a terminal keeps its settings: only what is changed here goes along, and changes there show here', async () => {
  const { id, thread } = session('acceptEdits');
  await codex.loadThread(sessions.get(id)!);
  const there = { model: 'gpt-5', modelProvider: 'openai', effort: 'medium', serviceTier: null, approvalPolicy: 'never', approvalsReviewer: 'user', sandboxPolicy: { type: 'readOnly', networkAccess: false }, collaborationMode: { mode: 'default', settings: { developer_instructions: 'mine' } } };
  fake.say('thread/settings/updated', { threadId: thread.id, threadSettings: there });
  await until('the chat follows', () => sessions.get(id)!.permission_mode === 'default');
  await codex.send(id, 'a', []); fake.end(thread);
  await until('over', () => data(id, 'result').length);
  assert.deepEqual(Object.keys(starts(thread)[0]).sort(), ['clientUserMessageId', 'input', 'threadId']);
  sessions.update(id, { effort: 'high' }); await applySettings(id, { effort: 'high' });
  const set = () => fake.calls.filter((c) => c.method === 'thread/settings/update' && c.params.threadId === thread.id).map((c) => c.params);
  assert.deepEqual(set(), [{ threadId: thread.id, effort: 'high', collaborationMode: { mode: 'default', settings: { model: 'gpt-5', reasoning_effort: 'high', developer_instructions: 'mine' } } }]);
  await setMode(id, 'plan');
  assert.deepEqual([set()[1].sandboxPolicy.type, set()[1].approvalPolicy, set()[1].collaborationMode.mode], ['readOnly', 'on-request', 'plan']);
  const view = (over: object) => codex.viewOf({ ...there, ...over }, []).permission_mode, write = { type: 'workspaceWrite' };
  assert.deepEqual([view({}), view({ sandboxPolicy: write }), view({ sandboxPolicy: write, approvalPolicy: 'untrusted' }), view({ sandboxPolicy: write, approvalsReviewer: 'auto_review' }),
    view({ sandboxPolicy: { type: 'dangerFullAccess' }, approvalPolicy: 'on-request', collaborationMode: { mode: 'plan' } })], ['default', 'acceptEdits', 'default', 'auto', 'bypassPermissions']);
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

it('each turn says the speed: standard by name, and never one the model lacks', async () => {
  assert.deepEqual((await codex.modelList()).map((m) => m.tiers), [[{ id: 'priority', name: 'Fast', description: '2x speed. Uses your plan or credits faster' }], []]);
  const { id, thread } = session();
  const turn = async (p: { speed?: string | null; model?: string }) => {
    sessions.update(id, p);
    await codex.send(id, 'hi', []);
    fake.end(thread);
    await until('over', () => !fake.running(thread) && sessions.get(id)!.status === 'idle');
    return starts(thread).at(-1).serviceTier;
  };
  assert.equal(await turn({ model: 'gpt-5' }), null, 'off unless picked, whatever Codex kept or its config says');
  assert.equal(await turn({ speed: 'priority' }), 'priority');
  assert.equal(await turn({ model: 'gpt-5-mini' }), null);
  assert.equal(await turn({ model: 'gpt-5', speed: null }), null);
});

const reviews = (t: FakeThread) => fake.calls.filter((c) => c.method === 'review/start' && c.params.threadId === t.id).map((c) => c.params.target);

it('/review is Codex\'s own: its result is the answer, and Stop ends it with its command', async () => {
  const { id, thread } = session('plan');
  sessions.update(id, { effort: 'high' });
  await codex.send(id, '/review', []);
  assert.deepEqual(reviews(thread), [{ type: 'uncommittedChanges' }]);
  assert.equal(starts(thread).length, 0);
  const set = fake.calls.find((c) => c.method === 'thread/settings/update' && c.params.threadId === thread.id)!.params;
  assert.deepEqual([set.model, set.effort, set.sandboxPolicy.type], ['gpt-5', 'high', 'readOnly'], 'as the session is set now');
  const { shown } = fake.running(thread)!;
  fake.say('item/started', { threadId: thread.id, turnId: shown, item: { id: 'x', type: 'exitedReviewMode', review: 'fine' } });
  fake.say('item/completed', { threadId: thread.id, turnId: shown, item: { id: 'm', type: 'agentMessage', text: 'fine' } });
  fake.end(thread);
  await until('over', () => data(id, 'result').length);
  assert.equal(data(id, 'result')[0].result, 'fine');
  assert.equal(sessions.get(id)!.status, 'idle');
  assert.equal(data(id, 'relay_prompt').length, 0, 'not what Codex asks its reviewer');
  assert.match(said(id), /Review started: current changes/);

  await codex.send(id, '/review  is it\nfast?', []);
  assert.deepEqual(reviews(thread)[1], { type: 'custom', instructions: 'is it\nfast?' });
  assert.deepEqual((await codex.commands(tmpdir())).map((c) => [c.name, c.builtin]), [['compact', true], ['clear', true], ['review', true], ['goal', true]]);
  fake.command(thread, 'r1');
  await until('its command', () => data(id, 'assistant').some((d) => d.message.content[0].id === 'r1'));
  await codex.interrupt(id);
  assert.deepEqual([fake.running(thread), thread.terminals], [undefined, []]);
  assert.doesNotMatch(said(id), /didn't stop/);
});

it('/review names a branch or a commit when git knows it, else it is instructions', async () => {
  const { id, thread } = session(), cwd = mkdtempSync(join(tmpdir(), 'relay-review-'));
  const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=a', '-c', 'user.email=a@b', ...a], { cwd, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main'); writeFileSync(join(cwd, 'a'), 'a'); git('add', '.'); git('commit', '-qm', 'one'); git('branch', 'feat/x');
  const sha = git('rev-parse', 'HEAD');
  db.prepare('UPDATE sessions SET cwd = ? WHERE id = ?').run(cwd, id);
  for (const arg of ['feat/x', sha.slice(0, 8), 'security', '--all']) {
    await codex.send(id, `/review ${arg}`, []);
    await until('running', () => sessions.get(id)!.status === 'running');
    fake.end(thread);
    await until('over', () => sessions.get(id)!.status === 'idle');
  }
  assert.deepEqual(reviews(thread), [{ type: 'baseBranch', branch: 'feat/x' }, { type: 'commit', sha, title: null },
    { type: 'custom', instructions: 'security' }, { type: 'custom', instructions: '--all' }]);
});

it('/review during a turn waits for its end, as /compact does: one after the other, and Stop drops them', async () => {
  const { id, thread } = session();
  const compacts = () => fake.calls.filter((c) => c.method === 'thread/compact/start' && c.params.threadId === thread.id).length;
  await codex.send(id, 'go', []);
  for (const x of ['/compact', '/review', '/review']) await codex.send(id, x, []);
  assert.ok(fake.running(thread), 'not cut off');
  assert.match(said(id), /starts the review when this turn ends/);
  fake.end(thread);
  await until('compacting', () => compacts() === 1 && fake.running(thread));
  await until('the review waits again', () => said(id).match(/starts the review/g)!.length === 3);
  assert.equal(reviews(thread).length, 0);
  fake.end(thread);
  await until('reviewing', () => reviews(thread).length === 1);
  await until('begun', () => said(id).includes('Review started'));
  await codex.send(id, '/compact', []);
  await codex.interrupt(id);
  await until('stopped', () => sessions.get(id)!.status === 'idle');
  await sleep(50);
  assert.deepEqual([compacts(), reviews(thread).length], [1, 1]);
});

it('a restart does not run /review again', async () => {
  const { id, thread } = cutOff([prompt('r', '/review'), prompt('r2', '/review main')]);
  thread.turns.push({ id: 'rev', status: 'interrupted', items: [{ id: 'm', type: 'agentMessage', text: 'Review was interrupted.' }] });
  await resumeCutOff([id]);
  assert.deepEqual([got(thread), reviews(thread)], [[], []]);
  assert.match(said(id), /Send a message to carry on/);
});

it('a commit made in the app does not turn a command into a message: its note waits for the next prompt', async () => {
  const { id, thread } = session();
  noteForAgent(id, 'The user committed.');
  sendPrompt(id, '/review');
  await until('reviewing', () => reviews(thread).length === 1 && said(id).includes('Review started'));
  fake.end(thread);
  await until('over', () => data(id, 'result').length);
  sendPrompt(id, 'next');
  await until('sent', () => starts(thread).length);
  assert.deepEqual(promptsOf(id).map((p) => p.text), ['next'], 'a review has no prompt in its history to rewind to');
  assert.match(starts(thread)[0].input[0].text, /^\[Relay: The user committed\.\]\n\nnext$/);
});

it('summaries of its thinking are asked for; after a restart one already shown is not shown twice, and a wait goes on', async () => {
  const { id, thread } = session();
  await codex.send(id, 'go', []);
  assert.equal(starts(thread)[0].summary, 'auto');
  await codex.interrupt(id);

  const b = session(), think = (n: string) => ({ id: `rs${n}`, type: 'reasoning', summary: [n, ' '], content: [] });
  const wait = { id: 'z', type: 'sleep', durationMs: 3_600_000, startedAtMs: Date.now(), completedAtMs: null };
  emit(b.id, 'assistant', { message: { content: [{ type: 'thinking', thinking: 'one' }] } });
  b.thread.turns.push({ id: 'u', status: 'inProgress', items: [think('one'), think('two'), wait] });
  assert.equal(await codex.pickUp(b.id), true);
  assert.deepEqual(data(b.id, 'assistant').map((d) => d.message.content[0].thinking ?? d.message.content[0].name), ['one', 'two', 'Wait']);
  assert.equal(data(b.id, 'user').length, 0, 'still waiting');
  await codex.interrupt(b.id);
  await until('its row ends', () => data(b.id, 'user').length);
  assert.equal(data(b.id, 'user')[0].message.content[0].tool_use_id, 'z');
  await until('over', () => data(b.id, 'result').length);
  assert.equal(data(b.id, 'result')[0].result, '', 'thinking is not the answer');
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

it('of two waiting messages, one that failed does not take the other down with it at a restart', async () => {
  const { id, thread } = session();
  thread.turns.push({ id: 'old', status: 'completed', completedAt: 1, items: [] });
  for (const cid of ['a', 'b']) events.append(id, 'relay_prompt', { text: cid, from: 'user', cid, own: true });
  events.append(id, 'relay_error', { cid: 'a', message: 'did not go through' });
  let left: any;
  await codex.pickUp(id, (l: any) => { left = l; return []; });
  assert.deepEqual(left.unsent.map((p: any) => p.cid), ['b']);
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

/** A chat as a restart left it: its log, and the thread's last turn, begun by `opener`. */
function cutOff(log: [string, object][], opener?: string, mode = 'default', steered: string[] = []) {
  const { id, thread } = session(mode);
  sessions.update(id, { status: 'idle' }); // as the start of Relay leaves it
  for (const [type, d] of log) emit(id, type, d);
  if (opener) thread.turns.push({ id: `cut-${id}`, status: 'interrupted', items: [opener, ...steered].map((clientId) => ({ id: randomUUID(), type: 'userMessage', clientId })) });
  return { id, thread };
}
const prompt = (cid: string, text = cid, more = {}): [string, object] => ['relay_prompt', { text, from: 'user', cid, own: true, ...more }];
/** What Codex was sent for the thread, new turns and steers alike. */
const got = (t: FakeThread) => fake.calls.filter((c) => /^turn\/(start|steer)$/.test(c.method) && c.params.threadId === t.id).map((c) => c.params.input[0].text.replace(/^\[Relay restarted.*/s, 'RESUME'));

it('a restart cut a turn off: it goes on in the mode picked now, then gets what never reached it, once', async () => {
  const { id, thread } = cutOff([prompt('p1'), ['relay_steered', { cid: 'p2' }], prompt('p2'), prompt('p3'), ['relay_steered', { cid: 'p3' }], prompt('c', '/compact'), prompt('p4', 'see', { files: [{ path: '/x/y.txt', name: 'y.txt' }] })], 'p1', 'plan', ['p2']);
  await resumeCutOff([id]);
  const sent = got(thread);
  assert.deepEqual(sent.slice(0, 2), ['RESUME', 'p3']); // p3 was taken by the cut turn, which never read it
  assert.match(sent[2], /^see[^]*y\.txt/);
  assert.equal(sent.length, 3);
  assert.equal(starts(thread)[0].sandboxPolicy.type, 'readOnly');
  assert.equal(starts(thread)[0].approvalsReviewer, 'user');
  assert.equal(sessions.get(id)!.status, 'running');
  assert.match(said(id), /carries on from there, then answers the 2 messages/);
  assert.equal(data(id, 'relay_prompt').length, 5, 'nothing shown twice');
  fake.end(thread);
  await until('done', () => sessions.get(id)!.status === 'idle');
});

it('a restart before Codex got the message: it goes out, and the turn before it stays over', async () => {
  // The last turn was stopped (its end told), or Stop was pressed just before the restart.
  const { id, thread } = cutOff([prompt('p1')], 'p1');
  emit(id, 'result', { turn_id: thread.turns[0].id }); emit(id, ...prompt('p2'));
  await resumeCutOff([id]);
  assert.deepEqual(got(thread), ['p2']);
  const b = cutOff([prompt('p1'), prompt('early'), ['relay_stop', {}], prompt('p2')], 'p1');
  await resumeCutOff([b.id]);
  assert.deepEqual(got(b.thread), ['p2']);
});

it('no resume of a stopped turn, a failed message, an archived session, or one that keeps being cut off', async () => {
  const note: [string, object] = ['relay_error', { restart: true, cid: 'r', message: '' }];
  const cases = {
    stopped: cutOff([prompt('p1'), ['relay_stop', {}]], 'p1'),
    'its end told': cutOff([prompt('p1'), ['relay_error', { cid: 'p1', message: 'failed' }]]),
    archived: cutOff([prompt('p1'), prompt('p2')], 'p1'),
    looping: cutOff([prompt('p1'), note, prompt('report', 'from a sub-session', { from: 'child' })], 'r'),
    'begun elsewhere, before an old Relay kept ids': cutOff([['relay_prompt', { text: 'x', from: 'user' }]], 'p1'),
  };
  sessions.archive(cases.archived.id);
  for (const [name, { id, thread }] of Object.entries(cases)) {
    await resumeCutOff([id]);
    assert.deepEqual(got(thread), [], name);
    assert.equal(sessions.get(id)!.status, 'idle', name);
    assert.match(said(id), /Send a message to carry on/, name);
  }
  const once = cutOff([prompt('p1'), note, prompt('p2')], 'r');
  once.thread.turns.unshift({ id: 'first', status: 'interrupted', items: [{ type: 'userMessage', clientId: 'p1' }] });
  await resumeCutOff([once.id]);
  assert.deepEqual(got(once.thread), ['RESUME', 'p2'], 'the user wrote since: on it goes, without p1 again');
});

it('a turn that outlived Relay gets only what Codex never took', async () => {
  const { id, thread } = cutOff([prompt('p1'), prompt('p2'), ['relay_steered', { cid: 'p2' }], prompt('p3')], 'p1');
  thread.turns[0].status = 'inProgress';
  await resumeCutOff([id]);
  assert.deepEqual(got(thread), ['p3']);
  await codex.interrupt(id);
});

it('after a usage limit: a restart mid-way sends one message, not one from each of the two that carry on', async () => {
  const resetsAt = Date.now() + 3600_000, later = resetsAt + 3600_000;
  // It went out at the reset, and the restart cut that turn: it's a cut turn like any other now.
  const a = cutOff([prompt('p1'), ['result', { turn_id: 'old' }], ['relay_limit', { resetsAt }], ['relay_limit_set', { seq: 3, at: 1, state: 'scheduled' }], ['relay_limit_set', { seq: 3, state: 'sent' }], prompt('go-on')], 'go-on');
  // Codex never got it.
  const b = cutOff([prompt('p1'), ['result', { turn_id: 'old' }], ['relay_limit', { resetsAt }], ['relay_limit_set', { seq: 3, at: 1, state: 'scheduled' }], ['relay_limit_set', { seq: 3, state: 'sent' }], prompt('go-on')]);
  // Still waiting for the reset, while a sub-session's report ran.
  const c = cutOff([prompt('p1'), ['result', { turn_id: 'old' }], ['relay_limit', { resetsAt }], ['relay_limit_set', { seq: 3, at: 1, state: 'scheduled' }], prompt('report', 'report', { from: 'child' })], 'report');
  limit.restore();
  await resumeCutOff([a.id, b.id, c.id]);
  await limit.tick(later);
  assert.deepEqual([got(a.thread), got(b.thread), got(c.thread)], [['RESUME'], ['go-on'], ['RESUME']]);
  fake.end(c.thread);
  await until('idle', () => sessions.get(c.id)!.status === 'idle');
  await limit.tick(later);
  await until('sent', () => got(c.thread).length === 2);
  await limit.tick(later);
  assert.deepEqual(got(c.thread), ['RESUME', limit.CONTINUE]);
});

it('Stop and a message typed on another client cancel what waits for the reset', async () => {
  const wait = () => { const { id, thread } = session(); emit(id, 'relay_limit', { resetsAt: Date.now() + 3600_000 }); assert.equal(limit.schedule(id, 1), null); return { id, thread }; };
  const state = (id: string) => data(id, 'relay_limit_set').at(-1).state;
  const a = wait(), b = wait();
  await codex.loadThread(sessions.get(b.id)!);
  assert.equal(state(a.id), 'scheduled');
  await interrupt(a.id);
  fake.say('item/completed', { threadId: b.thread.id, turnId: 't', item: { id: 'x', type: 'userMessage', content: [{ type: 'text', text: 'from the laptop' }] } });
  await until('cancelled', () => state(b.id) === 'cancelled');
  assert.equal(state(a.id), 'cancelled');
});

it('Stop and a taken message are written down as they happen', async () => {
  const { id } = session();
  sendPrompt(id, 'go');
  await until('running', () => fake.calls.some((c) => c.method === 'turn/start' && c.params.input[0].text === 'go'));
  await codex.send(id, 'more', [], 'more-id');
  assert.deepEqual(data(id, 'relay_steered'), [{ cid: 'more-id' }]);
  await codex.interrupt(id);
  assert.equal(data(id, 'relay_stop').length, 1);
  assert.ok(data(id, 'result')[0].turn_id);
  await codex.interrupt(id);
  assert.equal(data(id, 'relay_stop').length, 1, 'nothing ran');
});

it('a side question is a sample of the thread: no turn, no fork, nothing in the chat', async () => {
  const { id, thread } = session();
  await codex.send(id, 'go', []);
  const before = events.after(id, 0).length, calls = fake.calls.length;
  fake.samples = [null, 'an answer'];
  assert.equal(await btw(id, 'why?', [{ q: 'a', a: 'b' }]), 'an answer');
  const made = fake.calls.slice(calls);
  assert.deepEqual([...new Set(made.map((c) => c.method))], ['thread/turns/list', 'thread/sample']);
  assert.match(made[1].params.prompt, /Earlier side question: a[^]*why\?$/);
  fake.samples = [null, null, null];
  await assert.rejects(btw(id, 'why?', []), /look something up/);
  await assert.rejects(btw(id, 'why?', []), /usage limit/);
  assert.equal(events.after(id, 0).length, before);
  assert.equal(fake.running(thread)?.id, thread.turns[0].id);
});

/** The session's tasks as the apps get them: id and status, newest first. */
const tasks = (id: string) => tasksOf(id).map((x) => [x.id, x.status]);
const results = (id: string, row: string) => data(id, 'user').map((d) => d.message.content[0]).filter((b) => b?.tool_use_id === row);
const exits = (t: FakeThread, id: string, exitCode: number, aggregatedOutput: string) => {
  t.terminals = t.terminals.filter((c) => c.itemId !== id);
  fake.say('item/completed', { threadId: t.id, turnId: '', item: { id, type: 'commandExecution', command: 'sleep 99', status: exitCode ? 'failed' : 'completed', exitCode, aggregatedOutput } });
};
/** A sub-agent of the thread, at work. */
function subAgent(t: FakeThread, row: string) {
  const kid = fake.thread(randomUUID(), t.id, t.id);
  for (const m of ['item/started', 'item/completed']) fake.say(m, { threadId: t.id, item: { id: row, type: 'subAgentActivity', kind: 'started', agentThreadId: kid.id, agentPath: '/root/x' } });
  kid.turns.push({ id: `turn-${row}`, status: 'inProgress', items: [] });
  fake.say('turn/started', { threadId: kid.id, turn: { id: `turn-${row}` } });
  return kid;
}

it('a command that outlives its turn is listed and counted until it ends, a new turn meanwhile or not', async () => {
  const { id, thread } = session();
  await codex.send(id, 'start two', []);
  fake.command(thread, 'bg-1'); fake.command(thread, 'bg-2');
  fake.say('item/commandExecution/outputDelta', { threadId: thread.id, itemId: 'bg-1', delta: 'ready\n' });
  await until('output', () => codex.liveOutputs(id).length);
  assert.deepEqual(tasks(id), [], 'the turn has them');
  fake.end(thread);
  await until('listed', () => bgTasks(id) === 2);
  assert.deepEqual(tasksOf(id).map((x) => [x.toolUseId, x.type, x.description]), [['bg-2', 'local_bash', 'sleep 99'], ['bg-1', 'local_bash', 'sleep 99']]);
  assert.equal(sessions.get(id)!.status, 'idle');
  assert.ok(busySessions().some((s) => s.id === id), 'an update waits for them');
  assert.equal((codex.taskOutput(id, 'bg-1') as any).text, '$ sleep 99\nready\n');
  await codex.send(id, 'something else', []);
  assert.equal(thread.terminals.length, 2);
  exits(thread, 'bg-1', 0, 'all of it\n'); exits(thread, 'bg-2', 3, '');
  await until('ended', () => !bgTasks(id));
  assert.deepEqual(tasks(id), [['bg-2', 'failed'], ['bg-1', 'completed']]);
  assert.equal((codex.taskOutput(id, 'bg-1') as any).text, '$ sleep 99\nall of it\n');
  fake.end(thread);
  await until('second turn over', () => data(id, 'result').length === 2);
  assert.deepEqual(tasks(id).length, 2, 'not listed again');
});

it('one command is stopped, the other goes on; one that is just ending is no error; Stop lists nothing', async () => {
  const { id, thread } = session();
  await codex.send(id, 'start three', []);
  for (const c of ['s-1', 's-2', 's-3']) fake.command(thread, c);
  fake.end(thread);
  await until('listed', () => bgTasks(id) === 3);
  assert.equal(await stopTask(id, 's-1'), true);
  assert.deepEqual(tasks(id), [['s-3', 'running'], ['s-2', 'running'], ['s-1', 'killed']]);
  assert.equal(results(id, 's-1').length, 1);
  assert.equal(await stopTask(id, 's-1'), true, 'already over');
  // Gone from Codex's list, its end not told yet.
  thread.terminals = thread.terminals.filter((c) => c.itemId !== 's-2');
  setTimeout(() => exits(thread, 's-2', 0, 'done'), 100);
  assert.equal(await stopTask(id, 's-2'), true);
  assert.deepEqual(tasks(id)[1], ['s-2', 'completed']);
  // A turn's own command, stopped along with it.
  await codex.send(id, 'go', []);
  fake.command(thread, 's-4');
  await codex.interrupt(id);
  await until('stopped', () => results(id, 's-4').length);
  assert.deepEqual(tasks(id).map((x) => x[0]), ['s-3', 's-2', 's-1']);
  // Archived: the rest too.
  sessions.archive(id);
  await interrupt(id);
  assert.deepEqual([thread.terminals, bgTasks(id)], [[], 0]);
});

it('a sub-agent at work after the turn is listed; stopping it ends its command and its waiting approval', async () => {
  const { id, thread } = session();
  await codex.send(id, 'go', []);
  const kid = subAgent(thread, 'row-1'), other = subAgent(thread, 'row-2');
  fake.end(thread);
  await until('parent over', () => data(id, 'result').length);
  assert.deepEqual(tasksOf(id).map((x) => [x.id, x.toolUseId, x.type, x.status]), [[other.id, 'row-2', 'local_agent', 'running'], [kid.id, 'row-1', 'local_agent', 'running']]);
  fake.command(kid, 'k-1'); fake.ask(kid, 'k-1');
  await until('asks', () => data(id, 'relay_approval').length);
  assert.equal(await stopTask(id, kid.id), true);
  assert.deepEqual([fake.running(kid), kid.terminals, !!fake.running(other)], [undefined, [], true]);
  assert.equal(data(id, 'relay_approval_result')[0]?.decision, 'cancelled');
  assert.deepEqual(tasks(id), [[other.id, 'running'], [kid.id, 'killed']]);
  assert.deepEqual((codex.taskOutput(id, kid.id) as any).entries, [{ role: 'tool', tool: 'Bash', text: 'sleep 99' }]);
  fake.say('item/completed', { threadId: other.id, turnId: 'turn-row-2', item: { id: 'm', type: 'agentMessage', text: 'found it' } });
  fake.command(other, 'k-2'); fake.end(other);
  await until('it ended, its command goes on', () => tasks(id).some((x) => x[0] === 'k-2'));
  assert.deepEqual(tasksOf(id).filter((x) => x.id === other.id).map((x) => [x.status, x.summary]), [['completed', 'found it']]);
  assert.equal(await stopTask(id, 'k-2'), true);
  // Given more to do.
  other.turns.push({ id: 'again', status: 'inProgress', items: [] });
  fake.say('turn/started', { threadId: other.id, turn: { id: 'again' } });
  await until('listed again', () => bgTasks(id) === 1);
  fake.end(other);
  await until('over', () => !bgTasks(id));
});

it('after a restart: what still runs stays listed and can be stopped, what ended gets its ending', async () => {
  const { id, thread } = session();
  sessions.update(id, { status: 'idle' });
  const row = (rid: string, name = 'Bash', parent: string | null = null) => emit(id, 'assistant', { type: 'assistant', parent_tool_use_id: parent, message: { content: [{ type: 'tool_use', id: rid, name, input: { command: rid } }] } });
  const task = (tid: string, tool_use_id: string, task_type = 'local_bash') => emit(id, 'system', { type: 'system', subtype: 'task_started', task_id: tid, tool_use_id, task_type, description: tid, is_backgrounded: true });
  const kid = fake.thread(randomUUID(), thread.id, thread.id), done = fake.thread(randomUUID(), thread.id, thread.id);
  kid.turns.push({ id: 'kt', status: 'inProgress', items: [] });
  done.turns.push({ id: 'dt', status: 'completed', items: [{ id: 'm', type: 'agentMessage', text: 'the answer' }] });
  for (const c of ['r-on', 'r-new', 'r-ended', 'r-lost', 'r-old']) row(c);
  row('w-cut', 'Wait'); row('w-done', 'Wait'); row('a-on', 'Agent'); row('a-done', 'Agent'); row('k-asks', 'Bash', 'a-on');
  for (const c of ['r-on', 'r-ended', 'r-lost']) task(c, c);
  task(kid.id, 'a-on', 'local_agent'); task(done.id, 'a-done', 'local_agent');
  thread.terminals = ['r-on', 'r-new'].map((itemId) => ({ itemId, processId: `p-${itemId}`, command: 'sleep 99' }));
  thread.turns.push({ id: 'rt', status: 'completed', completedAt: 1, items: [{ id: 'r-ended', type: 'commandExecution', status: 'completed', exitCode: 0, aggregatedOutput: 'built' }, { id: 'w-cut', type: 'sleep', durationMs: 9e5, startedAtMs: 1, completedAtMs: null }, { id: 'w-done', type: 'sleep', durationMs: 9e5, startedAtMs: 1, completedAtMs: 60_001 }] });
  stopLostTasks();
  assert.equal(bgTasks(id), 5, 'not taken for lost');
  await codex.regainAll();
  assert.deepEqual(Object.fromEntries(tasks(id)), { 'r-on': 'running', 'r-new': 'running', 'r-ended': 'completed', 'r-lost': 'killed', [kid.id]: 'running', [done.id]: 'completed' });
  assert.deepEqual(['r-ended', 'a-done'].map((r) => results(id, r).map((b) => [b.content, b.is_error])), [[['built', false]], [['the answer', false]]]);
  assert.deepEqual(['r-lost', 'r-old'].map((r) => results(id, r).map((b) => b.is_error)), [[true], [true]]);
  assert.deepEqual(['r-on', 'r-new', 'a-on', 'k-asks'].flatMap((r) => results(id, r)), []);
  assert.deepEqual(['w-cut', 'w-done'].map((r) => results(id, r).map((b) => [b.content, b.is_error])), [[['Stopped waiting', false]], [['Waited 1 min', false]]]);
  const n = events.after(id, 0).length;
  await codex.regainAll();
  assert.equal(events.after(id, 0).length, n, 'told once');
  fake.ask(kid, 'k-asks');
  await until('its approval arrives', () => data(id, 'relay_approval').length);
  assert.equal(await stopTask(id, kid.id), true);
  assert.equal(await stopTask(id, 'r-on'), true);
  assert.equal(results(id, 'r-on').length, 1);
  exits(thread, 'r-new', 0, '');
  await until('all over', () => !bgTasks(id));
});

it('the connection breaks: background work is followed on; Codex gone: it ended', async () => {
  const { id, thread } = session();
  await codex.send(id, 'go', []);
  fake.command(thread, 'l-1');
  const kid = subAgent(thread, 'l-row');
  fake.end(thread);
  await until('listed', () => bgTasks(id) === 2);
  fake.replay = [{ id: 'again', method: 'item/commandExecution/requestApproval', params: { threadId: kid.id, command: 'x' } }];
  const seen = fake.sock;
  seen!.terminate();
  await until('back, with what waits', () => data(id, 'relay_approval').length);
  assert.ok(fake.sock !== seen);
  assert.equal(bgTasks(id), 2);
  assert.ok(answerApproval(id, data(id, 'relay_approval')[0].id, { decision: 'allow' }));
  fake.end(kid);
  await until('its end', () => bgTasks(id) === 1);
  const threads = fake.threads;
  await fake.close();
  await until('all over', () => !bgTasks(id));
  assert.equal(tasksOf(id).find((x) => x.id === 'l-1')!.status, 'killed');
  assert.equal(results(id, 'l-1').length, 1);
  assert.equal(sessions.get(id)!.status, 'idle');
  fake = new Fake(); fake.threads = threads;
  await fake.listen();
  await codex.loadThread(sessions.get(id)!); // connected again, for the tests below
});

for (const told of [true, false]) it(`a sub-agent that ends while Relay is reconnecting is over${told ? '' : ', also when nobody said so'}`, async () => {
  const { id, thread } = session();
  await codex.send(id, 'go', []);
  const kid = subAgent(thread, `race-${told}`);
  fake.end(thread);
  await until('listed', () => bgTasks(id) === 1);
  fake.resumed = (t) => { if (t === kid && fake.running(kid)) told ? fake.end(kid) : (fake.running(kid)!.status = 'completed'); };
  fake.sock!.terminate();
  await until('its end', () => !bgTasks(id));
  fake.resumed = undefined;
  assert.equal(tasksOf(id)[0].status, 'completed');
  assert.equal(results(id, `race-${told}`).length, 1);
});

it('/clear: the chat goes on in a new thread; what still runs is asked about, then stopped', async () => {
  const { id, thread } = session();
  await codex.send(id, 'old words', []);
  fake.command(thread, 'cl-1');
  const kid = subAgent(thread, 'cl-kid');
  await until('its sub-agent', () => bgTasks(id) === 1);
  await assert.rejects(clear(id), (e: any) => e.fix === 'clear' && e.statusCode === 409 && /Codex is still working/.test(e.message));
  assert.ok(fake.running(thread), 'nothing stopped yet');
  const done = clear(id, true);
  sendPrompt(id, 'new words'); // sent meanwhile: the new conversation's
  assert.deepEqual(await done, { ok: true });
  assert.deepEqual([fake.running(thread), fake.running(kid), thread.terminals], [undefined, undefined, []]);
  await until('the new turn', () => fake.calls.some((c) => c.method === 'turn/start' && c.params.input[0].text === 'new words'));
  const now = sessions.get(id)!.sdk_session_id!;
  assert.ok(now && now !== thread.id);
  assert.equal(fake.calls.findLast((c) => c.method === 'turn/start')!.params.threadId, now);
  assert.ok(fake.calls.some((c) => c.method === 'thread/unsubscribe' && c.params.threadId === thread.id));
  assert.equal(said(id).match(/Context cleared/g)?.length, 1);
  assert.ok(fake.calls.some((c) => c.method === 'thread/name/set' && c.params.threadId === now), 'the chat keeps its name in Codex');
  assert.deepEqual(promptsOf(id).map((p) => p.text), ['new words']);
  assert.equal(bgTasks(id), 0);
  await until('it runs', () => fake.running(fake.threads.get(now)!));
  fake.end(fake.threads.get(now)!);
  await until('idle', () => sessions.get(id)!.status === 'idle');
  // A command left running is asked about too; idle with nothing left, it clears at once.
  await codex.send(id, 'more', []);
  fake.command(fake.threads.get(now)!, 'cl-2');
  fake.end(fake.threads.get(now)!);
  await until('left running', () => bgTasks(id) === 1);
  await assert.rejects(clear(id), /A background task is still running/);
  await clear(id, true);
  await clear(id);
  assert.equal(sessions.get(id)!.sdk_session_id, null);
});

it('a rename reaches Codex, now or when it next loads the thread', async () => {
  const { id, thread } = session();
  await codex.rename(id, 'new name');
  const named = () => fake.calls.filter((c) => c.method === 'thread/name/set' && c.params.name !== 't').map((c) => c.params);
  assert.deepEqual(named(), [{ threadId: thread.id, name: 'new name' }]);

  // The other way round: a laptop renames it. Codex's word on an older name loses to one on its way from the phone.
  await codex.loadThread(sessions.get(id)!);
  fake.say('thread/name/updated', { threadId: thread.id, threadName: ' from the\nlaptop ' });
  await until('followed', () => sessions.get(id)!.title === 'from the laptop');
  fake.say('thread/name/updated', { threadId: thread.id });
  sessions.update(id, { title: 'phone' });
  const sent = codex.rename(id, 'phone');
  codex.onNotify('thread/name/updated', { threadId: thread.id, threadName: 'older' });
  await sent;
  assert.equal(sessions.get(id)!.title, 'phone');
  assert.equal(named().length, 2, 'following a name sends none back');
});

const goalOf = (id: string) => loops.shown(id)[0];
it('/goal: turn after turn with one word to the phone at the end; pause, resume and clear', async () => {
  const { id, thread } = session(), told: any[] = [], off = subscribeNotices((n) => n.sessionId === id && told.push(n));
  sendPrompt(id, '/goal make the tests pass');
  await until('its first turn', () => fake.running(thread));
  await until('shown', () => goalOf(id)?.state === 'working');
  assert.equal(starts(thread).length, 0, 'not a message to the model');
  assert.equal(goalOf(id).text, 'make the tests pass');
  for (let i = 1; i < 4; i++) { fake.end(thread); await until('the next', () => data(id, 'result').length === i && codex.isWorking(id)); }
  assert.equal(told.length, 0);
  assert.match(said(id), /Goes on with the goal: make the tests pass/);
  assert.equal(await loops.act(id, 'goal', 'pause'), null);
  fake.end(thread);
  await until('paused', () => sessions.get(id)!.status === 'idle');
  assert.equal(goalOf(id).state, 'paused');
  sendPrompt(id, '/goal resume');
  await until('on again', () => goalOf(id).state === 'working' && codex.isWorking(id));
  told.length = 0;
  thread.goal!.status = 'complete'; fake.goalSays(thread); fake.end(thread);
  await until('done', () => sessions.get(id)!.status === 'idle' && told.length);
  assert.deepEqual([loops.shown(id), told.length], [[], 1]);
  sendPrompt(id, '/goal pause');
  await until('said so', () => /There is no goal to pause/.test(said(id)) && sessions.get(id)!.status === 'idle');
  sendPrompt(id, '/goal another');
  await until('set', () => codex.isWorking(id) && goalOf(id));
  assert.equal(await loops.act(id, 'goal', 'stop'), null);
  await until('stopped', () => sessions.get(id)!.status === 'idle');
  assert.deepEqual([loops.shown(id), thread.goal, fake.running(thread)], [[], undefined, undefined]);
  assert.deepEqual(promptsOf(id), [], 'nothing of it in the history to rewind to');
  off();
});

it('Stop pauses the goal before the turn, so the next one never starts', async () => {
  const { id, thread } = session();
  await codex.send(id, '/goal x', []);
  await interrupt(id);
  await sleep(50);
  assert.deepEqual([goalOf(id).state, fake.running(thread), sessions.get(id)!.status], ['paused', undefined, 'idle']);
  assert.match(said(id), /Stopped, and the goal is paused/);
});

it('a goal with a command left from an earlier turn: Stop pauses the goal and leaves the command, which has its own Stop', async () => {
  const { id, thread } = session();
  await codex.send(id, '/goal x', []);
  fake.command(thread, `bg-${id}`);
  await until('its command', () => data(id, 'assistant').length);
  fake.end(thread);
  await until('the next turn', () => data(id, 'result').length === 1 && codex.isWorking(id));
  assert.equal(bgTasks(id), 1);
  await interrupt(id);
  await until('idle', () => sessions.get(id)!.status === 'idle');
  assert.deepEqual([goalOf(id).state, bgTasks(id), thread.terminals.length], ['paused', 1, 1]);
  await stopTask(id, `bg-${id}`);
  assert.deepEqual([goalOf(id).state, bgTasks(id), thread.terminals.length], ['paused', 0, 0]);
});

it('/compact and /review get their turn between those of a goal, which then goes on', async () => {
  const { id, thread } = session();
  await codex.send(id, '/goal x', []);
  await codex.send(id, '/compact', []);
  await codex.send(id, '/review', []);
  assert.deepEqual([goalOf(id).state, goalOf(id).held], ['paused', true]);
  const goalTurns = thread.turns.length;
  fake.end(thread);
  await until('compacting', () => fake.calls.some((c) => c.method === 'thread/compact/start' && c.params.threadId === thread.id) && fake.running(thread) && codex.isWorking(id));
  fake.end(thread);
  await until('reviewing', () => reviews(thread).length === 1 && codex.isWorking(id));
  assert.equal(thread.turns.length, goalTurns + 2);
  fake.end(thread);
  await until('the goal again', () => goalOf(id).state === 'working' && codex.isWorking(id) && thread.turns.length === goalTurns + 3);
  assert.equal(goalOf(id).held, undefined);
  // One that fails to start doesn't leave it paused.
  await codex.send(id, '/compact', []);
  const real = fake.handle.bind(fake);
  fake.handle = (m, p) => { if (m === 'thread/compact/start') throw new Error('no'); return real(m, p); };
  fake.end(thread);
  await until('the goal goes on', () => goalOf(id).state === 'working' && codex.isWorking(id));
  fake.handle = real;
  await interrupt(id);
});

it('an update waits for the running turn, not the goal; the new version sets it going again', async () => {
  const { id, thread } = session();
  await codex.send(id, '/goal x', []);
  loops.holdGoals();
  await until('held', () => goalOf(id).state === 'paused');
  fake.end(thread);
  await until('idle', () => sessions.get(id)!.status === 'idle');
  await sleep(30);
  assert.equal(fake.running(thread), undefined);
  loops.start([], 1e9);
  await until('on again', () => goalOf(id).state === 'working' && codex.isWorking(id));
  await interrupt(id);
});

it('a restart in the middle of a goal: the chat says it goes on, and a live turn never shows as idle', async () => {
  const { id, thread } = cutOff([]);
  loops.goal(id, { objective: 'x', status: 'active' });
  thread.goal = { objective: 'x', status: 'active' };
  thread.turns.push({ id: `cut-${id}`, status: 'interrupted', items: [] });
  const real = fake.handle.bind(fake);
  fake.handle = (m, p) => { // its next turn starts once the restart's look at the last one is over
    const r = real(m, p);
    if (m === 'thread/turns/list' && p.threadId === thread.id) setTimeout(() => fake.goalTurn(thread), 1);
    return r;
  };
  await resumeCutOff([id]);
  await until('running', () => codex.isWorking(id));
  fake.handle = real;
  await sleep(20);
  assert.equal(sessions.get(id)!.status, 'running');
  assert.match(said(id), /Codex goes on with the goal/);
  assert.doesNotMatch(said(id), /Send a message to carry on/);
  await interrupt(id);
});

it('a goal that stops at a limit between turns is told, and goes on when Relay carries on after it', async () => {
  const { id, thread } = session(), told: any[] = [], off = subscribeNotices((n) => n.sessionId === id && told.push(n));
  sessions.update(id, { status: 'idle' });
  await codex.loadThread(sessions.get(id)!);
  loops.goal(id, { objective: 'x', status: 'active' });
  loops.goal(id, { objective: 'x', status: 'usageLimited' });
  assert.deepEqual([goalOf(id).state, told.length], ['limited', 1]);
  thread.goal = { objective: 'x', status: 'usageLimited' };
  loops.limitOver(id);
  await until('on again', () => goalOf(id).state === 'working' && codex.isWorking(id));
  await interrupt(id);
  off();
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

it('a rename with no Codex running starts none', async () => {
  const quiet = `process.env.CODEX_BIN = '/nonexistent'; const c = await import('./codex.ts'); await c.rename('x', 'n'); console.log('conn', c.isLive('x'));`;
  const { execFileSync } = await import('node:child_process');
  const out = execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', quiet], { cwd: import.meta.dirname, encoding: 'utf8', env: { ...process.env, RELAY_DATA: mkdtempSync(join(tmpdir(), 'relay-turns-')) }, timeout: 15_000 });
  assert.match(out, /conn false/);
});
