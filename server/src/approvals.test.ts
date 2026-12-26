import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.RELAY_DATA = mkdtempSync(join(tmpdir(), 'relay-approvals-'));
const { sessions } = await import('./db.ts');
const { ask, cancelAsk, subscribeNotices } = await import('./runner.ts');
const { elicitCard } = await import('./elicit.ts');
type Notice = import('./runner.js').Notice;

test('a notification offers Allow only when it shows all that would be allowed', () => {
  sessions.create({ id: 'n1', cwd: '/tmp', title: 't', model: 'm', permission_mode: 'default', agent: 'codex', effort: null, compact_window: null });
  let last: Extract<Notice, { kind: 'approval' }> | undefined;
  const off = subscribeNotices((n) => { if (n.kind === 'approval') last = n; });
  const seen = (tool: string, input: Record<string, unknown>, reason?: string) => { cancelAsk(ask('n1', tool, input, true, () => {}, reason)); return last!; };

  const short = seen('Bash', { command: 'npm  test' });
  assert.equal(short.summary, 'Bash: npm test');
  assert.equal(short.simple, true);

  const long = seen('Bash', { command: `echo ${'a'.repeat(200)}; rm -rf ~` });
  assert.equal(long.simple, false, 'cut text: Open, not Allow');
  assert.ok(long.summary.endsWith('…'));

  // Tools with no telling field used to be a bare name with Allow under it.
  const mcp = seen('mcp__github__delete_repo', { repo: 'me/site' });
  assert.match(mcp.summary, /me\/site/);
  assert.equal(mcp.simple, true);
  assert.equal(seen('Permissions', { fileSystem: { write: ['/'.padEnd(200, 'x')] } }).simple, false);

  const why = seen('Edit', { file_path: 'a.ts' }, 'This will delete a.ts');
  assert.match(why.summary, /^This will delete a\.ts/, 'first: a collapsed notification shows one line');
  assert.equal(why.simple, true);
  assert.equal(seen('MultiEdit', { file_path: 'a, b' }, `9 files: ${'delete x; '.repeat(40)}`).simple, false, 'a cut reason too');

  // An MCP server's link: opened in the app, never allowed from here; the host, not a long address, is what counts.
  const link = seen('OpenLink', { server: 'x', host: 'login.example.com', url: 'https://login.example.com/a?b' }, 'Sign in');
  assert.deepEqual([link.summary, link.simple], ['Sign in · Open a link: login.example.com', false]);
  assert.equal(seen('AskUserQuestion', { server: 'x', questions: [{ question: 'Repo' }] }, 'Pick one').summary, 'Pick one · Question from x: Repo');
  off();
});

test("an MCP server's form: each kind of field asked, checked and sent as its own type", () => {
  const c = elicitCard({ serverName: 'asker', message: 'Set it up', mode: 'form', requestedSchema: { type: 'object', required: ['repo', 'env', 'dry', 'mail'], properties: {
    repo: { type: 'string', title: 'Repo', description: 'owner/name', maxLength: 9 }, env: { type: 'string', enum: ['dev', 'prod'], enumNames: ['Development', 'Production'] },
    tier: { type: 'string', oneOf: [{ const: 'a', title: 'Gold' }] }, dry: { type: 'boolean', default: true }, share: { type: 'number', maximum: 1 }, mail: { type: 'string', title: 'Repo', format: 'email' } } } })!;
  assert.deepEqual([c.tool, c.reason, c.input.server], ['AskUserQuestion', 'Set it up', 'asker']);
  assert.deepEqual((c.input.questions as any[]).map((q) => [q.question, q.options.map((o: any) => o.label), q.typed, !!q.optional, q.hint]), [
    ['Repo', [], true, false, 'owner/name · Needs text, at most 9 characters'], ['env', ['Development', 'Production'], false, false, undefined], ['tier', ['Gold'], false, true, 'Optional'],
    ['dry', ['Yes', 'No'], false, true, 'Left empty: Yes'], ['share', [], true, true, 'Needs a number, 1 or less · Optional'], ['Repo (mail)', [], true, false, 'Needs an email address']]);
  const answers = { Repo: ' a/b ', env: 'Production', tier: 'Gold', dry: 'No', share: '0.5', 'Repo (mail)': 'a@b.c' };
  assert.deepEqual(c.read({ decision: 'allow', answers }), { action: 'accept', content: { repo: 'a/b', env: 'prod', tier: 'a', dry: false, share: 0.5, mail: 'a@b.c' } });
  assert.deepEqual(c.read({ decision: 'allow', answers: { ...answers, tier: '', dry: '', share: '' } }), { action: 'accept', content: { repo: 'a/b', env: 'prod', dry: true, mail: 'a@b.c' } });
  for (const bad of [{ Repo: '' }, { Repo: 'much/too-long' }, { env: 'staging' }, { share: '2' }, { share: 'x' }, { 'Repo (mail)': 'no' }]) assert.ok('wrong' in c.read({ decision: 'allow', answers: { ...answers, ...bad } }), JSON.stringify(bad));
  assert.deepEqual(c.read({ decision: 'deny' }), { action: 'decline' });
  const yes = elicitCard({ serverName: 'asker', message: 'Delete it?', requestedSchema: { type: 'object', properties: {} } })!;
  assert.deepEqual([yes.tool, yes.input, yes.read({ decision: 'allow' })], ['mcp__asker__confirm', { message: 'Delete it?' }, { action: 'accept', content: {} }]);
});

test("an MCP server's link shows its real host; what the phone can't answer has no card", () => {
  const link = (url: string) => elicitCard({ serverName: 'asker', message: 'Sign in', mode: 'url', url });
  assert.deepEqual(link('https://Login.Example.com:8443/x?y=1')!.input, { server: 'asker', host: 'login.example.com:8443', url: 'https://login.example.com:8443/x?y=1' });
  assert.equal(link('https://аpple.com/')!.input.host, 'xn--pple-43d.com', 'a look-alike letter shows');
  assert.deepEqual(link('http://a.example/')!.read({ decision: 'allow' }), { action: 'accept' });
  for (const url of ['javascript:alert(1)', 'file:///etc/passwd', 'intent://x', 'https://accounts.google.com@evil.example/', '']) assert.equal(link(url), null, url);
  const form = (properties: object, mode = 'form') => elicitCard({ mode, requestedSchema: { type: 'object', properties } });
  assert.equal(form({ tags: { type: 'array', items: { type: 'string', enum: ['a'] } } }), null);
  assert.equal(form({ ok: { type: 'boolean' }, more: { type: 'object' } }), null);
  assert.equal(form({}, 'openai/form'), null);
});
