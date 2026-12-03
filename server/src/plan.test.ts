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

const call = (name: string, input: unknown) => ({ message: { content: [{ type: 'tool_use', id: randomUUID(), name, input }] } });
const session = () => {
  const id = randomUUID();
  sessions.create({ id, cwd: tmpdir(), title: 't', model: 'opus', permission_mode: 'default', effort: null, compact_window: null });
  return id;
};
const statuses = (id: string) => shownPlan(id)?.map((s) => `${s.content}:${s.status}`);

test('CLI tasks: created, updated by id, deleted; a finished list goes once the user moves on', () => {
  const id = session();
  emit(id, 'assistant', call('TaskCreate', { subject: 'a' }));
  emit(id, 'assistant', { message: { content: [{ type: 'text', text: 'x' }, { type: 'tool_use', id: 'u', name: 'TaskCreate', input: { subject: 'b' } }] } });
  emit(id, 'assistant', call('TaskCreate', { subject: 'c' }));
  emit(id, 'assistant', call('TaskUpdate', { taskId: '1', status: 'in_progress' }));
  emit(id, 'assistant', call('TaskUpdate', { taskId: '3', status: 'deleted' }));
  assert.deepEqual(statuses(id), ['a:in_progress', 'b:pending']);
  emit(id, 'assistant', call('TaskUpdate', { taskId: '1', status: 'completed' }));
  emit(id, 'assistant', call('TaskUpdate', { taskId: '2', status: 'completed' }));
  assert.deepEqual(statuses(id), ['a:completed', 'b:completed'], 'still shown: the user has not moved on');
  emit(id, 'relay_prompt', { text: 'next', from: 'user' });
  assert.equal(shownPlan(id), null);
  emit(id, 'assistant', call('TaskCreate', { subject: 'd' }));
  emit(id, 'assistant', call('TaskUpdate', { taskId: '4', status: 'in_progress' }));
  assert.deepEqual(statuses(id), ['d:in_progress'], 'a new list, ids counted on');
  assert.equal(events.after(id, 0).filter((e) => e.type === 'relay_plan').length, 9, 'one event per change');
});

test('desktop update_plan: whole list, advance, done/start, wrap_up ticks the last one', () => {
  const id = session();
  emit(id, 'assistant', call('mcp__ccd_turn__update_plan', { items: [{ content: 'one', status: 'in_progress' }, { content: 'two', status: 'pending' }, { content: 'three', status: 'pending' }] }));
  emit(id, 'assistant', call('mcp__ccd_turn__update_plan', { advance: true }));
  assert.deepEqual(statuses(id), ['one:completed', 'two:in_progress', 'three:pending']);
  emit(id, 'assistant', call('mcp__ccd_turn__update_plan', { done: [2], start: 3 }));
  emit(id, 'assistant', call('mcp__ccd_turn__wrap_up', { recap: 'r' }));
  assert.deepEqual(statuses(id), ['one:completed', 'two:completed', 'three:completed']);
});

test('TodoWrite replaces the list; a subagent\'s list is not the session\'s', () => {
  const id = session();
  emit(id, 'assistant', call('TodoWrite', { todos: [{ content: 'x', status: 'pending' }] }));
  emit(id, 'assistant', { ...call('TodoWrite', { todos: [{ content: 'sub', status: 'pending' }] }), parent_tool_use_id: 't1' });
  assert.deepEqual(statuses(id), ['x:pending']);
});

test('a session brought in before relay_plan existed rebuilds its list from history', () => {
  const id = session();
  events.append(id, 'assistant', call('TaskCreate', { subject: 'old' }));
  events.append(id, 'assistant', call('TaskCreate', { subject: 'older' }));
  assert.deepEqual(planOf(id).steps.map((s) => s.id), ['1', '2']);
  emit(id, 'assistant', call('TaskUpdate', { taskId: '2', status: 'in_progress' }));
  assert.deepEqual(statuses(id), ['old:pending', 'older:in_progress']);
});
