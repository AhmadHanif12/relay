import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.RELAY_DATA = mkdtempSync(join(tmpdir(), 'relay-db-'));
const { sessions, events } = await import('./db.ts');
const { reach } = await import('./runner.ts');

const mk = (id: string, mode: string, parent_id: string | null = null) =>
  sessions.create({ id, parent_id, cwd: '/tmp', title: id, model: 'haiku', permission_mode: mode, effort: null, compact_window: null });

test('session tools reach only own sub-sessions or user-tagged ones, never looser ones', () => {
  mk('root', 'acceptEdits'); mk('kid', 'acceptEdits', 'root'); mk('grandkid', 'default', 'kid');
  mk('stranger', 'default'); mk('bypass', 'bypassPermissions'); mk('tagged', 'default');
  assert.equal(reach('root', 'kid', true), null);
  assert.equal(reach('root', 'grandkid', true), null);
  assert.match(reach('kid', 'root', false)!, /only reach/);        // not upward
  assert.match(reach('root', 'stranger', false)!, /only reach/);   // not sideways
  assert.match(reach('root', 'root', false)!, /this session/);
  events.append('root', 'relay_prompt', { text: 'see @[t](session:tagged) and @[b](session:bypass)', from: 'user' });
  events.append('root', 'relay_prompt', { text: '(session:stranger)', from: 'child' }); // a sub-session can't grant access
  assert.equal(reach('root', 'tagged', true), null);
  assert.equal(reach('root', 'bypass', false), null);              // reading a tagged session is fine
  assert.match(reach('root', 'bypass', true)!, /looser/);         // steering a looser one is not
  assert.match(reach('root', 'stranger', false)!, /only reach/);
});

test('skills named after the leading command get a note; the leading one and paths do not', async () => {
  const { withSkills } = await import('./runner.ts');
  assert.equal(withSkills('x', '/prod-ssh check jobs', '/nowhere'), 'x');
  assert.equal(withSkills('x', 'look at /etc/hosts', '/nowhere'), 'x');
  const out = withSkills('x', '/prod-ssh check jobs, then /mattermost post it', '/nowhere');
  assert.match(out, /<relay_skills>.*\/mattermost\./);
  assert.doesNotMatch(out, /prod-ssh/);
});
