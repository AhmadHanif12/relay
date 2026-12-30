import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';

process.env.RELAY_DATA = mkdtempSync(join(tmpdir(), 'relay-db-'));
process.env.CODEX_BIN = 'false'; // never a real one
const HOME = process.env.CODEX_HOME = mkdtempSync(join(homedir(), '.relay-test-codex-')); // under home, as a session's folder must be
after(() => rmSync(HOME, { recursive: true, force: true }));
const codex = await import('./codex.ts');
const { answerApproval, ask, sendPrompt, subscribe, waitingOn } = await import('./runner.ts');
const { rewind } = await import('./rewind.ts');
const { sessions, events, db } = await import('./db.ts');
const { shownPlan } = await import('./plan.ts');

const { patchInput, unwrapShell, onNotify, onRequest, track } = codex;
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
    catch (e) { return ws.send(JSON.stringify({ id: m.id, error: { code: 1, message: (e as Error).message } })); }
    // A turn that begins, as real ones do, and is over at once.
    if (m.method === 'turn/start') for (const method of ['turn/started', 'turn/completed']) ws.send(JSON.stringify({ method, params: { threadId: m.params.threadId, turn: { id: `t${m.id}`, status: 'completed' } } }));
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

test('a running command shows the end of its output until its result is in', async () => {
  const { id, threadId } = session();
  const got: any[] = [];
  after(subscribe(id, (e) => { if (e.type === 'partial') got.push(e.data); }));
  const say = (delta: string) => onNotify('item/commandExecution/outputDelta', { threadId, turnId: 'u1', itemId: 'c1', delta });
  onNotify('item/started', { threadId, item: { id: 'c1', type: 'commandExecution', command: 'npm test', status: 'inProgress' } });
  say('one\r\n10%'); say('\r50%\r'); say('\x1b[32m90%\x1b[0m\n');
  assert.deepEqual(codex.liveOutputs(id), [{ type: 'tool_output', id: 'c1', text: 'one\n90%\n' }]); // a chat opened now
  await new Promise((r) => setTimeout(r, 400));
  assert.deepEqual(got, [{ type: 'tool_output', id: 'c1', text: 'one\n90%\n' }]); // once, not per piece
  say('x'.repeat(50_000));
  assert.equal(codex.liveOutputs(id)[0].text.length, 4000);
  onNotify('item/completed', { threadId, item: { id: 'c1', type: 'commandExecution', command: 'npm test', status: 'completed', exitCode: 0, aggregatedOutput: 'all' } });
  say('late');
  await new Promise((r) => setTimeout(r, 400));
  assert.deepEqual([codex.liveOutputs(id), got.length], [[], 1]);
  assert.equal(last(id, 'user').message.content[0].content, 'all');
});

