// Signed download links (signed.ts) and how the guard in index.ts treats a tapped /api/file link.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const HOME = realpathSync(mkdtempSync(join(tmpdir(), 'relay-home-')));
Object.assign(process.env, { HOME, RELAY_DATA: join(HOME, 'data'), RELAY_OWNER: 'me@example.com', PORT: '0', CODEX_BIN: 'false', RELAY_TS_BIN: 'false' });
delete process.env.RELAY_SOCKET; delete process.env.RELAY_PREVIEW_SOCKET; // a shell inside Relay has the live server's sockets: never touch them
const { signedFileUrl, goodSignature, DAY } = await import('./signed.ts');
const { app } = await import('./index.ts');
after(() => app.close());

const builds = join(HOME, 'relay-builds');
mkdirSync(builds);
for (const v of ['0.1.45.9', '0.1.45.21', '0.1.45.3']) writeFileSync(join(builds, `relay-${v}.apk`), `apk ${v}`);
writeFileSync(join(builds, 'notes.txt'), 'x');
const apk = join(builds, 'relay-0.1.45.21.apk');
const query = (url: string) => Object.fromEntries(new URL(url, 'http://x').searchParams);
// What a browser sends when a link in another app or site is tapped.
const TAP = { 'tailscale-user-login': 'me@example.com', 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate' };

test('signatures: valid, expired, tampered, wrong path', () => {
  const now = Date.now();
  const q = query(signedFileUrl(apk, DAY, now));
  assert.equal(q.path, apk);
  assert.ok(goodSignature(q, now));
  assert.ok(goodSignature(q, now + DAY * 1000 - 1000));                    // still good just before expiry
  assert.ok(!goodSignature(q, now + DAY * 1000 + 1000));                   // expired
  assert.ok(!goodSignature({ ...q, exp: String(Number(q.exp) + 3600) }, now)); // expiry pushed out
  assert.ok(!goodSignature({ ...q, sig: q.sig.slice(0, -2) + (q.sig.endsWith('AA') ? 'BB' : 'AA') }, now));
  assert.ok(!goodSignature({ ...q, path: join(HOME, '.ssh/id_ed25519') }, now)); // another file
  assert.ok(!goodSignature({ path: apk, exp: q.exp }, now));
  assert.ok(!goodSignature({ ...q, exp: 'abc' }, now));
});

test('a tapped /api/file link works only when signed, and only for its file', async () => {
  const get = (url: string, headers: Record<string, string> = TAP) => app.inject({ method: 'GET', url, headers });
  assert.equal((await get(`/api/file?path=${encodeURIComponent(apk)}`)).statusCode, 403); // the old behaviour
  const url = signedFileUrl(apk);
  const r = await get(url);
  assert.equal(r.statusCode, 200);
  assert.equal(r.body, 'apk 0.1.45.21');
  assert.equal((await get(url.replace('relay-0.1.45.21', 'relay-0.1.45.9'))).statusCode, 403);   // path swapped
  assert.equal((await get(url.replace(/exp=\d+/, 'exp=1'))).statusCode, 403);                   // expiry edited
  assert.equal((await get(url, { ...TAP, 'tailscale-user-login': 'other@example.com' })).statusCode, 403); // still owner only
  assert.equal((await get(url.replace('/api/file', '/api/fs'))).statusCode, 403);                // only /api/file
  // Signed or not, still only files fsguard allows.
  assert.equal((await get(signedFileUrl('/etc/passwd'))).statusCode, 404);
});

test('links on demand, and the newest APK for the app', async () => {
  const OWNER = { 'tailscale-user-login': 'me@example.com' };
  const link = await app.inject({ method: 'POST', url: '/api/file/link', payload: { path: apk }, headers: OWNER });
  assert.ok(goodSignature(query(link.json().url)));
  assert.equal((await app.inject({ method: 'POST', url: '/api/file/link', payload: { path: '/etc/passwd' }, headers: OWNER })).statusCode, 404);
  assert.equal((await app.inject({ method: 'POST', url: '/api/file/link', payload: { path: apk }, headers: {} })).statusCode, 403);
  const r = (await app.inject({ method: 'GET', url: '/api/apk', headers: OWNER })).json();
  assert.equal(r.version, '0.1.45.21');                                    // numeric order, not text order
  assert.equal(r.size, 'apk 0.1.45.21'.length);
  assert.equal(query(r.url).path, apk);
  assert.ok(goodSignature(query(r.url)));
});
