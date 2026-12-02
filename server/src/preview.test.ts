import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { mkdtempSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import WebSocket from 'ws';

const tmp = mkdtempSync(join(tmpdir(), 'relay-preview-'));
const p = await import('./preview.ts');

const cleanup: (() => void)[] = [];
after(() => cleanup.forEach((f) => f()));
const portOf = (s: http.Server) => (s.address() as AddressInfo).port;

// A dev server in its own process (Relay's own listeners are never offered): echoes the request, a redirect, a WS echo.
const wsUrl = pathToFileURL(createRequire(import.meta.url).resolve('ws')).href;
const script = join(tmp, 'devserver.mjs');
writeFileSync(script, `import http from 'node:http'; import ws from '${wsUrl}';
const s = http.createServer((req, res) => {
  if (req.url === '/away') return res.writeHead(302, { location: 'http://localhost:' + s.address().port + '/there' }).end();
  res.end(JSON.stringify({ host: req.headers.host, url: req.url, login: req.headers['tailscale-user-login'] ?? null }));
});
new ws.WebSocketServer({ server: s }).on('connection', (c, req) => c.on('message', (m) => c.send('echo ' + m + ' ' + req.headers.host + ' ' + req.headers.origin)));
s.listen(0, process.argv[2], () => console.log(s.address().port));`);
async function devServer(host = '127.0.0.1') {
  const child = spawn(process.execPath, [script, host], { stdio: ['ignore', 'pipe', 'inherit'] });
  cleanup.push(() => child.kill());
  return Number(await new Promise((r) => child.stdout!.once('data', r)));
}
const freePort = () => new Promise<number>((r) => { const s = http.createServer().listen(0, '127.0.0.1', () => { const n = portOf(s); s.close(() => r(n)); }); });

const OWNER = 'me@example.com';
const px = p.previewServer(OWNER, () => [8787]);
await new Promise<void>((r) => px.listen(0, '127.0.0.1', r));
cleanup.push(() => { px.closeAllConnections(); px.close(); });
const get = (path: string, headers: Record<string, string> = {}) =>
  fetch(`http://127.0.0.1:${portOf(px)}${path}`, { headers: { 'tailscale-user-login': OWNER, ...headers }, redirect: 'manual' });
const linux = process.platform === 'linux';

test('/__relay/<port>/… sets the cookie and redirects to the same path and query', { skip: !linux }, async () => {
  const port = await devServer();
  const r = await get(`/__relay/${port}/a/b?x=1&y=2`);
  assert.equal(r.status, 302);
  assert.equal(r.headers.get('location'), '/a/b?x=1&y=2');
  assert.equal(r.headers.get('set-cookie'), `relay_preview=${port}; Path=/; Secure; HttpOnly; SameSite=Lax`);
  assert.equal((await get(`/__relay/${port}`)).headers.get('location'), '/');
  assert.equal((await get(`/__relay/${port}//evil.example/x`)).headers.get('location'), '/evil.example/x'); // never off-site
  assert.equal((await get(`/__relay/${port}/%5C%5Cevil.example`)).headers.get('location'), '/%5C%5Cevil.example');
  // Raw request: fetch would turn the backslash into a slash itself. Browsers read "/\evil" as "//evil".
  const raw = await new Promise<string | undefined>((ok) => http.get({ port: portOf(px), path: `/__relay/${port}/\\evil.example`, headers: { 'tailscale-user-login': OWNER } }, (r) => { r.resume(); ok(r.headers.location); }));
  assert.equal(raw, '/evil.example');
});

test('the cookie port gets the request: Host rewritten, identity not passed on, redirects kept on the preview origin', { skip: !linux }, async () => {
  const port = await devServer();
  const cookie = `other=1; relay_preview=${port}`;
  const r = await get('/a?b=1', { cookie });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { host: `localhost:${port}`, url: '/a?b=1', login: null });
  const away = await get('/away', { cookie });
  assert.equal(away.status, 302);
  assert.equal(away.headers.get('location'), '/there');
  const v6 = await devServer('::1');                                                     // [::1]-only dev server
  assert.equal((await (await get('/', { cookie: `relay_preview=${v6}` })).json()).host, `localhost:${v6}`);
});

test('owner only, on every route', async () => {
  for (const login of [undefined, 'someone@else.com']) {
    const headers = login ? { 'tailscale-user-login': login } : {};
    for (const path of ['/', '/__relay/3000/', '/x']) {
      const r = await fetch(`http://127.0.0.1:${portOf(px)}${path}`, { headers: { ...headers, cookie: 'relay_preview=3000' }, redirect: 'manual' });
      assert.equal(r.status, 403, `${login} ${path}`);
    }
  }
});

