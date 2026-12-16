// Files attached on the phone (attach.ts): upload, names, caps, and how prompts name them for the agent.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const HOME = realpathSync(mkdtempSync(join(tmpdir(), 'relay-home-')));
Object.assign(process.env, { HOME, RELAY_DATA: join(HOME, 'data'), RELAY_OWNER: 'me@example.com', PORT: '0', CODEX_BIN: 'false', RELAY_TS_BIN: 'false' });
delete process.env.RELAY_SOCKET; delete process.env.RELAY_PREVIEW_SOCKET; // a shell inside Relay has the live server's sockets: never touch them
const { cleanName, withFiles, FILES, MAX_FILE } = await import('./attach.ts');
const { sessions, events, removeSession } = await import('./db.ts');
const { app } = await import('./index.ts');
after(() => app.close());

const OWNER = { 'tailscale-user-login': 'me@example.com' };
const upload = (name: string, body: Buffer | string, headers: Record<string, string> = OWNER) =>
  app.inject({ method: 'POST', url: `/api/uploads?name=${encodeURIComponent(name)}`, headers: { ...headers, 'content-type': 'application/octet-stream' }, payload: body });

test('names are cleaned: no folders, hidden dots, control or shell characters', () => {
  assert.equal(cleanName('report.pdf'), 'report.pdf');
  assert.equal(cleanName('../../etc/passwd'), 'passwd');
  assert.equal(cleanName('C:\\Users\\me\\notes.txt'), 'notes.txt');
  assert.equal(cleanName('.bashrc'), 'bashrc');
  assert.equal(cleanName('-rf'), 'rf');
  assert.equal(cleanName('a\nb`$(x)`.md'), 'a_b__(x)_.md');
  assert.equal(cleanName(''), 'file');
  assert.equal(cleanName('..'), 'file');
  assert.ok(cleanName('x'.repeat(300) + '.csv').endsWith('.csv') && cleanName('x'.repeat(300) + '.csv').length === 120);
});

test('upload: owner only, stored 0600 in its own folder, never over another file', async () => {
  assert.equal((await upload('a.txt', 'x', {})).statusCode, 403);
  const r = await upload('../notes.txt', 'hello there');
  assert.equal(r.statusCode, 200);
  const f = r.json();
  assert.equal(f.name, 'notes.txt');
  assert.equal(f.size, 11);
  assert.equal(dirname(dirname(f.path)), realpathSync(FILES));
  assert.equal(readFileSync(f.path, 'utf8'), 'hello there');
  assert.equal(statSync(f.path).mode & 0o777, 0o600);
  assert.equal(statSync(dirname(f.path)).mode & 0o777, 0o700);
  const again = (await upload('notes.txt', 'second')).json();
  assert.notEqual(again.path, f.path);
  assert.equal(readFileSync(f.path, 'utf8'), 'hello there');
  // Any type goes: a PDF, a notebook, an unknown binary.
  assert.equal((await upload('paper.pdf', Buffer.from('%PDF-1.4\n'))).statusCode, 200);
  assert.equal((await upload('blob.bin', Buffer.from([0, 1, 2, 255]))).statusCode, 200);
  assert.equal((await app.inject({ method: 'POST', url: '/api/uploads?name=a.json', headers: OWNER, payload: { a: 1 } })).statusCode, 415);
});

test('upload: over 50 MB is refused, nothing left behind', async () => {
  const before = readdirSync(FILES).length;
  assert.equal((await upload('big.bin', Buffer.alloc(MAX_FILE + 1))).statusCode, 413);
  assert.equal(readdirSync(FILES).length, before);
});

test('a prompt takes only files Relay stored, shows them in the bubble and names them to the agent', async () => {
  sessions.create({ id: 'c1', cwd: HOME, agent: 'codex', model: 'gpt', permission_mode: 'default', effort: null, compact_window: null, title: 't' });
  const f = (await upload('data.csv', 'a,b\n1,2\n')).json();
  const send = (files: unknown) => app.inject({ method: 'POST', url: '/api/sessions/c1/prompt', headers: OWNER, payload: { text: '', files } });
  const outside = join(HOME, 'secret.txt'); writeFileSync(outside, 's');
  const link = join(dirname(f.path), 'link.txt'); symlinkSync(outside, link);
  assert.equal((await send([outside])).statusCode, 400);                         // not an upload
  assert.equal((await send([link])).statusCode, 400);                            // a symlink in the uploads dir
  assert.equal((await send([join(FILES, '..', 'x.png')])).statusCode, 400);
  assert.equal((await send([dirname(f.path)])).statusCode, 400);                 // a folder
  assert.equal((await send(Array(21).fill(f.path))).statusCode, 400);            // over the count
  assert.equal((await send('nope')).statusCode, 400);
  assert.equal((await send([f.path])).statusCode, 200);                          // files alone are a prompt
  const shown = events.page('c1', Number.MAX_SAFE_INTEGER, 50).events.filter((e: any) => e.type === 'relay_prompt');
  assert.deepEqual(shown.at(-1).data.files, [{ path: f.path, name: 'data.csv', size: 8 }]);
  // Deleting the chat deletes the file and its folder.
  removeSession('c1');
  assert.ok(!existsSync(dirname(f.path)));
});

test('the agent gets the text, then each file by absolute path', () => {
  assert.equal(withFiles('hi'), 'hi');
  assert.equal(withFiles('sum it', [{ path: '/d/uploads/files/1/a.pdf' }, { path: '/d/uploads/files/2/b.csv' }]),
    'sum it\n\n[Files from my phone, saved on this computer; open them with your tools:\n/d/uploads/files/1/a.pdf\n/d/uploads/files/2/b.csv]');
  assert.equal(withFiles('', [{ path: '/p/a.txt' }]), '[Files from my phone, saved on this computer; open them with your tools:\n/p/a.txt]');
});
