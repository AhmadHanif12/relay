// Issue 58: a session Relay runs itself, moved mid-turn into a background session on the computer (a fork held by
// another process). Relay's own copy stops, the phone is told, and its prompts go to the new holder.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
process.env.RELAY_DATA = mkdtempSync(join(tmpdir(), 'relay-handover-'));
const claudeDir = mkdtempSync(join(tmpdir(), 'relay-handover-claude-'));
const projects = join(claudeDir, 'projects');
mkdirSync(join(projects, 'p'), { recursive: true });
mkdirSync(join(claudeDir, 'plugins', 'cache', 'relay', 'relay-bridge'), { recursive: true }); // the mod is installed
process.env.RELAY_CLAUDE_PROJECTS = projects;
const running = mkdtempSync(join(tmpdir(), 'relay-handover-running-'));
process.env.RELAY_CLAUDE_SESSIONS = running;
process.env.RELAY_HOLD_MS = '100';
// A stand-in Claude Code: answers every control request (initialize, interrupt), logs what it got, never ends a turn.
const bin = mkdtempSync(join(tmpdir(), 'relay-handover-bin-'));
const log = join(bin, 'log');
writeFileSync(log, '');
writeFileSync(join(bin, 'claude'), `#!/usr/bin/env node
const fs = require('fs');
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ pid: process.pid }) + '\\n');
let buf = '';
process.stdin.on('data', (d) => {
  buf += d; let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    fs.appendFileSync(${JSON.stringify(log)}, line + '\\n');
    let m; try { m = JSON.parse(line); } catch { continue; }
    if (m.type === 'control_request') process.stdout.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: {} } }) + '\\n');
  }
});
`);
chmodSync(join(bin, 'claude'), 0o755);
process.env.CLAUDE_BIN = join(bin, 'claude');
const { sessions, events } = await import('./db.ts');
const { sendPrompt, isLive } = await import('./runner.ts');
const bridge = await import('./bridge.ts');

const cwd = homedir(); // inside Relay's root
// Relay's own Claude Code writes entrypoint sdk-ts; the background session's copy of the conversation says cli.
const line = (uuid: string, parentUuid: string | null, type: string, content: unknown, entrypoint = 'sdk-ts') =>
  JSON.stringify({ type, uuid, parentUuid, cwd, entrypoint, isSidechain: false, message: { role: type, content, ...(type === 'assistant' && { model: 'claude-opus-5-5' }) } });
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const lines = () => readFileSync(log, 'utf8').trim().split('\n').map((l) => { try { return JSON.parse(l); } catch { return {}; } });
const pids = () => lines().flatMap((m) => (m.pid ? [m.pid as number] : []));
after(() => { for (const p of pids()) try { process.kill(p, 'SIGKILL'); } catch { /* gone */ } });
const until = async (f: () => boolean, ms = 3000) => { for (const end = Date.now() + ms; !f() && Date.now() < end;) await new Promise((r) => setTimeout(r, 25)); return f(); };

