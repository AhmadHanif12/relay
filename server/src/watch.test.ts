import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.RELAY_DATA = mkdtempSync(join(tmpdir(), 'relay-db-')); // before any import opens the database
const root = mkdtempSync(join(tmpdir(), 'relay-projects-'));
process.env.RELAY_CLAUDE_PROJECTS = root;
const { fileTasks, withFileTasks, workflowDetail, byTime } = await import('./watch.ts');

test('workflows and subagents run outside Relay are read from their files', async () => {
  const s = join(root, 'p', 'www');
  const run = join(s, 'subagents', 'workflows', 'wf_1');
  mkdirSync(run, { recursive: true });
  mkdirSync(join(s, 'workflows', 'scripts'), { recursive: true });
  writeFileSync(join(root, 'p', 'www.jsonl'), '{}\n');
  writeFileSync(join(s, 'workflows', 'scripts', 'probe-wf_1.js'), "export const meta = { name: 'probe', description: 'Check things', phases: [{ title: 'Scan' }, { title: 'Fix' }] }");
  writeFileSync(join(run, 'journal.jsonl'), [
    { type: 'launched' }, { type: 'started', agentId: 'a1', label: 'one', phase: 'Scan' }, { type: 'started', agentId: 'a2', label: 'two', phase: 'Scan' },
    { type: 'result', agentId: 'a1', result: 'ok' }].map((j) => JSON.stringify(j)).join('\n') + '\n');
  writeFileSync(join(s, 'subagents', 'agent-b1.meta.json'), JSON.stringify({ agentType: 'Explore', description: 'Look around', toolUseId: 'tu1', finished: true }));
  writeFileSync(join(s, 'subagents', 'agent-b1.jsonl'), '{}\n');

  const t = await fileTasks('www', false);
  const by = (id: string) => t.find((x) => x.id === id)!;
  assert.deepEqual([by('wf_1').status, by('wf_1').description, by('wf_1').summary], ['running', 'Check things', '1 of 2 agents done']);
  assert.deepEqual([by('a1').status, by('a1').description, by('a1').summary], ['completed', 'Scan: one', 'ok']);
  assert.equal(by('a2').status, 'running');
  assert.deepEqual([by('b1').status, by('b1').subagentType], ['completed', 'Explore']);

  // Relay's own events already list the subagent (same tool call): no duplicate; while live only workflow agents are added.
  const merged = await withFileTasks([{ id: 'x', toolUseId: 'tu1', description: 'Look around', backgrounded: false, status: 'completed', startSeq: 1 }], 'www', false);
  assert.deepEqual(merged.map((x) => x.id).sort(), ['a1', 'a2', 'wf_1', 'x']);
  assert.deepEqual((await withFileTasks([], 'www', false, true)).map((x) => x.id).sort(), ['a1', 'a2']);

  // The workflow screen: phases from the script (Fix has not started yet), agents under them.
  const w = (await workflowDetail('www', 'wf_1', null, [], null, false))!;
  assert.deepEqual([w.name, w.status, w.external], ['probe', 'running', true]);
  assert.deepEqual(w.phases.map((p) => [p.title, p.agents.map((a) => `${a.label}:${a.status}`)]), [['Scan', ['one:completed', 'two:running']], ['Fix', []]]);

  // Nothing written for a long time and no process holds the session: it was stopped.
  const old = (Date.now() - 3_600_000) / 1000;
  utimesSync(join(run, 'journal.jsonl'), old, old);
  assert.equal((await fileTasks('www', false)).find((x) => x.id === 'wf_1')!.status, 'killed');
  assert.equal((await fileTasks('www', true)).find((x) => x.id === 'wf_1')!.status, 'running');
});

test('tasks from the computer are placed among Relay\'s by time, newest first', () => {
  const t = (id: string, endTime?: number) => ({ id, description: id, backgrounded: true, status: 'completed', startSeq: 0, endTime });
  const f = (id: string, at: number) => ({ ...t(id), external: true as const, at });
  // Relay's list is newest first; sh2 has no time, so it counts as at least as new as agent1 (100).
  const out = byTime([t('sh3'), t('agent2', 300), t('sh2'), t('agent1', 100), t('sh1')], [f('wfA', 200), f('wfB', 400), f('old', 50)]);
  assert.deepEqual(out.map((x) => x.id), ['wfB', 'sh3', 'agent2', 'wfA', 'sh2', 'agent1', 'old', 'sh1']);
});

test("a subagent's own commands are part of its work, not tasks of their own", async () => {
  const { sessions, events } = await import('./db.ts');
  const { tasksOf } = await import('./tasks.ts');
  sessions.create({ id: 's1', cwd: '/tmp', title: 't', model: 'opus', permission_mode: 'default', effort: null, compact_window: null });
  events.append('s1', 'system', { type: 'system', subtype: 'task_started', task_id: 'w1', task_type: 'local_workflow', description: 'flow' });
  events.append('s1', 'system', { type: 'system', subtype: 'task_started', task_id: 'b1', task_type: 'local_bash', owned_by_subagent: true, description: 'wait' });
  events.append('s1', 'system', { type: 'system', subtype: 'task_started', task_id: 'b2', task_type: 'local_bash', description: 'mine' });
  assert.deepEqual(tasksOf('s1').map((t) => t.id).sort(), ['b2', 'w1']);
});

test('a background task the CLI stopped listing has ended even without an end event', async () => {
  const { sessions, events } = await import('./db.ts');
  const { tasksOf } = await import('./tasks.ts');
  sessions.create({ id: 's2', cwd: '/tmp', title: 't', model: 'opus', permission_mode: 'default', effort: null, compact_window: null });
  events.append('s2', 'system', { type: 'system', subtype: 'task_started', task_id: 'bg1', task_type: 'local_bash', is_backgrounded: true, description: 'lost' });
  events.append('s2', 'system', { type: 'system', subtype: 'task_started', task_id: 'bg2', task_type: 'local_bash', is_backgrounded: true, description: 'live' });
  events.append('s2', 'system', { type: 'system', subtype: 'background_tasks_changed', tasks: [{ task_id: 'bg2' }] });
  const st = Object.fromEntries(tasksOf('s2').map((t) => [t.id, t.status]));
  assert.deepEqual(st, { bg1: 'completed', bg2: 'running' });
});
