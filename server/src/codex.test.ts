import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';

process.env.RELAY_DATA = mkdtempSync(join(tmpdir(), 'relay-db-'));
process.env.CODEX_BIN = 'false'; // never a real one
const codex = await import('./codex.ts');
const { answerApproval, ask, sendPrompt, waitingOn } = await import('./runner.ts');
const { rewind } = await import('./rewind.ts');
const { sessions, events, db } = await import('./db.ts');

const { patchInput, onNotify, onRequest, track } = codex;
const tick = () => new Promise((r) => setImmediate(r));

/** A Codex session whose thread is loaded, without a Codex server. */
function session(permission_mode = 'acceptEdits') {
  const id = randomUUID(), threadId = randomUUID();
  sessions.create({ id, cwd: tmpdir(), title: 't', agent: 'codex', model: 'gpt-5', permission_mode, effort: null, compact_window: null });
  sessions.update(id, { sdk_session_id: threadId });
  track(id, threadId);
  return { id, threadId };
}
function fakeRpc() {
  const replies: { id: unknown; result?: any; error?: any }[] = [];
  return { replies, rpc: { call: async () => ({}), reply: (id: unknown, result?: unknown, error?: unknown) => { replies.push({ id, result, error }); } } };
}
const log = (id: string) => events.after(id, 0);
const last = (id: string, type: string) => log(id).filter((e) => e.type === type).at(-1)?.data as any;
const approvalId = (id: string) => last(id, 'relay_approval').id as string;

/** A stand-in Codex on Relay's socket, up before anything reaches for the real one. `answer` = its results. */
const calls: { method: string; params: any }[] = [];
let answer: (method: string, params: any) => any = () => ({});
async function fakeCodex() {
  const http = createServer();
  const wss = new WebSocketServer({ server: http }).on('connection', (ws) => ws.on('message', (d) => {
    const m = JSON.parse(String(d));
    if (m.id === undefined) return;
    calls.push(m);
    try { ws.send(JSON.stringify({ id: m.id, result: answer(m.method, m.params) })); }
    catch (e) { ws.send(JSON.stringify({ id: m.id, error: { code: 1, message: (e as Error).message } })); }
  }));
  await new Promise<void>((r) => http.listen(codex.SOCKET, r));
  after(() => { wss.clients.forEach((c) => c.terminate()); http.close(); });
}
if (process.platform !== 'win32') await fakeCodex();

test('a Codex unified diff becomes the old/new pair the Edit view draws', () => {
  const diff = '--- a/x.ts\n+++ b/x.ts\n@@ -1,2 +1,2 @@\n keep\n-const a = 1;\n+const a = 2;\n+const b = 3;';
  assert.deepEqual(patchInput([{ path: '/w/x.ts', diff }]), { file_path: '/w/x.ts', old_string: 'const a = 1;', new_string: 'const a = 2;\nconst b = 3;' });
  assert.equal(patchInput([{ path: '/a', diff: '+x' }, { path: '/b', diff: '+y' }]).file_path, '/a, /b');
});

test('a failed command becomes a Bash tool_use and an error tool_result', () => {
  const { id, threadId } = session();
  const item = { id: 'c1', type: 'commandExecution', command: 'npm test' };
  onNotify('item/started', { threadId, item });
  onNotify('item/completed', { threadId, item: { ...item, status: 'completed', exitCode: 1, aggregatedOutput: 'boom' } });
  const use = last(id, 'assistant').message.content[0];
  assert.deepEqual([use.type, use.name, use.input.command], ['tool_use', 'Bash', 'npm test']);
  const res = last(id, 'user').message.content[0];
  assert.deepEqual([res.tool_use_id, res.content, res.is_error], ['c1', 'boom', true]);
});

test('a finished turn reports its own tokens and duration, then goes idle', () => {
  const { id, threadId } = session();
  const usage = (i: number, c: number, o: number) => onNotify('thread/tokenUsage/updated', { threadId, tokenUsage: { total: { inputTokens: i, cachedInputTokens: c, outputTokens: o } } });
  usage(100, 40, 10);
  onNotify('turn/started', { threadId, turn: { id: 'u1' } });
  usage(300, 140, 30);
  onNotify('item/completed', { threadId, item: { id: 'm1', type: 'agentMessage', text: 'done' } });
  onNotify('turn/completed', { threadId, turn: { status: 'completed', durationMs: 1234 } });
  const r = last(id, 'result');
  assert.deepEqual([r.subtype, r.result, r.duration_ms], ['success', 'done', 1234]);
  assert.deepEqual(r.usage, { input_tokens: 100, cache_read_input_tokens: 100, output_tokens: 20 });
  assert.equal(sessions.get(id)!.status, 'idle');
});

