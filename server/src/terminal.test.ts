import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(homedir(), '.relay-projects-test-'));
process.env.RELAY_CLAUDE_PROJECTS = root;
const running = mkdtempSync(join(homedir(), '.relay-sessions-test-'));
process.env.RELAY_CLAUDE_SESSIONS = running;
const { outsideSessions, outsideSession, outsideEvents, transcriptEvents, modelAlias, openElsewhere, procList, resumedIn } = await import('./terminal.ts');

const line = (o: object) => JSON.stringify(o);
function session(id: string, entrypoint: string, prompt: string, reply: string) {
  const base = { sessionId: id, cwd: homedir(), entrypoint, isSidechain: false };
  return [
    line({ ...base, type: 'user', message: { role: 'user', content: '<command-name>/clear</command-name>' } }),
    line({ ...base, type: 'user', message: { role: 'user', content: prompt } }),
    line({ ...base, type: 'assistant', message: { model: 'claude-sonnet-5-5', role: 'assistant', content: [{ type: 'text', text: reply }, { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }] } }),
    line({ ...base, type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'a.txt' }] } }),
    line({ ...base, type: 'user', isSidechain: true, message: { role: 'user', content: 'subagent noise' } }),
    line({ type: 'ai-title', aiTitle: `Title ${id}`, sessionId: id }),
    ...(id === 'aaa' ? [line({ type: 'custom-title', customTitle: 'Payroll fixes', sessionId: id })] : []),
  ].join('\n') + '\n'; // Claude Code ends every line: an unended one is still being written
}

test('outside sessions: listed, filtered, searched and converted', async () => {
  try {
    mkdirSync(join(root, 'proj'));
    writeFileSync(join(root, 'proj', 'aaa.jsonl'), session('aaa', 'claude-desktop', 'fix the payroll export', 'Done, the export works.'));
    writeFileSync(join(root, 'proj', 'bbb.jsonl'), session('bbb', 'sdk-ts', 'made by relay', 'ok'));
    writeFileSync(join(root, 'proj', 'ccc.jsonl'), session('ccc', 'cli', 'hello', 'hi there'));
    // A continued session's file starts with lines copied from its parent, carrying the parent's sessionId.
    writeFileSync(join(root, 'proj', 'ddd.jsonl'), session('ccc', 'cli', 'hello', 'hi there'));

    const all = await outsideSessions('', new Set());
    assert.deepEqual(all.map((s) => s.id).sort(), ['aaa', 'ccc', 'ddd']); // sdk-ts skipped, ids from file names
    assert.equal(all.find((s) => s.id === 'aaa')!.source, 'Desktop app');
    assert.equal(all.find((s) => s.id === 'ccc')!.title, 'Title ccc');
    assert.equal(all.find((s) => s.id === 'aaa')!.title, 'Payroll fixes'); // a rename wins over the generated title
    assert.deepEqual((await outsideSessions('', new Set(['ccc']))).map((s) => s.id).sort(), ['aaa', 'ddd']); // already in Relay

    const hit = await outsideSessions('EXPORT works', new Set());
    assert.deepEqual(hit.map((s) => s.id), ['aaa']);
    assert.match(hit[0].snippet!, /export works/);
    assert.equal((await outsideSessions('subagent noise', new Set())).length, 0);

    const ev = await outsideEvents((await outsideSession('aaa'))!);
    assert.deepEqual(ev.map((e) => e.type), ['relay_prompt', 'relay_prompt', 'assistant', 'user', 'relay_title']);
    assert.deepEqual(ev.slice(0, 2).map((e) => e.data.text), ['/clear', 'fix the payroll export']); // a slash command shows as typed
    assert.equal(modelAlias('claude-sonnet-5-5'), 'sonnet');
    assert.equal(modelAlias(null), 'opus');
  } finally { rmSync(root, { recursive: true }); }
});

test('images pasted into a prompt come along; wrapped ones and tool results stay out', () => {
  const img = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBO' } };
  const user = (content: unknown) => line({ type: 'user', message: { role: 'user', content } });
  const ev = transcriptEvents([
    user([img, { type: 'text', text: 'why is this broken?' }]),
    user([img]), // an image alone
    user([img, { type: 'text', text: '<system-reminder>x</system-reminder>' }]),
    user([{ type: 'tool_result', tool_use_id: 't', content: [img] }]),
  ].join('\n'), 'x');
  assert.deepEqual(ev.map((e) => [e.type, e.data.text ?? null, e.images?.length ?? 0]),
    [['relay_prompt', 'why is this broken?', 1], ['relay_prompt', '', 1], ['user', null, 0]]);
  assert.deepEqual(ev[0].images![0], { media_type: 'image/png', data: 'iVBO' });
});