test('a finished turn reports its own tokens and duration, then goes idle', () => {
  const { id, threadId } = session();
  // Thread totals, and the last request's own: [input, cached, output].
  const usage = (total: number[], last: number[]) => {
    const u = ([inputTokens, cachedInputTokens, outputTokens]: number[]) => ({ inputTokens, cachedInputTokens, outputTokens });
    onNotify('thread/tokenUsage/updated', { threadId, tokenUsage: { total: u(total), last: u(last) } });
  };
  usage([900, 400, 90], [500, 200, 50]);
  onNotify('turn/started', { threadId, turn: { id: 'u1' } });
  usage([200, 90, 20], [100, 50, 10]); // below the last total: the thread was rewound
  usage([300, 140, 30], [100, 50, 10]);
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

test('an MCP form or link is answered on the phone, in the shape Codex wants', () => {
  const { id, threadId } = session();
  const { rpc, replies } = fakeRpc();
  const ask = (n: number, more: object) => { onRequest(rpc, n, 'mcpServer/elicitation/request', { threadId, serverName: 'github', message: 'Which?', _meta: null, ...more }); return last(id, 'relay_approval'); };
  const form = { mode: 'form', requestedSchema: { type: 'object', properties: { n: { type: 'integer' } }, required: ['n'] } };
  answerApproval(id, ask(1, form).id, { decision: 'allow', answers: { n: 'x' } });
  assert.deepEqual(replies, [], 'asked again instead');
  answerApproval(id, approvalId(id), { decision: 'allow', answers: { n: '4' } });
  const link = ask(2, { mode: 'url', url: 'https://github.com/login', elicitationId: 'e' });
  assert.deepEqual([link.tool, link.input.host], ['OpenLink', 'github.com']);
  answerApproval(id, link.id, { decision: 'allow' });
  answerApproval(id, ask(3, form).id, { decision: 'deny' });
  assert.deepEqual(replies.map((r) => r.result), [{ action: 'accept', content: { n: 4 }, _meta: null }, { action: 'accept', content: null, _meta: null }, { action: 'decline', content: null, _meta: null }]);
  ask(4, form);
  onNotify('serverRequest/resolved', { threadId, requestId: 4 }); // settled in Codex: the card goes
  assert.deepEqual(waitingOn(id), []);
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

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
// The changes of one real patch, as Codex 0.179 sends them.
const PATCH = [
  { path: '/w/a.txt', kind: { type: 'update', move_path: null }, diff: '@@ -2,2 +2,2 @@\n two\n--- sql\n+++count;\n' },
  { path: '/w/d.txt', kind: { type: 'delete' }, diff: 'del1\n-del2\n' },
  { path: '/w/m.txt', kind: { type: 'update', move_path: '/w/m2.txt' }, diff: '@@ -1,3 +1,3 @@\n x\n-y\n+Y\n z\n\n\nMoved to: /w/m2.txt' },
  { path: '/w/n.txt', kind: { type: 'add' }, diff: 'one\n+two\n' },
];

test('edit rows show new and deleted files, both names of a rename, and lines that start with -- or ++', () => {
  const { id, threadId } = session();
  onNotify('item/started', { threadId, item: { id: 'f1', type: 'fileChange', changes: PATCH } });
  assert.deepEqual(last(id, 'assistant').message.content.map((b: any) => [b.name, b.input]), [
    ['Edit', { file_path: '/w/a.txt', old_string: '-- sql', new_string: '++count;' }],
    ['Edit', { title: 'delete /w/d.txt', file_path: '/w/d.txt', old_string: 'del1\n-del2', new_string: '' }],
    ['Edit', { file_path: '/w/m.txt → /w/m2.txt', old_string: 'y', new_string: 'Y', old_path: '/w/m.txt', new_path: '/w/m2.txt' }],
    ['Write', { file_path: '/w/n.txt', content: 'one\n+two\n' }],
  ]);
});

test('the edit card tells what its patch does, file by file', () => {
  const { id, threadId } = session();
  const { rpc } = fakeRpc();
  const card = (changes: unknown[], extra = {}) => {
    onNotify('item/started', { threadId, item: { id: 'f', type: 'fileChange', changes } });
    onRequest(rpc, randomUUID(), 'item/fileChange/requestApproval', { threadId, itemId: 'f', ...extra });
    return last(id, 'relay_approval');
  };
  const all = card(PATCH);
  assert.equal(all.tool, 'MultiEdit');
  assert.deepEqual(all.input.edits.map((e: any) => [e.file_path, e.old_string, e.new_string]), [
    ['/w/a.txt', '-- sql', '++count;'], ['/w/d.txt', 'del1\n-del2', ''], ['/w/m.txt → /w/m2.txt', 'y', 'Y'], ['/w/n.txt', '', 'one\n+two'],
  ]);
  assert.equal(all.reason, '4 files, in this order: edit /w/a.txt; delete /w/d.txt; rename /w/m.txt to /w/m2.txt; create /w/n.txt');
  const add = card([PATCH[3]]);
  assert.deepEqual([add.tool, add.input.content, add.reason], ['Write', 'one\n+two\n', undefined]);
  assert.match(card([PATCH[1]]).reason, /delete \/w\/d\.txt/);
  assert.match(card([PATCH[0]], { grantRoot: '/w' }).reason, /write anywhere under \/w/);
  assert.match(card([]).reason, /didn't say which files/);
});

test('a sub-agent: a row until its turn ends, its approvals reach the user, its turn never ends the parent\'s', () => {
  // The two ways Codex reports a start: collabAgentToolCall (gpt-5.6), subAgentActivity (gpt-6).
  for (const v2 of [false, true]) {
    const { id, threadId } = session();
    const { rpc, replies } = fakeRpc();
    const kid = randomUUID(), rows = () => events.shownAfter(id, 0);
    onNotify('turn/started', { threadId, turn: { id: 'u1' } });
    const item = v2 ? { id: 's1', type: 'subAgentActivity', kind: 'started', agentThreadId: kid, agentPath: '/root/tests' }
      : { id: 's1', type: 'collabAgentToolCall', tool: 'spawnAgent', status: 'inProgress', receiverThreadIds: [], prompt: 'Write tests\nfor all' };
    onNotify('item/started', { threadId, item });
    onNotify('item/completed', { threadId, item: v2 ? item : { ...item, status: 'completed', receiverThreadIds: [kid] } });
    const row = rows().filter((e) => e.type === 'assistant').at(-1)!.data as any;
    assert.deepEqual([row.message.content[0].name, row.message.content[0].input.description], ['Agent', v2 ? '/root/tests' : 'Write tests']);

    onNotify('turn/started', { threadId: kid, turn: { id: 'k1' } });
    onNotify('item/started', { threadId: kid, item: { id: 'k-f', type: 'fileChange', changes: [PATCH[3]] } });
    onRequest(rpc, 1, 'item/fileChange/requestApproval', { threadId: kid, itemId: 'k-f' });
    const card = last(id, 'relay_approval');
    assert.deepEqual([card.tool, card.input.file_path, card.reason], ['Write', '/w/n.txt', 'Asked by a sub-agent']);
    assert.ok(answerApproval(id, card.id, { decision: 'allow' }));
    assert.deepEqual(replies[0].result, { decision: 'accept' });
    onNotify('item/completed', { threadId: kid, item: { id: 'k-f', type: 'fileChange', status: 'completed', changes: [PATCH[3]] } });
    const call = last(id, 'assistant');
    assert.deepEqual([call.message.content[0].name, call.parent_tool_use_id], ['Write', 's1'], 'logged, for crediting files');
    // Its message back names the parent's thread: that one doesn't become a sub-agent of its own.
    onNotify('item/started', { threadId: kid, item: { id: 'k-m', type: 'subAgentActivity', kind: 'interacted', agentThreadId: threadId, agentPath: '/root' } });
    onNotify('item/completed', { threadId: kid, item: { id: 'k-t', type: 'agentMessage', text: 'tests written' } });
    assert.ok(!rows().some((e) => e.type === 'user'), 'still running');
    onNotify('turn/completed', { threadId: kid, turn: { status: 'completed' } });
    const res = (rows().filter((e) => e.type === 'user').at(-1)!.data as any).message.content[0];
    assert.deepEqual([res.tool_use_id, res.content, res.is_error], ['s1', 'tests written', false]);
    assert.equal(rows().filter((e) => e.type === 'assistant').length, 1, "the sub-agent's own calls aren't drawn");
    assert.equal(sessions.get(id)!.status, 'running');
    assert.equal(last(id, 'result'), undefined);
    onNotify('turn/completed', { threadId, turn: { status: 'completed' } });
    assert.equal(sessions.get(id)!.status, 'idle');
  }
});

test('an MCP tool that needs approval asks the user; "always" lasts the session, and only when Codex offers it', () => {
  const { id, threadId } = session();
  const { rpc, replies } = fakeRpc();
  const ask = (n: number, meta = {}) => onRequest(rpc, n, 'mcpServer/elicitation/request', { threadId, serverName: 'github', mode: 'form', message: 'Allow it?',
    requestedSchema: { type: 'object', properties: {} }, _meta: { codex_approval_kind: 'mcp_tool_call', persist: ['session', 'always'], tool_name: 'create_issue', tool_params: { title: 'x' }, ...meta } });
  ask(1);
  const card = last(id, 'relay_approval');
  assert.deepEqual([card.tool, card.input, card.canAlways], ['mcp__github__create_issue', { title: 'x' }, true]);
  answerApproval(id, card.id, { decision: 'allow' });
  ask(2); answerApproval(id, approvalId(id), { decision: 'allow', always: true });
  ask(3, { persist: undefined });
  assert.equal(last(id, 'relay_approval').canAlways, false);
  answerApproval(id, approvalId(id), { decision: 'deny' });
  assert.deepEqual(replies.map((r) => r.result), [{ action: 'accept', content: {}, _meta: null }, { action: 'accept', content: {}, _meta: { persist: 'session' } }, { action: 'decline', content: null, _meta: null }]);
});

test('an MCP tool that failed shows as failed, and its images as images', () => {
  const { id, threadId } = session();
  const done = (extra: object) => onNotify('item/completed', { threadId, item: { id: randomUUID(), type: 'mcpToolCall', server: 's', tool: 't', arguments: {}, error: null, ...extra } });
  done({ status: 'failed', result: { content: [{ type: 'text', text: 'it broke' }] } });
  let r = last(id, 'user').message.content[0];
  assert.deepEqual([r.content, r.is_error], ['it broke', true]);
  done({ status: 'completed', result: { content: [{ type: 'text', text: 'a dot' }, { type: 'image', data: PNG, mimeType: 'image/png' }] } });
  r = (events.shownAfter(id, 0).at(-1)!.data as any).message.content[0]; // as the apps get it
  assert.equal(r.is_error, false);
  assert.deepEqual(r.content[0], { type: 'text', text: 'a dot' });
  assert.match(r.content[1].file, /^[0-9a-f-]{36}\.png$/);
});

test('the shell wrapper goes only when what is left is exactly the script', () => {
  const is = (cmd: string, want: string) => assert.equal(unwrapShell(cmd), want);
  is(`/bin/bash -lc 'touch a && sleep 3'`, 'touch a && sleep 3');
  is(`/bin/zsh -lc ls`, 'ls');
  is(`/bin/bash -lc "echo \\"it's "'$HOME" .'`, `echo "it's $HOME" .`); // as Codex 0.179 quoted it
  is(`/bin/bash -lc "printf '\\\\n' && sed -n '1,4p' a"`, `printf '\\n' && sed -n '1,4p' a`);
  is(`/bin/bash -lc "/bin/bash -lc 'x'"`, `/bin/bash -lc 'x'`);
  for (const as of [`/bin/bash -lc 'a' b`, `/bin/bash -lc 'a'; rm -rf x`, `/bin/bash -lc "echo $HOME"`, '/bin/bash -lc "`x`"', `/bin/bash -lc 'a`, `/bin/bash -lc ''`, `/bin/bash -c 'a'`,
    `/tmp/bin/bash -lc 'a'`, `X=1 /bin/bash -lc 'a'`, `npm test`, `/bin/bash -lc 'a' && b`]) is(as, as);
  const { id, threadId } = session();
  onRequest(fakeRpc().rpc, 1, 'item/commandExecution/requestApproval', { threadId, command: `/bin/bash -lc 'rm -rf build'` });
  assert.equal(last(id, 'relay_approval').input.command, 'rm -rf build');
});

test('thinking shows as Claude\'s does, unless it is empty; a sub-agent\'s stays out', () => {
  const { id, threadId } = session();
  const done = (thread: string, item: object) => onNotify('item/completed', { threadId: thread, turnId: 't', item: { type: 'reasoning', content: [], ...item } });
  done(threadId, { id: 'r0', summary: [] }); done(threadId, { id: 'r1', summary: [' '] });
  done(threadId, { id: 'r2', summary: ['**Plan**', 'Look first.'] });
  onNotify('item/completed', { threadId, turnId: 't', item: { id: 'a', type: 'subAgentActivity', kind: 'started', agentThreadId: `kid-${id}`, agentPath: 'x' } });
  done(`kid-${id}`, { id: 'r3', summary: ['hm'] });
  assert.deepEqual(log(id).filter((e) => e.type === 'assistant').map((e) => (e.data as any).message.content[0]).filter((b) => b.type !== 'tool_use'),
    [{ type: 'thinking', thinking: '**Plan**\n\nLook first.' }]);
});

test('a wait has a row that says until when, done when it is over or stopped', () => {
  const { id, threadId } = session(), at = new Date(2026, 0, 5, 14, 0).getTime();
  assert.equal(codex.waitsUntil({ startedAtMs: at, durationMs: 125 * 60_000 }, at), 'until 16:05 (2 h 5 min)');
  assert.equal(codex.waitsUntil({ startedAtMs: at, durationMs: 45_000 }, at), 'until 14:00 (45 s)');
  assert.match(codex.waitsUntil({ startedAtMs: at, durationMs: 24 * 3600_000 }, at), /^until Tue,? 6 Jan,? (at )?14:00 \(24 h\)$/);
  onNotify('turn/started', { threadId, turn: { id: 't' } });
  const wait = (n: string) => ({ id: n, type: 'sleep', durationMs: 1800_000, startedAtMs: at });
  onNotify('item/started', { threadId, turnId: 't', item: wait('s1') });
  assert.match(JSON.stringify(last(id, 'assistant').message.content), /"id":"s1","name":"Wait","input":\{"description":"until .*\(30 min\)"/);
  assert.equal(last(id, 'user'), undefined);
  onNotify('item/completed', { threadId, turnId: 't', item: { ...wait('s1'), completedAtMs: at + 60_000 } }); // woken by a message
  assert.equal(last(id, 'user').message.content[0].content, 'Waited 1 min');
  onNotify('item/started', { threadId, turnId: 't', item: wait('s2') });
  onNotify('turn/completed', { threadId, turn: { id: 't', status: 'interrupted' } });
  assert.deepEqual(log(id).filter((e) => e.type === 'user').map((e) => (e.data as any).message.content[0].tool_use_id), ['s1', 's2']);
});

test('a web search gets its row with its query and results; viewed and generated images show as pictures', () => {
  const { id, threadId } = session();
  const both = (start: object, end: object) => {
    onNotify('item/started', { threadId, item: start });
    onNotify('item/completed', { threadId, item: { ...start, ...end } });
    return { use: last(id, 'assistant').message.content[0], res: (events.shownAfter(id, 0).at(-1)!.data as any).message.content[0] };
  };
  const s = both({ id: 'w1', type: 'webSearch', query: '' }, { query: 'sqlite version', action: { type: 'search' }, results: [{ title: 'SQLite', url: 'https://sqlite.org', snippet: '3.54' }] });
  assert.deepEqual([s.use.input, s.res.content], [{ query: 'sqlite version' }, 'SQLite\nhttps://sqlite.org\n3.54']);
  assert.equal(both({ id: 'w2', type: 'webSearch', query: '' }, { action: { type: 'other' }, results: [{ url: 'https://sqlite.org/x' }] }).use.input.query, 'https://sqlite.org/x');
  const file = join(process.env.RELAY_DATA!, 'dot.png');
  writeFileSync(file, Buffer.from(PNG, 'base64'));
  const v = both({ id: 'i1', type: 'imageView', path: file }, {});
  assert.deepEqual([v.use.name, v.use.input.file_path], ['Read', file]);
  assert.match(v.res.content[0].file, /\.png$/);
  assert.equal(both({ id: 'i2', type: 'imageView', path: '/etc/passwd' }, {}).res.content, '/etc/passwd', 'not an image: named, not read');
  const g = both({ id: 'g1', type: 'imageGeneration', status: 'in_progress', result: '' }, { status: 'completed', result: PNG, revisedPrompt: 'a dot', savedPath: '/x/g1.png' });
  assert.match(g.res.content[0].file, /\.png$/);
  assert.equal(g.res.content[1].text, 'a dot\n\nSaved as /x/g1.png');
  assert.equal(both({ id: 'g2', type: 'imageGeneration', status: 'in_progress', result: '' }, { status: 'failed', failure: { type: 'usageLimitExceeded' } }).res.is_error, true);
});

test("Codex's to-do list is the pinned one", () => {
  const { id, threadId } = session();
  onNotify('turn/plan/updated', { threadId, plan: [{ step: 'a', status: 'completed' }, { step: 'b', status: 'inProgress' }, { step: 'c', status: 'pending' }] });
  assert.deepEqual(shownPlan(id), [{ content: 'a', status: 'completed' }, { content: 'b', status: 'in_progress' }, { content: 'c', status: 'pending' }]);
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
  sendPrompt(id, 'the build is done', 'child');
  assert.equal(waitingOn(id).length, 1, "a sub-session's report leaves it open");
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
  events.append(again.id, 'relay_prompt', { text: 'a sub-session reports', from: 'child' }); // no answer to it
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

  await t.test('a loaded thread keeps its settings, and the effort of the user\'s config', async () => {
    const { id } = session('auto'), threadId = randomUUID();
    sessions.update(id, { sdk_session_id: threadId });
    answer = (m) => (m === 'thread/resume' ? { thread: { id: threadId }, reasoningEffort: 'medium' } : {});
    await codex.send(id, 'hi', []);
    assert.equal(of('thread/resume', threadId)[0].approvalsReviewer, undefined, 'its settings stay as they are');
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

  await t.test('a message sent while a rewind runs waits for it, and stays in the chat', async () => {
    const { id, threadId } = session();
    sendPrompt(id, 'one');
    await settled(() => of('turn/start', threadId).length === 1 && sessions.get(id)!.status === 'idle');
    const row = log(id).find((e) => e.type === 'relay_prompt')!;
    answer = (m) => (m === 'thread/turns/list' ? { data: [userTurn('t1', [(row.data as any).cid, 'one'])] } : {});
    const r = rewind(id, row.seq, false, rewinders);
    sendPrompt(id, 'from the other phone');
    await assert.rejects(rewind(id, row.seq, false, rewinders), /Already rewinding/);
    await r;
    await settled(() => of('turn/start', threadId).length === 2);
    assert.deepEqual(calls.filter((c) => c.params?.threadId === threadId && /revert|turn\/start/.test(c.method)).map((c) => c.method), ['turn/start', 'thread/revert', 'turn/start']);
    assert.deepEqual(log(id).filter((e) => /relay_(prompt|rewind)/.test(e.type)).map((e) => (e.data as any).text), ['one', 'one', 'from the other phone']);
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

const unix = process.platform === 'win32' && 'the stand-in Codex needs a unix socket';
const outsideThread = (over: object = {}) => ({ id: randomUUID(), cwd: HOME, preview: 'Fix the bug', name: null, originator: 'codex-tui', source: 'vscode', status: { type: 'notLoaded' },
  parentThreadId: null, ephemeral: false, model: 'gpt-old', modelProvider: 'openai', reasoningEffort: 'low', updatedAt: 1000, ...over });

test('Codex sessions from outside: none without Codex history, not Relay\'s or a sub-agent\'s, searched by title, folder and text, and a slow Codex is left out', { skip: unix }, async () => {
  const n = calls.length;
  assert.deepEqual(await codex.outsideThreads('', new Set()), []);
  assert.equal(await codex.bringIn(randomUUID()), null);
  assert.equal(calls.length, n, 'Codex never ran here: not asked');
  mkdirSync(join(HOME, 'sessions'));

  const mine = outsideThread({ name: 'Pears', updatedAt: 3000 }), known = outsideThread();
  const all = [mine, known, outsideThread({ originator: 'relay' }), outsideThread({ parentThreadId: 'p' }), outsideThread({ ephemeral: true }), outsideThread({ cwd: '/etc' })];
  const text = outsideThread({ originator: 'Codex Desktop' }), noise = outsideThread();
  answer = (m, p) => (m === 'thread/list' ? (p.cursor ? { data: [text], nextCursor: null } : { data: all, nextCursor: 'two' })
    : m === 'thread/search' && p.searchTerm === 'apples' ? { data: [{ thread: text, snippet: 'about  apples' }, { thread: noise, snippet: '<environment_context> apples' }] } : {});
  const list = await codex.outsideThreads('', new Set([known.id]));
  assert.deepEqual(list.map((t) => [t.id, t.agent, t.title, t.source, t.updated_at, t.open_in]),
    [[mine.id, 'codex', 'Pears', 'Codex · Terminal', 3000_000, null], [text.id, 'codex', 'Fix the bug', 'Codex · Desktop app', 1000_000, null]]);
  assert.deepEqual((await codex.outsideThreads('PEARS', new Set())).map((t) => t.id), [mine.id]);
  // as thread/search answers: whatever matched there
  answer = ((was) => (m: string, p: any) => (m === 'thread/list' ? { data: all, nextCursor: null } : was(m, p)))(answer);
  assert.deepEqual((await codex.outsideThreads('apples', new Set())).map((t) => [t.id, t.snippet]), [[text.id, 'about apples']]);
  answer = () => { throw new Error('broken'); };
  assert.deepEqual(await codex.outsideThreads('', new Set()), []);
  answer = () => { for (const end = Date.now() + 20; Date.now() < end;); return { data: [mine], nextCursor: null }; };
  assert.deepEqual(await codex.outsideThreads('', new Set(), 60, 0), [], 'too slow');
  await new Promise((r) => setTimeout(r, 200));
  assert.equal((await codex.outsideThreads('', new Set())).length, 1, 'answered since');
});

test('bringing a Codex session in: its conversation, with the settings it has; one open elsewhere only as a copy', { skip: unix }, async () => {
  mkdirSync(join(HOME, 'sessions'), { recursive: true });
  const t = outsideThread(), fork = randomUUID();
  const turns = [{ id: 't1', status: 'completed', durationMs: 5, items: [
    { type: 'userMessage', id: 'u1', clientId: null, content: [{ type: 'text', text: 'hi' }, { type: 'image', url: 'data:image/png;base64,iVBORw0KGgo=' }] },
    { type: 'commandExecution', id: 'c1', command: 'ls', status: 'completed', exitCode: 0, aggregatedOutput: 'a' },
    { type: 'subAgentActivity', id: 's1', kind: 'started', agentThreadId: 'kid', agentPath: 'helper' },
    { type: 'reasoning', id: 'r0', summary: [], content: [] }, { type: 'reasoning', id: 'r1', summary: ['Hm'], content: [] },
    { type: 'agentMessage', id: 'm1', text: 'hello', questions: [{ title: 'Which?', options: [] }] }] }];
  let open = true;
  answer = (m) => {
    if (m === 'thread/read') return { thread: t };
    if (m === 'thread/resume' && open) throw new Error(`thread ${t.id} already has an active writer`);
    const own = { model: 'gpt-old', modelProvider: 'openai', reasoningEffort: 'low', approvalPolicy: 'never', approvalsReviewer: 'user', sandbox: { type: 'readOnly' }, collaborationMode: { mode: 'default' } };
    if (m === 'thread/resume') return { ...own, thread: { id: t.id, status: { type: 'idle' } } };
    if (m === 'thread/fork') return { ...own, thread: { id: fork } };
    return m === 'thread/turns/list' ? { data: turns, nextCursor: null } : { data: [] };
  };
  await assert.rejects(codex.bringIn(t.id), (e: any) => e.statusCode === 409 && /still open/.test(e.message));
  assert.equal(sessions.bySdk(t.id), undefined);

  const copy = (await codex.bringIn(t.id, true))!;
  assert.equal(copy.sdk_session_id, fork);
  assert.equal(calls.filter((c) => c.method === 'thread/delete').length, 0);
  open = false;
  const from = calls.length;
  const [s, twice] = await Promise.all([codex.bringIn(t.id), codex.bringIn(t.id)]);
  assert.equal(s!.id, twice!.id);
  assert.deepEqual([s!.agent, s!.sdk_session_id, s!.permission_mode, s!.title], ['codex', t.id, 'default', 'Fix the bug']);
  for (const p of [calls.find((c) => c.method === 'thread/fork')!.params, calls.slice(from).find((c) => c.method === 'thread/resume')!.params])
    assert.deepEqual([p.sandbox, p.approvalPolicy, p.approvalsReviewer, p.runtimeWorkspaceRoots], [undefined, undefined, undefined, undefined], 'left as they are');
  const ev = log(s!.id);
  assert.deepEqual(ev.map((e) => e.type), ['relay_prompt', 'assistant', 'user', 'assistant', 'user', 'assistant', 'assistant', 'result']);
  assert.equal((ev[0].data as any).images.length, 1);
  assert.equal(waitingOn(s!.id).length, 0, 'an old question asks nothing now');
  assert.equal((ev.at(-1)!.data as any).result, 'hello');
  assert.equal((await codex.bringIn(t.id))!.id, s!.id);
});

test('which sessions the Codex desktop app has open: those used since it connected, but not in a terminal', () => {
  const a = randomUUID(), b = randomUUID(), c = randomUUID(), at = { [a]: 100, [b]: 300, [c]: 300 };
  const look = (since: number, ...terminal: string[]) => codex.onDesktop(since, new Set(terminal), Object.entries(at).map(([id, n]) => ({ id, at: n })));
  assert.deepEqual(look(Infinity), [], 'not connected');
  assert.deepEqual(look(200, c), [b], 'a is from before, c a terminal has');
  assert.deepEqual(look(200), [b], 'that terminal closed');
  at[c] = 400;
  assert.deepEqual(look(200), [b, c], 'then the desktop app went on with it');
});

test('which session a Codex terminal has open: the one it was started on, or used since, and it can move on', () => {
  const a = randomUUID(), b = randomUUID(), c = randomUUID(), at = { [a]: 100, [b]: 0, [c]: 0 };
  const look = (...tuis: [pid: string, since: number, ...args: string[]][]) =>
    [...codex.opened(tuis.map(([pid, since, ...args]) => ({ pid, cwd: '/w', args, since })), Object.entries(at).map(([id, n]) => ({ id, cwd: '/w', at: n })))].sort();
  const are = (...ids: string[]) => ids.sort();
  assert.deepEqual(look(), []);
  assert.deepEqual(look(['1', 200]), [], 'used before that terminal opened: not its');
  at[a] = 210;
  assert.deepEqual(look(['1', 200]), [a]);
  assert.deepEqual(look(['1', 200], ['2', 300, 'resume', b]), are(a, b), 'by its id, unused so far');
  at[b] = 400;
  assert.deepEqual(look(['1', 200], ['2', 300, 'resume', b]), are(a, b));
  at[b] = 450;
  assert.deepEqual(look(['1', 200]), [a], 'closed: the other terminal does not take its session over');
  at[c] = 500;
  assert.deepEqual(look(['1', 200]), [c], '/new');
  assert.deepEqual(look(['1', 200], ['3', 600, 'resume', c]), [c], 'two on one');
  assert.deepEqual(look(['3', 600, 'resume', c]), [c]);
  assert.deepEqual(look(), []);
  const beside = (id: string, n: number, cwd = '/w') => [...codex.opened([{ pid: '4', cwd, args: [], since: 700 }], [{ id: a, cwd: '/w', at: 710 }, { id, cwd: '/w', at: n }], true)];
  assert.deepEqual(beside(b, 0, '/other'), [], 'with the desktop app connected, one in another folder may be its');
  assert.deepEqual(beside(b, 0), [a]);
  assert.deepEqual(beside(b, 800), [a], 'and a terminal keeps what it has');
  assert.deepEqual(look(), []);
});