test('an interrupted turn ends as error_during_execution', () => {
  const { id, threadId } = session();
  onNotify('turn/started', { threadId, turn: { id: 'u1' } });
  onNotify('turn/completed', { threadId, turn: { status: 'interrupted' } });
  assert.equal(last(id, 'result').subtype, 'error_during_execution');
});

test('command approvals: always -> acceptForSession, deny -> decline', () => {
  const { id, threadId } = session();
  const { rpc, replies } = fakeRpc();
  onRequest(rpc, 1, 'item/commandExecution/requestApproval', { threadId, command: 'rm -rf build' });
  assert.equal(last(id, 'relay_approval').input.command, 'rm -rf build');
  assert.ok(answerApproval(id, approvalId(id), { decision: 'allow', always: true }));
  onRequest(rpc, 2, 'item/commandExecution/requestApproval', { threadId, command: 'curl x' });
  assert.ok(answerApproval(id, approvalId(id), { decision: 'deny' }));
  assert.deepEqual(replies.map((r) => r.result), [{ decision: 'acceptForSession' }, { decision: 'decline' }]);
});

test('questions are answered by question id', () => {
  const { id, threadId } = session();
  const { rpc, replies } = fakeRpc();
  onRequest(rpc, 1, 'item/tool/requestUserInput', { threadId, questions: [{ id: 'q1', question: 'Which DB?', header: 'DB', options: [{ label: 'sqlite' }] }] });
  answerApproval(id, approvalId(id), { decision: 'allow', answers: { 'Which DB?': 'sqlite' } });
  assert.deepEqual(replies[0].result, { answers: { q1: { answers: ['sqlite'] } } });
});

test('permission requests grant what was asked, or nothing', () => {
  const { id, threadId } = session();
  const { rpc, replies } = fakeRpc();
  const permissions = { network: { enabled: true }, fileSystem: null };
  onRequest(rpc, 1, 'item/permissions/requestApproval', { threadId, reason: 'npm install', permissions });
  answerApproval(id, approvalId(id), { decision: 'allow' });
  onRequest(rpc, 2, 'item/permissions/requestApproval', { threadId, permissions });
  answerApproval(id, approvalId(id), { decision: 'deny' });
  assert.deepEqual(replies.map((r) => r.result), [{ permissions: { network: { enabled: true } }, scope: 'turn' }, { permissions: {}, scope: 'turn' }]);
});

test('MCP input requests are declined and the user is told', () => {
  const { id, threadId } = session();
  const { rpc, replies } = fakeRpc();
  onRequest(rpc, 1, 'mcpServer/elicitation/request', { threadId, serverName: 'github', mode: 'form', message: 'Pick a repo' });
  assert.deepEqual(replies[0].result, { action: 'decline', content: null, _meta: null });
  assert.match(last(id, 'relay_error').message, /github.*Pick a repo.*declined/);
});

test('relay tool calls run for the calling session, refusals as success: false', async () => {
  const { threadId } = session();
  const { rpc, replies } = fakeRpc();
  onRequest(rpc, 1, 'item/tool/call', { threadId, tool: 'read_session', arguments: { id: randomUUID() } });
  onRequest(rpc, 2, 'item/tool/call', { threadId, tool: 'start_session', arguments: { title: 'no prompt' } });
  await tick();
  assert.deepEqual(replies.map((r) => r.result.success), [false, false]);
  assert.match(replies[0].result.contentItems[0].text, /no such session/);
  assert.match(replies[1].result.contentItems[0].text, /prompt/);
});

test('a plan ends in a plan card; approving switches mode and starts the work', () => {
  const { id, threadId } = session('plan');
  onNotify('turn/started', { threadId, turn: { id: 'u1' } });
  onNotify('item/completed', { threadId, item: { id: 'm1', type: 'plan', text: '1. Add table\n2. Wire API' } });
  onNotify('turn/completed', { threadId, turn: { status: 'completed' } });
  const card = last(id, 'relay_approval');
  assert.deepEqual([card.tool, card.input.plan], ['ExitPlanMode', '1. Add table\n2. Wire API']);
  assert.ok(answerApproval(id, card.id, { decision: 'allow', mode: 'default' }));
  assert.equal(sessions.get(id)!.permission_mode, 'default');
  assert.match(last(id, 'relay_prompt').text, /plan is approved/);
});

/** A whole turn: `items` completed in it. */
function turn(threadId: string, ...items: object[]) {
  onNotify('turn/started', { threadId, turn: { id: 'u1' } });
  for (const item of items) onNotify('item/completed', { threadId, item: { id: randomUUID(), ...item } });
  onNotify('turn/completed', { threadId, turn: { status: 'completed' } });
}
const ASKED = { type: 'agentMessage', text: 'Which colour?\n- Red\n- Blue', delivery: 'async', questions: [{ title: 'Which colour?', options: ['Red', 'Blue'] }] };
const PLAN = { type: 'plan', text: '1. Do it' };