test('a prompt typed while a turn ran (queued_command) shows; ones a mod or a task queued stay out', () => {
  const q = (origin: string, prompt: string, commandMode = 'prompt') =>
    line({ type: 'attachment', attachment: { type: 'queued_command', prompt, commandMode, origin: { kind: origin } } });
  const done = '<task-notification>\n<task-id>a1</task-id>\n<tool-use-id>toolu_1</tool-use-id>\n<status>completed</status>\n<summary>Agent finished</summary>\n</task-notification>';
  const ev = transcriptEvents([q('human', "don't release it yet"), q('plugin', 'from the phone'), q('human', '/compact', 'slash'), q('task-notification', 'done'),
    q('task-notification', done, 'task-notification')].join('\n'), 'x');
  // A background agent that ended mid-turn: its notice comes as a queued_command too, and ends the task.
  assert.deepEqual(ev.map((e) => e.data), [{ text: "don't release it yet", from: 'user' },
    { type: 'system', subtype: 'task_notification', task_id: 'a1', tool_use_id: 'toolu_1', status: 'completed', summary: 'Agent finished' }]);
});

test('a session open in a terminal or the desktop app is found without --resume (the registry)', async () => {
  const reg = (pid: number, sessionId: string, entrypoint: string) =>
    writeFileSync(join(running, `${pid}.json`), JSON.stringify({ pid, sessionId, entrypoint, kind: 'interactive' }));
  reg(process.pid, 'plain-claude', 'cli');                // started with `claude`, 11 hours ago
  reg(process.ppid, 'from-desktop', 'claude-desktop');
  reg(2 ** 22 + 7, 'crashed', 'cli');                      // its process is gone
  writeFileSync(join(running, '1.json'), JSON.stringify({ pid: process.pid, sessionId: 'relays-own', entrypoint: 'sdk-ts' }));
  writeFileSync(join(running, '2.json'), '{"pid": ');      // half-written
  await new Promise((r) => setTimeout(r, 3100)); // past the earlier test's cached look
  const open = await openElsewhere();
  assert.equal(open.get('plain-claude'), 'terminal');
  assert.equal(open.get('from-desktop'), 'desktop app');
  assert.equal(open.has('crashed'), false);
  assert.equal(open.has('relays-own'), false);
  rmSync(running, { recursive: true, force: true });
});

