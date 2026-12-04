import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

process.env.RELAY_DATA = mkdtempSync(join(tmpdir(), 'relay-plan-'));
process.env.CLAUDE_BIN = '/bin/false';
const { sessions, events } = await import('./db.ts');
const { emit } = await import('./runner.ts');
const { shownPlan, planOf } = await import('./plan.ts');

/** A task-list call and its result, as the transcript has them. */
const call = (id: string, name: string, input: unknown, result = 'ok', is_error = false) => {
  const use = randomUUID();
  emit(id, 'assistant', { message: { content: [{ type: 'tool_use', id: use, name, input }] } });
  emit(id, 'user', { message: { content: [{ type: 'tool_result', tool_use_id: use, content: result, ...(is_error && { is_error }) }] } });
};
const session = () => {
  const id = randomUUID();
  sessions.create({ id, cwd: tmpdir(), title: 't', model: 'opus', permission_mode: 'default', effort: null, compact_window: null });
  return id;
};
const statuses = (id: string) => shownPlan(id)?.map((s) => `${s.content}:${s.status}`);

test('CLI tasks: created, updated by id, deleted; a finished list goes once the user moves on', () => {
  const id = session();
  call(id, 'TaskCreate', { subject: 'a' });
  call(id, 'TaskCreate', { subject: 'b' }, 'Task #2 created successfully: b');
  call(id, 'TaskCreate', { subject: 'c' });
  call(id, 'TaskUpdate', { taskId: '1', status: 'in_progress' });
  call(id, 'TaskUpdate', { taskId: '3', status: 'deleted' });
  assert.deepEqual(statuses(id), ['a:in_progress', 'b:pending']);
  call(id, 'TaskUpdate', { taskId: '1', status: 'completed' });
  call(id, 'TaskUpdate', { taskId: '2', status: 'completed' });
  assert.deepEqual(statuses(id), ['a:completed', 'b:completed'], 'still shown: the user has not moved on');
  emit(id, 'relay_prompt', { text: 'next', from: 'user' });
  assert.equal(shownPlan(id), null);
  call(id, 'TaskCreate', { subject: 'd' });
  call(id, 'TaskUpdate', { taskId: '4', status: 'in_progress' });
  assert.deepEqual(statuses(id), ['d:in_progress'], 'a new list, ids counted on');
  assert.equal(events.after(id, 0).filter((e) => e.type === 'relay_plan').length, 9, 'one event per change');
});

test('a call that failed (blocked by a hook, rejected) changes nothing; items may come as a JSON string', () => {
  const id = session();
  call(id, 'mcp__ccd_turn__update_plan', { items: JSON.stringify([{ content: 'one', status: 'in_progress' }, { content: 'two', status: 'pending' }]) });
  call(id, 'mcp__ccd_turn__update_plan', { advance: true }, 'PreToolUse hook error: no open task list', true);
  call(id, 'mcp__ccd_turn__update_plan', { items: [{ content: 'other', status: 'pending' }] }, 'items also needs scope', true);
  assert.deepEqual(statuses(id), ['one:in_progress', 'two:pending']);
});

test('desktop update_plan: whole list, advance, done/start, wrap_up ticks the last one', () => {
  const id = session();
  call(id, 'mcp__ccd_turn__update_plan', { items: [{ content: 'one', status: 'in_progress' }, { content: 'two', status: 'pending' }, { content: 'three', status: 'pending' }] });
  call(id, 'mcp__ccd_turn__update_plan', { advance: true });
  assert.deepEqual(statuses(id), ['one:completed', 'two:in_progress', 'three:pending']);
  call(id, 'mcp__ccd_turn__update_plan', { done: [2], start: 3 });
  call(id, 'mcp__ccd_turn__wrap_up', { recap: 'r' });
  assert.deepEqual(statuses(id), ['one:completed', 'two:completed', 'three:completed']);
  // A turn that wraps up with steps never started: the list closes, it doesn't stay pinned at "1/2".
  call(id, 'mcp__ccd_turn__update_plan', { items: [{ content: 'find', status: 'in_progress' }, { content: 'link', status: 'pending' }] });
  call(id, 'mcp__ccd_turn__wrap_up', { recap: 'r' });
  assert.deepEqual(statuses(id), ['find:completed', 'link:completed']);
});

test('TodoWrite replaces the list; a subagent\'s list is not the session\'s', () => {
  const id = session();
  call(id, 'TodoWrite', { todos: [{ content: 'x', status: 'pending' }] });
  emit(id, 'assistant', { message: { content: [{ type: 'tool_use', id: 'sub1', name: 'TodoWrite', input: { todos: [{ content: 'sub', status: 'pending' }] } }] }, parent_tool_use_id: 't1' });
  emit(id, 'user', { message: { content: [{ type: 'tool_result', tool_use_id: 'sub1', content: 'ok' }] }, parent_tool_use_id: 't1' });
  assert.deepEqual(statuses(id), ['x:pending']);
});

test('a session brought in before relay_plan existed rebuilds its list from history', () => {
  const id = session();
  for (const [n, subject] of [[7, 'old'], [8, 'older']] as const) {
    events.append(id, 'assistant', { message: { content: [{ type: 'tool_use', id: `h${n}`, name: 'TaskCreate', input: { subject } }] } });
    events.append(id, 'user', { message: { content: [{ type: 'tool_result', tool_use_id: `h${n}`, content: `Task #${n} created successfully` }] } });
  }
  assert.deepEqual(planOf(id).steps.map((s) => s.id), ['7', '8'], 'ids from the results');
  call(id, 'TaskUpdate', { taskId: '8', status: 'in_progress' });
  assert.deepEqual(statuses(id), ['old:pending', 'older:in_progress']);
});