test('a plan-mode answer that is no plan gets no card', () => {
  const { id, threadId } = session('plan');
  turn(threadId, { type: 'agentMessage', text: '4' });
  assert.deepEqual(waitingOn(id), []);
});

test('a question asked in passing is a card; its answer is the next message', () => {
  const { id, threadId } = session('plan');
  turn(threadId, ASKED, PLAN);
  assert.equal(waitingOn(id).length, 1, 'no plan card beside the question');
  const card = last(id, 'relay_approval');
  assert.deepEqual([card.tool, card.input.questions[0].question, card.input.questions[0].options], ['AskUserQuestion', 'Which colour?', [{ label: 'Red' }, { label: 'Blue' }]]);
  assert.ok(answerApproval(id, card.id, { decision: 'allow', answers: { 'Which colour?': 'Blue' } }));
  assert.equal(last(id, 'relay_prompt').text, 'Which colour?\nBlue');
});

test('skipping a question sends nothing; typing instead dismisses it', () => {
  const { id, threadId } = session();
  turn(threadId, ASKED);
  answerApproval(id, waitingOn(id)[0], { decision: 'deny', message: 'User skipped the question' });
  assert.equal(last(id, 'relay_prompt'), undefined);
  turn(threadId, ASKED);
  sendPrompt(id, 'green, actually');
  assert.deepEqual([waitingOn(id), last(id, 'relay_approval_result').decision], [[], 'cancelled']);
});

test('open cards come back after a restart; answered ones and ones Codex waited on do not', () => {
  const open = session('plan'), done = session('plan'), blocking = session();
  turn(open.threadId, PLAN); turn(done.threadId, PLAN);
  const card = last(open.id, 'relay_approval').id;
  answerApproval(done.id, waitingOn(done.id)[0], { decision: 'deny' });
  ask(blocking.id, 'Bash', { command: 'ls' }, true, () => {});
  // As after a restart: the log has the card, nothing waits on it.
  const again = session('plan'), id = randomUUID();
  const e = log(open.id).find((x) => x.type === 'relay_approval')!.data as any;
  events.append(again.id, 'relay_approval', { ...e, id });
  db.prepare(`UPDATE sessions SET archived = 1 WHERE id IN (?, ?)`).run(open.id, blocking.id);
  codex.restoreCards();
  assert.ok(waitingOn(open.id).includes(card));
  assert.deepEqual([waitingOn(again.id), waitingOn(done.id)], [[id], []]);
  assert.ok(answerApproval(again.id, id, { decision: 'allow', mode: 'acceptEdits' }));
  assert.match(last(again.id, 'relay_prompt').text, /plan is approved/);
});

test('Ask mode says once why an allowed command had no network', () => {
  const { id, threadId } = session('default');
  const curl = { type: 'commandExecution', command: 'curl x', status: 'failed', exitCode: 6, aggregatedOutput: 'curl: (6) Could not resolve host: x' };
  turn(threadId, curl, curl);
  const said = log(id).filter((e) => e.type === 'relay_error');
  assert.equal(said.length, 1);
  assert.match((said[0].data as any).message, /no network/);
});

const settled = async (f: () => boolean) => { for (let i = 0; i < 200 && !f(); i++) await new Promise((r) => setTimeout(r, 10)); assert.ok(f(), 'timed out'); };
const of = (method: string, threadId: string) => calls.filter((c) => c.method === method && c.params?.threadId === threadId).map((c) => c.params);
const userTurn = (id: string, ...msgs: [clientId: string | null, text: string][]) => ({ id, items: msgs.map(([clientId, text]) => ({ type: 'userMessage', id: randomUUID(), clientId, content: [{ type: 'text', text }] })) });

