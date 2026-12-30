// /clear on a session Relay runs itself, with a stand-in Claude Code: it answers "slow" only when interrupted, the rest at once.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
const root = mkdtempSync(join(tmpdir(), 'relay-clear-')), log = join(root, 'log');
process.env.RELAY_DATA = join(root, 'data');
process.env.RELAY_CLAUDE_PROJECTS = join(root, 'projects');
process.env.RELAY_CLAUDE_SESSIONS = join(root, 'running');
for (const d of ['data', 'projects', 'running']) mkdirSync(join(root, d));
writeFileSync(log, '');
writeFileSync(join(root, 'claude'), `#!/usr/bin/env node
const fs = require('fs'), id = require('crypto').randomUUID();
fs.mkdirSync(${JSON.stringify(join(root, 'projects', 'p'))}, { recursive: true });
const at = process.argv.indexOf('--resume'), sid = at > 0 ? process.argv[at + 1] : id;
fs.writeFileSync(${JSON.stringify(join(root, 'projects', 'p'))} + '/' + sid + '.jsonl', '{}\\n');
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ sid, resumed: at > 0 }) + '\\n');
const say = (o) => process.stdout.write(JSON.stringify({ session_id: sid, uuid: id, ...o }) + '\\n');
const done = () => say({ type: 'result', subtype: 'success', is_error: false, result: 'ok' });
let buf = '';
process.stdin.on('data', (d) => {
  buf += d; let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
    if (m.type === 'control_request') {
      say({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: {} } });
      if (m.request.subtype === 'interrupt') done();
    } else if (m.type === 'user') { say({ type: 'system', subtype: 'init' }); if (!String(m.message.content).includes('slow')) done(); }
  }
});
process.stdin.on('end', () => process.exit());
`);
chmodSync(join(root, 'claude'), 0o755);
process.env.CLAUDE_BIN = join(root, 'claude');
const { sessions, events } = await import('./db.ts');
const { sendPrompt, isLive, interrupt } = await import('./runner.ts');
const { clear } = await import('./clear.ts');
const { promptsOf, rewind } = await import('./rewind.ts');
after(() => { for (const s of sessions.list()) void interrupt(s.id); setTimeout(() => process.exit(), 200).unref(); });

const id = 'own', sdk = () => sessions.get(id)!.sdk_session_id, runs = () => readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const until = async (what: string, f: () => unknown) => { for (const end = Date.now() + 5000; !f(); await new Promise((r) => setTimeout(r, 20))) if (Date.now() > end) assert.fail(`timed out: ${what}`); };

test("Relay's own Claude: a new conversation in the same chat; mid-turn it asks, then stops", async () => {
  sessions.create({ id, cwd: homedir(), agent: 'claude', model: 'opus', permission_mode: 'default', effort: null, compact_window: null, title: 't' });
  sendPrompt(id, 'first');
  await until('first', () => sdk() && sessions.get(id)!.status === 'idle');
  const one = sdk();
  sendPrompt(id, 'slow');
  await assert.rejects(clear(id), (e: any) => e.fix === 'clear' && /Claude is still working/.test(e.message));
  assert.deepEqual([sdk(), isLive(id)], [one, true]);
  assert.deepEqual(await clear(id, true), { ok: true });
  assert.deepEqual([sdk(), isLive(id), sessions.get(id)!.status], [null, false, 'idle']);
  sendPrompt(id, 'second');
  await until('second', () => sdk() && sessions.get(id)!.status === 'idle');
  assert.notEqual(sdk(), one);
  assert.deepEqual(runs().map((r) => r.resumed), [false, false], 'nothing resumed');
  const log = events.after(id, 0), at = (type: string) => log.findIndex((e) => e.type === type);
  assert.ok(at('relay_clear') > log.findLastIndex((e) => e.type === 'relay_prompt' && (e.data as any).text === '/clear'));
  assert.match(JSON.stringify(log), /Context cleared/);
  assert.deepEqual(promptsOf(id).map((p) => p.text), ['second']);
  await assert.rejects(rewind(id, log[at('relay_prompt')].seq, false, { running: () => false } as any), /before a \/clear/);
});
