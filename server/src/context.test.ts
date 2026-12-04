// #15: opening Session settings (GET /context) must not start a second Claude on a session the computer holds.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
process.env.RELAY_DATA = mkdtempSync(join(tmpdir(), 'relay-ctx-'));
const projects = join(mkdtempSync(join(tmpdir(), 'relay-ctx-claude-')), 'projects');
mkdirSync(join(projects, 'p'), { recursive: true });
process.env.RELAY_CLAUDE_PROJECTS = projects;
const registry = mkdtempSync(join(tmpdir(), 'relay-ctx-running-'));
process.env.RELAY_CLAUDE_SESSIONS = registry;
process.env.RELAY_HOLD_MS = '100';
process.env.CLAUDE_BIN = '/bin/false';
const { sessions } = await import('./db.ts');
const bridge = await import('./bridge.ts');
const runner = await import('./runner.ts');

test('context on a desktop-held session mid-turn starts no CLI here and leaves it running', async () => {
  const sdk = '00000001-aaaa-4bbb-8ccc-dddddddddddd', id = 'C1';
  sessions.create({ id, cwd: '/tmp', agent: 'claude', model: 'opus', permission_mode: 'default', effort: null, compact_window: null, title: id });
  sessions.update(id, { sdk_session_id: sdk });
  writeFileSync(join(projects, 'p', `${sdk}.jsonl`), JSON.stringify({ type: 'user', cwd: '/tmp', message: { role: 'user', content: 'go' } }) + '\n');
  writeFileSync(join(registry, '1.json'), JSON.stringify({ pid: process.pid, sessionId: sdk, entrypoint: 'claude-desktop', status: 'busy' }));
  await bridge.poll({ session: sdk, surface: 'desktop', running: true }, new AbortController().signal);
  assert.equal(sessions.get(id)!.status, 'running');
  await Promise.race([runner.contextUsage(id).catch(() => {}), new Promise((r) => setTimeout(r, 500))]);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(runner.isLive(id), false, 'Relay started its own CLI on a session the desktop holds');
  assert.equal(sessions.get(id)!.status, 'running');
});
