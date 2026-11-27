import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import fastifyStatic from '@fastify/static';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { sessions, events } from './db.js';
import { HOME, insideRoot, listDirs } from './fsguard.js';
import { sendPrompt, interrupt, subscribe, isLive } from './runner.js';
import { commandsFor } from './commands.js';

const PORT = Number(process.env.PORT ?? 8787);
const MODELS = new Set(['opus', 'sonnet', 'haiku']);
const MODES = new Set(['default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions']);

// Only the tailnet identity that owns this machine may use Relay. `tailscale serve` sets this header
// on every proxied request (incl. WebSocket upgrades); we listen on loopback so nothing else reaches us.
function ownerLogin(): string {
  if (process.env.RELAY_OWNER) return process.env.RELAY_OWNER;
  const st = JSON.parse(execFileSync('tailscale', ['status', '--json'], { encoding: 'utf8' }));
  const login = st.User?.[String(st.Self?.UserID)]?.LoginName;
  if (!login) throw new Error('could not read owner login from tailscale status');
  return login;
}
const OWNER = ownerLogin();

const app = Fastify({ logger: { level: 'info' }, trustProxy: '127.0.0.1' });
await app.register(websocket);

app.addHook('onRequest', async (req, reply) => {
  if (req.headers['tailscale-user-login'] !== OWNER) {
    req.log.warn({ login: req.headers['tailscale-user-login'] ?? null }, 'rejected: not owner');
    return reply.code(403).send({ error: 'forbidden' });
  }
});

app.get('/api/fs', async (req, reply) => {
  const p = (req.query as { path?: string }).path || HOME;
  const r = listDirs(p);
  return r ?? reply.code(400).send({ error: 'not a directory under home' });
});

app.get('/api/recent-folders', async () => sessions.recentCwds().filter((c) => existsSync(c)));

app.get('/api/commands', async (req, reply) => {
  const cwd = insideRoot((req.query as { cwd?: string }).cwd || HOME);
  if (!cwd) return reply.code(400).send({ error: 'not a directory under home' });
  return commandsFor(cwd);
});

app.get('/api/sessions', async () => sessions.list().map((s) => ({ ...s, live: isLive(s.id) })));

app.get('/api/sessions/:id', async (req, reply) => {
  const s = sessions.get((req.params as { id: string }).id);
  return s ? { ...s, live: isLive(s.id) } : reply.code(404).send({ error: 'not found' });
});

app.post('/api/sessions', async (req, reply) => {
  const b = req.body as { cwd?: string; model?: string; permission_mode?: string; prompt?: string };
  const cwd = b.cwd && insideRoot(b.cwd);
  const model = b.model ?? 'opus';
  const permission_mode = b.permission_mode ?? 'acceptEdits';
  const prompt = b.prompt?.trim();
  if (!cwd || !MODELS.has(model) || !MODES.has(permission_mode) || !prompt)
    return reply.code(400).send({ error: 'need cwd under home, valid model/mode and a prompt' });
  const id = randomUUID();
  sessions.create({ id, cwd, model, permission_mode, title: prompt.replace(/\s+/g, ' ').slice(0, 80) });
  sendPrompt(id, prompt);
  return sessions.get(id);
});

app.post('/api/sessions/:id/prompt', async (req, reply) => {
  const { id } = req.params as { id: string };
  const text = (req.body as { text?: string })?.text?.trim();
  if (!sessions.get(id)) return reply.code(404).send({ error: 'not found' });
  if (!text) return reply.code(400).send({ error: 'empty prompt' });
  sendPrompt(id, text);
  return { ok: true };
});

app.post('/api/sessions/:id/interrupt', async (req) => {
  await interrupt((req.params as { id: string }).id);
  return { ok: true };
});

app.post('/api/sessions/:id/archive', async (req, reply) => {
  const { id } = req.params as { id: string };
  await interrupt(id);
  return sessions.archive(id) ? { ok: true } : reply.code(404).send({ error: 'not found' });
});

// Replay events after ?after=seq, then stream live. better-sqlite3 is synchronous, so subscribing
// and reading the backlog in one tick leaves no gap; the client dedupes by seq anyway.
app.get('/ws/sessions/:id', { websocket: true }, (socket, req) => {
  const { id } = req.params as { id: string };
  const after = Number((req.query as { after?: string }).after ?? 0) || 0;
  if (!sessions.get(id)) return socket.close(4404, 'not found');
  const unsub = subscribe(id, (e) => socket.send(JSON.stringify(e)));
  for (const e of events.after(id, after)) socket.send(JSON.stringify(e));
  socket.send(JSON.stringify({ type: 'relay_caught_up' }));
  const ping = setInterval(() => socket.ping(), 25_000);
  socket.on('close', () => { unsub(); clearInterval(ping); });
});

// Sideload the Android app over the tailnet: https://<host>/relay.apk
const apk = fileURLToPath(new URL('../../android/app/build/outputs/apk/release/app-release.apk', import.meta.url));
app.get('/relay.apk', async (_req, reply) => {
  if (!existsSync(apk)) return reply.code(404).send({ error: 'apk not built' });
  reply.header('content-type', 'application/vnd.android.package-archive').header('content-disposition', 'attachment; filename="Relay.apk"');
  return reply.send(createReadStream(apk));
});

const webDist = fileURLToPath(new URL('../../web/dist', import.meta.url));
if (existsSync(webDist)) {
  await app.register(fastifyStatic, { root: webDist });
  app.setNotFoundHandler((req, reply) =>
    req.url.startsWith('/api') || req.url.startsWith('/ws') ? reply.code(404).send({ error: 'not found' }) : reply.sendFile('index.html'));
}

await app.listen({ host: '127.0.0.1', port: PORT });
app.log.info({ owner: OWNER }, 'relay up');