test("continued in a background session mid-turn: Relay's own copy is interrupted and closed, prompts go to the new holder", async () => {
  const OLD = randomUUID(), FORK = randomUUID(), id = 'r58';
  const kept = (e?: string) => [line('h1', null, 'user', 'release it', e), line('h2', 'h1', 'assistant', [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'make release' } }], e)];
  writeFileSync(join(projects, 'p', `${OLD}.jsonl`), kept().join('\n') + '\n');
  sessions.create({ id, cwd, agent: 'claude', model: 'opus', permission_mode: 'default', effort: null, compact_window: null, title: 't58' });
  sessions.update(id, { sdk_session_id: OLD });
  sendPrompt(id, 'release it'); // Relay runs it: its own Claude Code, mid-turn
  assert.ok(await until(() => lines().some((m) => m.type === 'user')), 'the prompt reached Relay\'s own Claude Code');
  const pid = lines()[0].pid;
  assert.equal(isLive(id), true);
  assert.equal(sessions.get(id)!.status, 'running');

  // The agents view moves it into a background session: a new id held by another process (entrypoint cli), whose mod polls.
  writeFileSync(join(projects, 'p', `${FORK}.jsonl`), [...kept('cli'), line('h3', 'h2', 'user', [{ type: 'tool_result', tool_use_id: 't1', content: 'interrupted' }], 'cli')].join('\n') + '\n');
  const reg = join(running, '58.json');
  writeFileSync(reg, JSON.stringify({ pid: process.pid, sessionId: FORK, entrypoint: 'cli', kind: 'bg', status: 'busy' }));
  try {
    const { relay } = await bridge.poll({ session: FORK, surface: 'terminal', running: true }, new AbortController().signal);
    assert.equal(relay, id, 'the Relay session followed the fork');
    assert.equal(sessions.get(id)!.sdk_session_id, FORK);
    assert.equal(isLive(id), false, "Relay's own copy still counted as live");
    assert.ok(await until(() => lines().some((m) => m.type === 'control_request' && m.request?.subtype === 'interrupt')), 'its turn was not interrupted');
    assert.ok(await until(() => !alive(pid)), "Relay's own Claude Code still runs");
    const notice = events.shownAfter(id, 0).filter((e) => e.type === 'relay_error').map((e) => (e.data as any).message);
    assert.ok(notice.some((m) => /Relay stopped its own copy/.test(m)), JSON.stringify(notice));

    // The phone's next prompt goes to the background session's mod, not to a new Claude of Relay's on either id.
    sendPrompt(id, 'what happened?');
    assert.equal(isLive(id), false, 'Relay started its own copy again');
    const { cmds } = await bridge.poll({ session: FORK, surface: 'terminal', running: false }, new AbortController().signal);
    assert.deepEqual(cmds.filter((c) => c.kind === 'prompt').map((c) => c.kind === 'prompt' && c.text), ['what happened?']);
  } finally { rmSync(reg); }
});

test('an idle copy is closed without an interrupt; a holder whose mod has not polled yet still gets the prompts', async () => {
  const OLD = randomUUID(), FORK = randomUUID(), id = 'r58b';
  const kept = (e?: string) => [line('i1', null, 'user', 'hello', e), line('i2', 'i1', 'assistant', [{ type: 'text', text: 'hi' }], e)];
  writeFileSync(join(projects, 'p', `${OLD}.jsonl`), kept().join('\n') + '\n');
  sessions.create({ id, cwd, agent: 'claude', model: 'opus', permission_mode: 'default', effort: null, compact_window: null, title: 't58b' });
  sessions.update(id, { sdk_session_id: OLD });
  const before = lines().length;
  sendPrompt(id, 'hello');
  assert.ok(await until(() => lines().slice(before).some((m) => m.type === 'user')));
  const pid = lines().slice(before).find((m) => m.pid)!.pid;
  const interrupts = () => lines().slice(before).filter((m) => m.request?.subtype === 'interrupt').length;
  sessions.update(id, { status: 'idle' }); // its turn ended
  writeFileSync(join(projects, 'p', `${FORK}.jsonl`), [...kept('cli'), line('i3', 'i2', 'user', 'next', 'cli')].join('\n') + '\n');
  const reg = join(running, '58b.json');
  writeFileSync(reg, JSON.stringify({ pid: process.pid, sessionId: FORK, entrypoint: 'cli', kind: 'bg', status: 'idle' }));
  try {
    assert.equal((await bridge.bringIn(FORK))?.id, id); // seen from the phone's list, before any poll from its mod
    assert.equal(isLive(id), false);
    assert.ok(await until(() => !alive(pid)));
    assert.equal(interrupts(), 0, 'an idle copy was interrupted');
    sendPrompt(id, 'carry on');
    assert.equal(isLive(id), false, 'Relay ran it itself beside the background session');
    const { cmds } = await bridge.poll({ session: FORK, surface: 'terminal' }, new AbortController().signal);
    assert.deepEqual(cmds.filter((c) => c.kind === 'prompt').map((c) => c.kind === 'prompt' && c.text), ['carry on']);
  } finally { rmSync(reg); }
});