test('what the computer shows beyond prompts and replies: commands, their output, compactions, stops, renames, agents', () => {
  const u = (content: unknown, extra = {}) => line({ type: 'user', message: { role: 'user', content }, ...extra });
  const raw = [
    u('<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args>sonnet</command-args>'),
    u('<local-command-stdout>Set model to sonnet</local-command-stdout>'),
    line({ type: 'system', subtype: 'local_command', content: '<local-command-stdout>## Context Usage</local-command-stdout>' }),
    u('<bash-input>echo hi</bash-input>'),
    u('<bash-stdout>hi</bash-stdout><bash-stderr></bash-stderr>'),
    line({ type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted' }),
    u('This session is being continued from a previous conversation…', { isCompactSummary: true }),
    u([{ type: 'text', text: '[Request interrupted by user]' }]),
    u('<command-name>/rename</command-name>\n<command-message>rename</command-message>\n<command-args>Payroll v2</command-args>'),
    line({ type: 'custom-title', customTitle: 'Payroll v2' }),
    line({ type: 'system', subtype: 'local_command', content: '<local-command-stdout>Session renamed to: Payroll v2</local-command-stdout>' }),
    u('<local-command-stdout>Session renamed to: Payroll v2</local-command-stdout>'),
    line({ type: 'attachment', attachment: { type: 'hook_system_message', content: 'Claude Desktop didn\'t respond.' } }),
    line({ type: 'system', subtype: 'api_error', error: { formatted: 'Can\'t reach the API server' }, retryAttempt: 1, maxRetries: 10 }),
    u([{ type: 'tool_result', tool_use_id: 'tu9', content: 'launched' }], { toolUseResult: { status: 'async_launched', agentId: 'ag1', description: 'Look around' } }),
    line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tb1', name: 'Bash', input: { command: 'npm run dev', description: 'Start dev server', run_in_background: true } }] } }),
    u([{ type: 'tool_result', tool_use_id: 'tb1', content: 'started' }], { toolUseResult: { backgroundTaskId: 'b1' } }),
    u('<task-notification>\n<task-id>ag1</task-id>\n<status>completed</status>\n<summary>Agent "Look around" finished</summary>\n</task-notification>'),
  ].join('\n');
  const got = transcriptEvents(raw, 's').map((e) => [e.type, e.data.text ?? e.data.title ?? e.data.message?.content ?? e.data.state ?? e.data.subtype ?? e.data.message]);
  assert.deepEqual(got.map((g) => g[0] === 'user' && Array.isArray(g[1]) ? ['user', 'tool_result'] : g), [
    ['relay_prompt', '/model sonnet'],
    ['user', '<local-command-stdout>Set model to sonnet</local-command-stdout>'],
    ['user', '<local-command-stdout>## Context Usage</local-command-stdout>'],
    ['relay_prompt', '!echo hi'],
    ['user', '<local-command-stdout>hi</local-command-stdout>'],
    ['relay_compact', 'success'],
    ['result', 'error_during_execution'],
    ['relay_title', 'Payroll v2'],
    ['relay_error', 'Claude Desktop didn\'t respond.'],
    ['user', 'tool_result'],
    ['system', 'task_started'],
    ['assistant', [{ type: 'tool_use', id: 'tb1', name: 'Bash', input: { command: 'npm run dev', description: 'Start dev server', run_in_background: true } }]],
    ['user', 'tool_result'],
    ['system', 'task_started'],
    ['system', 'task_notification'],
  ]);
  const shell = transcriptEvents(raw, 's').filter((e) => e.data.subtype === 'task_started').map((e) => [e.data.task_id, e.data.task_type, e.data.description]);
  assert.deepEqual(shell, [['ag1', 'local_agent', 'Look around'], ['b1', 'local_bash', 'Start dev server']]);
});

test("a reply typed in the desktop app after one of its notes (a session it started finished) is the person's prompt", () => {
  const note = '<system-reminder>\nThe session "t" you started finished a turn.\n</system-reminder>\n\n';
  const u = (content: unknown) => JSON.stringify({ type: 'user', message: { role: 'user', content } });
  const ev = transcriptEvents([u([{ type: 'text', text: note }, { type: 'text', text: 'Yes, fix them' }]), u(note + 'Leave it'), u(note)].join('\n'), 'x');
  assert.deepEqual(ev.map((e) => e.data), [{ text: 'Yes, fix them', from: 'user' }, { text: 'Leave it', from: 'user' }]);
});

test('older Claude Code is found by --resume in the process list: ps on Linux/macOS, Win32_Process on Windows', () => {
  assert.equal(procList('linux')[0], 'ps');
  assert.equal(procList('darwin')[0], 'ps');
  assert.equal(procList('win32')[0], 'powershell');
  assert.match(procList('win32')[1].at(-1)!, /Win32_Process.*ParentProcessId.*CommandLine/);
  const a = '11111111-2222-3333-4444-555555555555', b = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', c = '99999999-8888-7777-6666-555555555555';
  const ps = [
    `  812 /home/u/.local/bin/claude --resume ${a}`,
    ` 4000 /opt/Claude/claude-code/ccd-cli/claude --resume=${b} --output-format stream-json`,
    ` 4242 /home/u/.local/bin/claude --resume ${c}`, // Relay's own child
    '    1 /sbin/init',
  ].join('\n');
  assert.deepEqual([...resumedIn(ps, 4242)], [[a, 'terminal'], [b, 'desktop app']]);
  // PowerShell: CRLF lines, quoted args, processes with no command line (System, Idle).
  const win = [
    '0 ',
    '4 ',
    `6120 "C:\\Users\\u\\.local\\bin\\claude.exe" --resume "${a}"`,
    `7000 C:\\Users\\u\\AppData\\Local\\AnthropicClaude\\ccd-cli\\claude.exe --resume ${b}`,
    `4242 "C:\\Users\\u\\.local\\bin\\claude.exe" --resume ${c}`,
    '',
  ].join('\r\n');
  assert.deepEqual([...resumedIn(win, 4242)], [[a, 'terminal'], [b, 'desktop app']]);
  assert.equal(resumedIn('').size, 0); // command missing or failed: registry only
});

test('a Monitor started on the computer is a running task until it ends; what it reports meanwhile is no end, and no prompt', () => {
  const u = (content: unknown, extra = {}) => line({ type: 'user', message: { role: 'user', content }, ...extra });
  const start = (n: number) => [
    line({ type: 'assistant', message: { content: [{ type: 'tool_use', id: `tm${n}`, name: 'Monitor', input: { command: 'tail -f x.log', description: 'errors in x.log' } }] } }),
    u([{ type: 'tool_result', tool_use_id: `tm${n}`, content: 'Monitor started' }], { toolUseResult: { taskId: `m${n}`, timeoutMs: 600000, persistent: false } })];
  const said = (n: number, event: string, status = '') => u(`<task-notification>\n<task-id>m${n}</task-id>\n${status}<summary>Monitor event: "errors in x.log"</summary>\n<event>${event}</event>\n</task-notification>`);
  const ev = transcriptEvents([...start(1), said(1, 'boom'), ...start(2), said(1, '[Monitor expired after 10m with 1 events delivered. Restart it.]'), said(2, 'last', '<status>completed</status>\n'),
    // Another tool's result with a taskId (TaskStop, TaskUpdate) starts nothing.
    u([{ type: 'tool_result', tool_use_id: 'x', content: 'ok' }], { toolUseResult: { taskId: '3', success: true } })].join('\n'), 's');
  assert.deepEqual(ev.filter((e) => e.type === 'system').map((e) => [e.data.subtype, e.data.task_id, e.data.task_type ?? e.data.status, e.data.description]), [
    ['task_started', 'm1', 'local_bash', 'errors in x.log'], ['task_started', 'm2', 'local_bash', 'errors in x.log'], ['task_notification', 'm1', 'completed', undefined], ['task_notification', 'm2', 'completed', undefined]]);
  assert.ok(!ev.some((e) => e.type === 'relay_prompt'));
});
