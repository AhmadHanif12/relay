import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

process.env.RELAY_DATA = mkdtempSync(join(tmpdir(), 'relay-db-'));
process.env.CODEX_BIN = 'false'; // a send that reaches Codex fails fast instead of starting a real one
const codex = await import('./codex.ts');
const { answerApproval } = await import('./runner.ts');
const { sessions, events } = await import('./db.ts');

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

test('a plan-mode turn ends in a plan card; approving switches mode and starts the work', () => {
  const { id, threadId } = session('plan');
  onNotify('turn/started', { threadId, turn: { id: 'u1' } });
  onNotify('item/completed', { threadId, item: { id: 'm1', type: 'agentMessage', text: '1. Add table\n2. Wire API' } });
  onNotify('turn/completed', { threadId, turn: { status: 'completed' } });
  const card = last(id, 'relay_approval');
  assert.deepEqual([card.tool, card.input.plan], ['ExitPlanMode', '1. Add table\n2. Wire API']);
  assert.ok(answerApproval(id, card.id, { decision: 'allow', mode: 'default' }));
  assert.equal(sessions.get(id)!.permission_mode, 'default');
  assert.match(last(id, 'relay_prompt').text, /plan is approved/);
});