test('bad port: 400; nothing listening: 502 picker; no cookie: picker with links', { skip: !linux }, async () => {
  const port = await devServer();
  for (const bad of ['80', '8787', '70000']) {
    const r = await get(`/__relay/${bad}/`);
    assert.equal(r.status, 400, bad);
    assert.match(await r.text(), /Port \d+ can&#39;t be previewed/);
  }
  const dead = await freePort();
  const r = await get(`/__relay/${dead}/`);
  assert.equal(r.status, 502);
  assert.match(r.headers.get('content-type')!, /text\/html/);
  assert.ok((await r.text()).includes(`<a href="/__relay/${port}/">${port}</a> node devserver.mjs`));
  const gone = await get('/', { cookie: `relay_preview=${dead}` });                       // picked one stopped
  assert.equal(gone.status, 502);
  assert.match(await gone.text(), new RegExp(`Nothing is answering on port ${dead}`));
  const none = await get('/');
  assert.equal(none.status, 200);
  assert.ok((await none.text()).includes(`/__relay/${port}/`));
  assert.equal((await get('/', { cookie: 'relay_preview=8787' })).status, 200);           // Relay's own port: back to the picker
});

test('WebSocket upgrades go to the cookie port (owner and cookie required)', { skip: !linux }, async () => {
  const port = await devServer();
  const open = (headers: Record<string, string>) => new WebSocket(`ws://127.0.0.1:${portOf(px)}/hmr`, { headers });
  const ws = open({ 'tailscale-user-login': OWNER, cookie: `relay_preview=${port}`, origin: 'https://box.tail1.ts.net:8443' });
  await new Promise((r, j) => ws.once('open', r).once('error', j));
  ws.send('hi');
  assert.equal(String(await new Promise((r) => ws.once('message', r))), `echo hi localhost:${port} http://localhost:${port}`);
  ws.close();
  const refused = (headers: Record<string, string>) => new Promise((r) => open(headers).once('unexpected-response', (_q, res) => r(res.statusCode)).once('error', () => r('error')));
  assert.equal(await refused({ cookie: `relay_preview=${port}` }), 403);
  assert.equal(await refused({ 'tailscale-user-login': OWNER }), 403);
});

test('port list finds a dev server this user started, with its name, minus Relay\'s own', { skip: !linux }, async () => {
  const port = await devServer();
  assert.deepEqual((await p.userPorts()).ports.find((x) => x.port === port), { port, name: 'node devserver.mjs' });
  assert.ok(!(await p.userPorts([port])).ports.some((x) => x.port === port));
  assert.ok(!(await p.userPorts()).ports.some((x) => x.port === portOf(px)));            // this process
  assert.ok((await p.listPorts()).some((x) => x.port === portOf(px) && x.pid === process.pid));
});

/** A stand-in for the tailscale CLI that prints `json` for `serve status --json`. */
function fakeTailscale(json: object | null) {
  const bin = join(tmp, `ts-${Math.random().toString(36).slice(2)}`);
  writeFileSync(bin, json ? `#!/bin/sh\n[ "$*" = "serve status --json" ] || exit 3\ncat <<'EOF'\n${JSON.stringify(json)}\nEOF\n` : '#!/bin/sh\necho "failed to connect" >&2\nexit 1\n');
  chmodSync(bin, 0o755);
  process.env.RELAY_TS_BIN = bin;
  p.forgetOrigin();
}

test('public origin read from tailscale serve status; missing mapping gives the one-line fix', async () => {
  const web = (port: number, proxy: string) => ({ [`box.tail1.ts.net:${port}`]: { Handlers: { '/': { Proxy: proxy } } } });
  const status = (extra: object) => ({ TCP: { 443: { HTTPS: true }, 8443: { HTTPS: true } }, Web: { ...web(443, 'unix:/d/relay.sock'), ...web(8443, 'http://127.0.0.1:3000'), ...extra } });

  fakeTailscale({ ...status(web(8444, 'unix:/d/relay-preview.sock')), TCP: { 443: {}, 8443: {}, 8444: {} } });
  assert.deepEqual(await p.previewOrigin(p.serveTarget('/d/relay-preview.sock')), { url: 'https://box.tail1.ts.net:8444' });
  fakeTailscale(status(web(8446, 'http://localhost:8788/')));                              // equivalent spelling of the target
  assert.deepEqual(await p.previewOrigin(p.serveTarget(8788)), { url: 'https://box.tail1.ts.net:8446' });

  fakeTailscale(status({}));                                                               // 8443 taken by something else
  assert.deepEqual(await p.previewOrigin(p.serveTarget('/d/relay-preview.sock')), { fix: 'sudo tailscale serve --bg --https=8444 unix:/d/relay-preview.sock' });
  fakeTailscale({});
  assert.deepEqual(await p.previewOrigin(p.serveTarget(8788)), { fix: 'tailscale serve --bg --https=8443 http://127.0.0.1:8788' });
  fakeTailscale(null);                                                                     // tailscale not running
  assert.deepEqual(await p.previewOrigin(p.serveTarget(8788)), { fix: 'tailscale serve --bg --https=8443 http://127.0.0.1:8788' });
});