test('against a stand-in Codex', { skip: process.platform === 'win32' }, async (t) => {
  const rewinders = { running: () => false, onComputer: async () => null, closeOwn: () => true, emit: (id: string, type: string, data: unknown) => { events.append(id, type, data); } };

  await t.test('each turn states the reviewer and the collaboration mode', async () => {
    for (const [mode, reviewer, collab] of [['default', 'user', 'default'], ['acceptEdits', 'user', 'default'], ['auto', 'auto_review', 'default'], ['plan', 'user', 'plan'], ['bypassPermissions', 'user', 'default']]) {
      const { id, threadId } = session(mode);
      await codex.send(id, 'hi', []);
      const p = of('turn/start', threadId)[0];
      assert.deepEqual([p.approvalsReviewer, p.collaborationMode.mode, p.collaborationMode.settings.model], [reviewer, collab, 'gpt-5'], mode);
    }
  });

  await t.test('a loaded thread asks the user, and keeps the effort of the user\'s config', async () => {
    const { id } = session('auto'), threadId = randomUUID();
    sessions.update(id, { sdk_session_id: threadId });
    answer = (m) => (m === 'thread/resume' ? { thread: { id: threadId }, reasoningEffort: 'medium' } : {});
    await codex.send(id, 'hi', []);
    assert.equal(of('thread/resume', threadId)[0].approvalsReviewer, 'user');
    assert.equal(of('turn/start', threadId)[0].collaborationMode.settings.reasoning_effort, 'medium');
  });

  await t.test('Auto asks the user when Codex refuses its reviewer', async () => {
    const { id, threadId } = session('auto');
    answer = (m, p) => { if (p?.approvalsReviewer === 'auto_review') throw new Error('invalid value for `approvals_reviewer`'); return {}; };
    await codex.send(id, 'hi', []);
    assert.deepEqual(of('turn/start', threadId).map((p) => p.approvalsReviewer), ['auto_review', 'user']);
    assert.match(last(id, 'relay_error').message, /Auto asks you/);
  });

  await t.test('Auto asks the user when a review breaks, not when it judges', async () => {
    answer = () => ({});
    const { id, threadId } = session('auto');
    onNotify('turn/started', { threadId, turn: { id: 'u1' } });
    const review = (r: object) => onNotify('item/autoApprovalReview/completed', { threadId, turnId: 'u1', review: r });
    review({ status: 'denied', riskLevel: 'high', rationale: 'risky' });
    assert.equal(last(id, 'relay_error'), undefined);
    review({ status: 'denied', riskLevel: null, rationale: 'model not supported' });
    await settled(() => of('turn/steer', threadId).length === 1);
    assert.equal(of('turn/settings/update', threadId)[0].approvalsReviewer, 'user');
    assert.match(last(id, 'relay_error').message, /model not supported/);
  });

  await t.test('rewind finds the turn by message id: repeats and longer prompts are not mistaken for it', async () => {
    answer = () => ({});
    const { id, threadId } = session();
    for (const text of ['Remember APPLE', 'Remember PEAR', 'Remember PEAR and GRAPE', 'Remember PEAR']) sendPrompt(id, text);
    const rows = log(id).filter((e) => e.type === 'relay_prompt');
    const cid = rows.map((e) => (e.data as any).cid);
    await settled(() => of('turn/start', threadId).length === 4);
    assert.deepEqual(of('turn/start', threadId).map((p) => p.clientUserMessageId), cid);
    // The last one was steered into the third's turn.
    const turns = [userTurn('t3', [cid[2], 'Remember PEAR and GRAPE'], [cid[3], 'Remember PEAR']), userTurn('t2', [cid[1], 'Remember PEAR']), userTurn('t1', [cid[0], 'Remember APPLE'])];
    answer = (m) => (m === 'thread/turns/list' ? { data: turns, nextCursor: null } : {});
    await assert.rejects(rewind(id, rows[3].seq, false, rewinders), /mid-turn/);
    assert.deepEqual(of('thread/revert', threadId), []);
    await rewind(id, rows[1].seq, false, rewinders);
    assert.deepEqual(of('thread/revert', threadId).map((p) => p.beforeTurnId), ['t2']);
  });

  await t.test('prompts from before ids were kept: exact text, refused when a repeat was steered', async () => {
    const { id, threadId } = session();
    const seqs = ['one', 'two', 'two and three', 'two'].map((text) => events.append(id, 'relay_prompt', { text, from: 'user' }).seq);
    let turns = [userTurn('t3', [null, 'two and three']), userTurn('t2', [null, '[Relay: note]\n\ntwo']), userTurn('t1', [null, 'one'])];
    answer = (m) => (m === 'thread/turns/list' ? { data: turns, nextCursor: null } : {});
    await assert.rejects(rewind(id, seqs[1], false, rewinders), /more than once/);
    await assert.rejects(rewind(id, seqs[3], false, rewinders), /more than once/);
    turns = [userTurn('t4', [null, 'two']), ...turns];
    await rewind(id, seqs[1], false, rewinders);
    assert.deepEqual(of('thread/revert', threadId).map((p) => p.beforeTurnId), ['t2']);
  });

  await t.test('a rewind takes back the plan waiting for approval', async () => {
    const { id, threadId } = session('plan');
    sendPrompt(id, 'plan it');
    await settled(() => of('turn/start', threadId).length === 1);
    const row = log(id).find((e) => e.type === 'relay_prompt')!;
    turn(threadId, PLAN);
    const card = waitingOn(id)[0];
    assert.ok(card);
    answer = (m) => (m === 'thread/turns/list' ? { data: [userTurn('t1', [(row.data as any).cid, 'plan it'])] } : {});
    await rewind(id, row.seq, false, rewinders);
    assert.deepEqual(waitingOn(id), []);
    assert.equal(answerApproval(id, card, { decision: 'allow' }), false);
  });
});
