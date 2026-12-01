import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(homedir(), '.relay-projects-test-'));
process.env.RELAY_CLAUDE_PROJECTS = root;
const { outsideSessions, outsideSession, outsideEvents, modelAlias } = await import('./terminal.ts');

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
  ].join('\n');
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
    assert.deepEqual(ev.map((e) => e.type), ['relay_prompt', 'assistant', 'user']);
    assert.deepEqual(ev[0].data, { text: 'fix the payroll export', from: 'user' });
    assert.equal(modelAlias('claude-sonnet-5-5'), 'sonnet');
    assert.equal(modelAlias(null), 'opus');
  } finally { rmSync(root, { recursive: true }); }
});
