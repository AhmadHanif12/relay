import { shownPlan } from './plan.js';
import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import fastifyStatic from '@fastify/static';
import { execFile, execFileSync } from 'node:child_process';
import { hostname } from 'node:os';
import { connect, type AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { chmodSync, createReadStream, existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { sessions, events, slim, search, cutOff, prune, dir as dataDir } from './db.js';
import { HOME, insideRoot, listDirs, fileAt, mimeOf } from './fsguard.js';
import { goodSignature, signedFileUrl } from './signed.js';
import { saveUpload, attached, MAX_FILES, MAX_TOTAL } from './attach.js';
import { resumeCutOff, keepSaving, restoreKept, dropLost, stopLostTasks, renamedOnPhone, sendPrompt, interrupt, removeTree, subscribe, isLive, applySettings, contextUsage, waitingOn, answerApproval, stopTask, subscribeNotices, saveImages, uploadPath, IMAGE_TYPES, type Answer, btw, type BtwTurn, syncOutside, emit, secondOpinion, noteForAgent, bgTasks, bgWorkflows, closeOwn } from './runner.js';
import { promptsOf, rewind } from './rewind.js';
import { status as gitStatus, repoRoot, safePath, fileDiff, revert, commitTurn, commitAll, SHA, type FileChange } from './git.js';
import * as ship from './ship.js';
import * as preview from './preview.js';
import { tasksOf, taskOutput } from './tasks.js';
import { watchForUpdate, updatePending, supervisedRun } from './drain.js';
import * as update from './update.js';
import * as bridge from './bridge.js';
import { clear } from './clear.js';
import { startAwake } from './awake.js';
import { copyHere, resumeCommand } from './clipboard.js';
import { withFileTasks, runningOutside, fileTaskOutput, workflowDetail } from './watch.js';
import { outsideSessions, openElsewhere, titleTranscript, heldOnComputer, heldWhere, desktopFamily } from './terminal.js';
import { commandsFor, modelList, planUsage } from './commands.js';
import * as codex from './codex.js';
import * as limit from './limit.js';
import * as loops from './loops.js';
import type { Agent } from './db.js';

const PORT = Number(process.env.PORT ?? 8787);
const MODES = new Set(['default', 'acceptEdits', 'plan', 'auto', 'bypassPermissions']);
const EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
const AGENTS = new Set<Agent>(['claude', 'codex']);
const models = (agent: Agent) => (agent === 'codex' ? codex.modelList() : modelList());
const validModel = async (m: string, agent: Agent = 'claude') => (await models(agent)).some((x) => x.value === m);
// null = model default / 'auto' window; otherwise an effort level (Codex: one the model lists) or a token count >= 100k.
const validEffort = async (e: unknown, agent: Agent = 'claude', model = '') => e === null ||
  (typeof e === 'string' && (agent === 'codex' ? !!(await codex.modelList()).find((x) => x.value === model)?.efforts.includes(e) : EFFORTS.has(e)));
// null = standard; otherwise a faster tier the model lists.
const validSpeed = async (v: unknown, agent: Agent, model: string) => v === null || !!(await models(agent)).find((x) => x.value === model)?.tiers.some((t) => t.id === v);
type InImage = { media_type: string; data: string };
// 20 = the most the Claude API takes per message before its stricter 2000x2000 rule; clients re-encode to <= 2000 px, <= 5 MB.
const MAX_IMAGES = 20;
// The bytes must really be the declared image type (checked by magic number), not just claim to be.
const MAGIC: Record<string, (b: Buffer) => boolean> = {
  'image/png': (b) => b.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])),
  'image/jpeg': (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  'image/gif': (b) => b.subarray(0, 4).toString('latin1') === 'GIF8',
  'image/webp': (b) => b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP',
};
const validImages = (l: unknown): l is InImage[] | undefined => l === undefined || (Array.isArray(l) && l.length <= MAX_IMAGES &&
  l.every((i) => i && typeof i.data === 'string' && i.data.length <= 7_000_000 /* 5 MB as base64: the API's per-image cap */ && typeof i.media_type === 'string' && i.media_type in IMAGE_TYPES &&
    !!MAGIC[i.media_type]?.(Buffer.from(i.data.slice(0, 16), 'base64'))));
const FILES_ERR = `up to ${MAX_FILES} uploaded files, ${MAX_TOTAL / 1024 ** 3} GB in all`;
const validWindow = (w: unknown) => w === null || w === 'auto' || (typeof w === 'string' && /^\d+$/.test(w) && Number(w) >= 100_000);

// Only the tailnet identity that owns this machine may use Relay. `tailscale serve` sets this header
// on every proxied request (incl. WebSocket upgrades); we listen on loopback so nothing else reaches us.
function ownerLogin(): string | undefined {
  if (process.env.RELAY_OWNER) return process.env.RELAY_OWNER;
  try {
    const st = JSON.parse(execFileSync('tailscale', ['status', '--json'], { encoding: 'utf8' }));
    return st.User?.[String(st.Self?.UserID)]?.LoginName || undefined;
  } catch { return undefined; }
}
// Right after a boot Tailscale may not be up yet: wait for it (up to 3 min) instead of failing the start, which the
// launcher would count against this version and roll back.
async function waitOwner(): Promise<string> {
  for (let i = 0; i < 90; i++) {
    const login = ownerLogin();
    if (login) return login;
    if (i === 0) console.error('Waiting for Tailscale to report this machine\'s owner…');
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error('could not read owner login from tailscale status');
}
const OWNER = await waitOwner();

const gzipped = promisify(gzip);
export const app = Fastify({ logger: { level: 'info' }, trustProxy: '127.0.0.1', bodyLimit: 150 * 1024 * 1024 } /* 20 images at 5 MB as base64, plus text */);
// Compressed: a chat's first page is mostly tool output, seconds on a phone's connection as it is. Small messages
// (under 1 KB: streamed words) go as they are.
await app.register(websocket, { options: { perMessageDeflate: true } });
app.addHook('onSend', async (req, reply, body) => {
  if (typeof body !== 'string' || body.length < 1024 || reply.getHeader('content-encoding') || !/\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''))) return body;
  reply.header('content-encoding', 'gzip').header('vary', 'accept-encoding').removeHeader('content-length');
  return gzipped(body);
});

// This machine's tailnet name ("box.tailXXXX.ts.net") and the tailnet suffix shared by the owner's machines.
const tailnetName: string | null = (() => { try { return JSON.parse(execFileSync('tailscale', ['status', '--json'], { encoding: 'utf8' })).Self?.DNSName?.replace(/\.$/, '').toLowerCase() || null; } catch { return null; } })();
const SUFFIX = tailnetName ? tailnetName.slice(tailnetName.indexOf('.')) : null; // ".tailXXXX.ts.net"
const LOCAL = new Set(['localhost', '127.0.0.1', '[::1]']);
const hostOnly = (h: string) => h.toLowerCase().replace(/:\d+$/, '');
// Host must be this machine (via tailscale serve) or loopback: a DNS-rebound name never matches.
const goodHost = (h: string | undefined) => !!h && (hostOnly(h) === tailnetName || LOCAL.has(hostOnly(h)));
// Browser origins allowed to call us: the owner's own machines (the web app on one talks to the others), or local dev.
function goodOrigin(o: string): boolean {
  let u: URL;
  try { u = new URL(o); } catch { return false; }
  if (u.protocol === 'https:' && SUFFIX && u.hostname.endsWith(SUFFIX) && /^[a-z0-9-]+$/.test(u.hostname.slice(0, -SUFFIX.length))) return true;
  return u.protocol === 'http:' && LOCAL.has(u.hostname);
}
let sockets = 0;
const MAX_SOCKETS = 64;

// Every request, WebSocket upgrades included: right host, right origin, right tailnet identity.
// `tailscale serve` sets Tailscale-User-Login (and strips any client-sent copy); we listen on loopback or a private socket.
app.addHook('onRequest', async (req, reply) => {
  const deny = (why: string, extra: object = {}) => { req.log.warn({ ...extra, why }, 'rejected'); return reply.code(403).send({ error: 'forbidden' }); };
  if (!goodHost(req.headers.host)) return deny('host', { host: req.headers.host });
  const origin = req.headers.origin;
  if (origin) {
    if (!goodOrigin(origin)) return deny('origin', { origin });
    reply.header('access-control-allow-origin', origin).header('vary', 'origin')
      .header('access-control-allow-methods', 'GET,POST,PATCH,DELETE,OPTIONS').header('access-control-allow-headers', 'content-type');
    if (req.method === 'OPTIONS') return reply.code(204).send();
  }
  // No Origin on cross-site GETs (<img>, no-cors fetch), but browsers mark them: only plain page navigations may come from elsewhere.
  // The bridge mod on this computer: no browser, no tailnet identity, the token from bridge.json instead.
  if (req.url.startsWith('/api/bridge/')) {
    if (origin || req.headers['tailscale-user-login'] || !bridge.goodToken(req.headers['x-relay-bridge'])) return deny('bridge token');
    return;
  }
  const api = req.url.startsWith('/api') || req.url.startsWith('/ws');
  // A tapped download link (signed.ts) is cross-site too; its signature stands in for same-site. Owner still checked below.
  const signed = req.method === 'GET' && req.url.startsWith('/api/file?') && goodSignature(req.query as object);
  if (req.headers['sec-fetch-site'] === 'cross-site' && !signed && (api || req.headers['sec-fetch-mode'] !== 'navigate')) return deny('cross-site', { url: req.url });
  if (req.headers['tailscale-user-login'] !== OWNER) return deny('not owner', { login: req.headers['tailscale-user-login'] ?? null });
  if (req.headers.upgrade?.toLowerCase() === 'websocket' && sockets >= MAX_SOCKETS) return reply.code(503).send({ error: 'too many connections' });
});

app.addHook('onSend', async (req, reply) => {
  reply.header('x-content-type-options', 'nosniff').header('referrer-policy', 'no-referrer');
  if (String(reply.getHeader('content-type') ?? '').startsWith('text/html')) {
    const peers = SUFFIX ? ` https://*${SUFFIX}:*` : '';
    reply.header('x-frame-options', 'DENY').header('content-security-policy', [
      "default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com", 'font-src https://fonts.gstatic.com',
      `img-src 'self' data: blob:${peers}`, `connect-src 'self'${peers}${SUFFIX ? ` wss://*${SUFFIX}:*` : ''}`,
      "manifest-src 'self'", "worker-src 'self'", "object-src 'none'", "base-uri 'none'", "frame-ancestors 'none'", "form-action 'self'",
    ].join('; '));
  }
});

// Server faults stay in the log; the client gets a generic message. 4xx (validation, bad JSON) keep theirs.
app.setErrorHandler((err: Error & { statusCode?: number; fix?: string }, req, reply) => {
  const code = err.statusCode && err.statusCode >= 400 ? err.statusCode : 500;
  if (code >= 500) req.log.error({ err }, 'request failed');
  return reply.code(code).send({ error: code >= 500 ? 'internal error' : err.message, ...(err.fix && { fix: err.fix }) });
});

// updatePending: a new version is installed and starts once nothing is running.
app.get('/api/machine', async () => ({ name: hostname(), host: tailnetName, home: HOME, version: 1, relayVersion: update.VERSION, updatePending: updatePending() }));
// Self-update (installed releases only; see update.ts).
app.get('/api/update', async () => update.status());
app.post('/api/update/check', async () => update.check());
app.post('/api/update/apply', async (_req, reply) => {
  if (!update.managed) return reply.code(409).send({ error: 'This Relay runs from a source checkout; update it with git.' });
  return update.apply();
});
app.put<{ Body: { auto?: unknown; keepAwake?: unknown } }>('/api/update', async (req, reply) => {
  const { auto, keepAwake } = req.body ?? {};
  if (typeof keepAwake === 'boolean') { update.setKeepAwake(keepAwake); return update.status(); }
  if (typeof auto !== 'boolean') return reply.code(400).send({ error: 'auto must be true or false' });
  update.setAuto(auto);
  return update.status();
});
// The owner's other computers that are online on the tailnet; the app probes each for Relay to offer one-tap add.
app.get('/api/peers', () => new Promise((done) => {
  execFile('tailscale', ['status', '--json'], { encoding: 'utf8', timeout: 5000 }, (err, out) => {
    if (err) return done([]);
    try {
      const st = JSON.parse(out);
      done(Object.values<{ HostName: string; DNSName: string; OS: string; Online: boolean; UserID: number }>(st.Peer ?? {})
        .filter((p) => p.Online && p.UserID === st.Self?.UserID && ['linux', 'macOS', 'windows'].includes(p.OS) && p.DNSName)
        .map((p) => ({ name: p.HostName, url: `https://${p.DNSName.replace(/\.$/, '')}`, os: p.OS })));
    } catch { done([]); }
  });
}));

app.get('/api/fs', async (req, reply) => {
  const q = req.query as { path?: string; files?: string };
  const r = listDirs(q.path || HOME, q.files === '1');
  return r ?? reply.code(400).send({ error: 'not a directory under home' });
});

// Download one file (folder browser, or a card from send_file). Same roots as browsing.
app.get('/api/file', async (req, reply) => {
  const f = fileAt(String((req.query as { path?: unknown }).path ?? ''));
  if (!f) return reply.code(404).send({ error: 'no such file' });
  return reply.header('content-type', mimeOf(f.name)).header('content-length', f.size)
    .header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(f.name)}`)
    .header('cache-control', 'private, no-store').send(createReadStream(f.path));
});

// A link to this file that also works when tapped in a chat or another app (24h). POST: it hands out access.
app.post<{ Body: { path?: unknown } }>('/api/file/link', async (req, reply) => {
  const path = req.body?.path;
  if (typeof path !== 'string' || !fileAt(path)) return reply.code(404).send({ error: 'no such file' });
  return { url: signedFileUrl(path) };
});

// Newest Android build in ~/relay-builds (relay-<version>.apk), for the app's update check; null = none.
const APK_DIR = process.env.RELAY_APK_DIR ?? join(HOME, 'relay-builds');
const vparts = (v: string) => v.split('.').map(Number);
const vcmp = (a: string, b: string) => { const x = vparts(a), y = vparts(b); for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0); return 0; };
app.get('/api/apk', async () => {
  let names: string[] = [];
  try { names = readdirSync(APK_DIR); } catch { return null; }
  const version = names.map((n) => /^relay-(\d+(?:\.\d+)*)\.apk$/.exec(n)?.[1]).filter((v): v is string => !!v).sort(vcmp).pop();
  const f = version && fileAt(join(APK_DIR, `relay-${version}.apk`));
  return f ? { version, url: signedFileUrl(f.path), size: f.size } : null;
});

// ---------------------------------------------------------------- bridge (mod in Claude Code on this computer)
// The caller hung up: the response's socket closed before we answered (the request's own 'close' fires once its body is read).
const gone = (reply: { raw: { once(ev: 'close', fn: () => void): unknown; writableEnded: boolean } }) => {
  const c = new AbortController();
  reply.raw.once('close', () => { if (!reply.raw.writableEnded) c.abort(); });
  return c.signal;
};
const sdkId = (v: unknown) => typeof v === 'string' && /^[0-9a-f-]{36}$/.test(v);
// Which Claude Code process is reporting, and its count of turn events (newer mods).
const proc = (b: { inst?: unknown; turns?: unknown }) => ({ inst: typeof b.inst === 'string' ? b.inst.slice(0, 40) : undefined, turns: Number.isSafeInteger(b.turns) ? (b.turns as number) : undefined });
app.post('/api/bridge/poll', async (req, reply) => {
  const b = (req.body ?? {}) as bridge.PollIn;
  if (!sdkId(b.session)) return reply.code(400).send({ error: 'session' });
  return bridge.poll({ session: b.session, cwd: String(b.cwd ?? ''), surface: String(b.surface ?? 'terminal').slice(0, 20), running: typeof b.running === 'boolean' ? b.running : undefined, away: !!b.away, v: Number(b.v) || 1, build: Number(b.build) || 0, mode: MODES.has(String(b.mode)) || b.mode === 'dontAsk' ? String(b.mode) : undefined, fromPhone: typeof b.fromPhone === 'boolean' ? b.fromPhone : undefined, now: b.now === true, ...(Array.isArray(b.delivering) && { delivering: b.delivering.filter((x): x is string => typeof x === 'string').slice(0, 50) }), ...proc(b) }, gone(reply));
});
app.post('/api/bridge/turn', async (req, reply) => {
  const b = (req.body ?? {}) as { session?: string; phase?: string; fromPhone?: boolean; text?: string; failed?: boolean; inst?: unknown; turns?: unknown };
  if (!sdkId(b.session) || (b.phase !== 'start' && b.phase !== 'end')) return reply.code(400).send({ error: 'session, phase' });
  await bridge.turn({ session: b.session!, phase: b.phase, fromPhone: typeof b.fromPhone === 'boolean' ? b.fromPhone : undefined, text: typeof b.text === 'string' ? b.text.slice(0, 2000) : undefined, failed: !!b.failed, ...proc(b) });
  return { ok: true };
});
app.post('/api/bridge/beat', async (req, reply) => {
  const b = (req.body ?? {}) as { session?: string; inst?: unknown; turns?: unknown };
  if (!sdkId(b.session)) return reply.code(400).send({ error: 'session' });
  await bridge.beat({ session: b.session!, ...proc(b) });
  return { ok: true };
});
app.post('/api/bridge/archives', async (req, reply) => {
  const b = (req.body ?? {}) as { archived?: unknown; open?: unknown };
  const ids = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.startsWith('local_')).slice(0, 5000) : null);
  const archived = ids(b.archived), open = ids(b.open);
  if (!archived || !open) return reply.code(400).send({ error: 'archived, open' });
  return bridge.mirrorArchives(archived, open);
});
app.post('/api/bridge/mode-refused', async (req, reply) => {
  const b = (req.body ?? {}) as { session?: string; mode?: unknown; why?: unknown };
  if (!sdkId(b.session) || !MODES.has(String(b.mode))) return reply.code(400).send({ error: 'session, mode' });
  bridge.modeRefused(b.session!, String(b.mode), String(b.why ?? '').slice(0, 200));
  return { ok: true };
});
app.post('/api/bridge/dropped', async (req, reply) => {
  const b = (req.body ?? {}) as { session?: string; text?: unknown; why?: unknown; id?: unknown };
  if (!sdkId(b.session) || typeof b.text !== 'string') return reply.code(400).send({ error: 'session, text' });
  bridge.dropped(b.session!, b.text, String(b.why ?? '').slice(0, 300), typeof b.id === 'string' ? b.id : undefined);
  return { ok: true };
});
app.post('/api/bridge/taken', async (req, reply) => {
  const b = (req.body ?? {}) as { session?: string; id?: unknown };
  if (!sdkId(b.session) || typeof b.id !== 'string') return reply.code(400).send({ error: 'session, id' });
  bridge.taken(b.session!, b.id);
  return { ok: true };
});
app.post('/api/bridge/loop-ended', async (req, reply) => {
  const b = (req.body ?? {}) as { session?: string; loop?: unknown; ok?: unknown; why?: unknown };
  const s = sdkId(b.session) ? sessions.bySdk(b.session!) : undefined;
  if (!s || typeof b.loop !== 'string') return reply.code(400).send({ error: 'session, loop' });
  loops.endedThere(s.id, b.loop, b.ok === true, String(b.why ?? '').slice(0, 300));
  return { ok: true };
});
app.post('/api/bridge/rewound', async (req) => {
  const b = (req.body ?? {}) as { id?: unknown; ok?: unknown; why?: unknown };
  bridge.rewound(String(b.id), { ok: b.ok === true, why: b.why ? String(b.why).slice(0, 300) : undefined });
  return { ok: true };
});
app.post('/api/bridge/stream', async (req, reply) => {
  const b = (req.body ?? {}) as { session?: string; text?: unknown; fresh?: unknown };
  if (!sdkId(b.session) || !Array.isArray(b.text)) return reply.code(400).send({ error: 'session, text' });
  bridge.stream(b.session!, b.text.filter((t): t is string => typeof t === 'string').slice(0, 500), !!b.fresh);
  return { ok: true };
});
app.post('/api/bridge/ask', async (req, reply) => {
  const b = (req.body ?? {}) as { session?: string; tool?: unknown; input?: unknown; canAlways?: unknown };
  if (!sdkId(b.session) || typeof b.tool !== 'string') return reply.code(400).send({ error: 'session, tool' });
  const input = b.input && typeof b.input === 'object' ? b.input as Record<string, unknown> : {};
  return (await bridge.askPhone({ session: b.session!, tool: b.tool.slice(0, 200), input, canAlways: !!b.canAlways })) ?? reply.code(404).send({ error: 'no Relay session yet' });
});
app.post('/api/bridge/ask/:id/wait', async (req, reply) => bridge.waitAnswer((req.params as { id: string }).id, gone(reply)));
app.post('/api/bridge/ask/:id/cancel', async (req) => { bridge.cancelPhone((req.params as { id: string }).id); return { ok: true }; });

// Claude Code and Codex sessions started outside Relay (terminal, desktop app): list/search, then bring one in.
app.get('/api/outside-sessions', async (req) => {
  const q = String((req.query as { q?: unknown }).q ?? '').slice(0, 200), inRelay = sessions.sdkIds();
  return (await Promise.all([outsideSessions(q, inRelay), codex.outsideThreads(q, inRelay)])).flat().sort((a, b) => b.updated_at - a.updated_at);
});
app.post('/api/outside-sessions/:id/resume', async (req, reply) => {
  // Already brought in: that one. Shared with the bridge's imports so the two never make a copy each.
  const { id } = req.params as { id: string };
  const claude = await bridge.bringIn(id, 'acceptEdits');
  if (claude) return claude;
  // copy (Codex only): continue in a fork, for one that's still open on the computer.
  try { return (await codex.bringIn(id, (req.body as { copy?: unknown } | null)?.copy === true)) ?? reply.code(404).send({ error: 'session not found' }); }
  catch (e) { return reply.code((e as { statusCode?: number }).statusCode ?? 502).send({ error: (e as Error).message }); }
});

app.get('/api/recent-folders', async () => sessions.recentCwds().filter((c) => existsSync(c)));

app.get('/api/commands', async (req, reply) => {
  const q = req.query as { cwd?: string; agent?: string };
  const cwd = insideRoot(q.cwd || HOME);
  if (!cwd) return reply.code(400).send({ error: 'not a directory under home' });
  if (q.agent === 'codex') { try { return await codex.commands(cwd); } catch (e) { return reply.code(502).send({ error: (e as Error).message }); } }
  return commandsFor(cwd);
});

app.get('/api/models', async (req, reply) => {
  const agent = ((req.query as { agent?: string }).agent ?? 'claude') as Agent;
  if (!AGENTS.has(agent)) return reply.code(400).send({ error: 'unknown agent' });
  try { return await models(agent); } catch (e) { return reply.code(502).send({ error: (e as Error).message }); }
});
app.get('/api/usage', async (req) =>
  (await ((req.query as { agent?: string }).agent === 'codex' ? codex.planUsage() : planUsage())) ?? { plan: null, windows: [] });

app.patch('/api/sessions/:id', async (req, reply) => {
  const { id } = req.params as { id: string };
  if (!sessions.get(id)) return reply.code(404).send({ error: 'not found' });
  const b = (req.body ?? {}) as { title?: string; model?: string; permission_mode?: string; effort?: string | null; compact_window?: string | null; speed?: string | null };
  if (b.title !== undefined) {
    const title = typeof b.title === 'string' ? b.title.replace(/\s+/g, ' ').trim().slice(0, 120) : '';
    if (!title) return reply.code(400).send({ error: 'title must be non-empty' });
    renamedOnPhone(id, sessions.get(id)!.title);
    sessions.update(id, { title });
    if (sessions.get(id)!.agent === 'codex') void codex.rename(id, title);
    else if (!bridge.renameOnComputer(id, title)) await titleTranscript(sessions.get(id)!.sdk_session_id, title);
  }
  const p: Parameters<typeof applySettings>[1] = {};
  const { agent, model: curModel, speed: curSpeed } = sessions.get(id)!;
  if (b.model !== undefined) { if (!(await validModel(b.model, agent))) return reply.code(400).send({ error: 'bad model' }); p.model = b.model; }
  if (b.permission_mode !== undefined) { if (!MODES.has(b.permission_mode)) return reply.code(400).send({ error: 'bad mode' }); p.permission_mode = b.permission_mode; }
  if (b.effort !== undefined) { if (!(await validEffort(b.effort, agent, p.model ?? curModel))) return reply.code(400).send({ error: 'bad effort' }); p.effort = b.effort; }
  if (b.speed !== undefined) { if (!(await validSpeed(b.speed, agent, p.model ?? curModel))) return reply.code(400).send({ error: 'bad speed' }); p.speed = b.speed; }
  else if (p.model && !(await validSpeed(curSpeed, agent, p.model))) p.speed = null; // the new model doesn't have it (an older app doesn't say so)
  if (b.compact_window !== undefined) {
    if (agent === 'codex' && b.compact_window !== null) return reply.code(400).send({ error: 'Codex sessions have no auto-compact setting' });
    if (!validWindow(b.compact_window)) return reply.code(400).send({ error: 'bad window' });
    p.compact_window = b.compact_window;
  }
  const cur = sessions.get(id)! as Record<string, unknown>;
  for (const k of Object.keys(p) as (keyof typeof p)[]) if (cur[k] === p[k]) delete p[k];
  if (!Object.keys(p).length) return { ...sessions.get(id), live: isLive(id), resume: resumeCommand(sessions.get(id)!, codex.ownSocket()) }; // no-op: no note in the chat
  sessions.update(id, p);
  await applySettings(id, p);
  // A computer holds it but can't take the mode: the phone goes back to showing the one it really runs in.
  if (p.permission_mode && bridge.modeOnComputer(id, p.permission_mode) === 'refused') {
    sessions.update(id, { permission_mode: String(cur.permission_mode) });
    emit(id, 'relay_settings', { permission_mode: cur.permission_mode });
  }
  return { ...sessions.get(id), live: isLive(id), resume: resumeCommand(sessions.get(id)!, codex.ownSocket()) };
});

app.post('/api/sessions/:id/approvals/:aid', async (req, reply) => {
  const { id, aid } = req.params as { id: string; aid: string };
  const a = (req.body ?? {}) as Answer;
  if (a.decision !== 'allow' && a.decision !== 'deny') return reply.code(400).send({ error: 'decision must be allow or deny' });
  if (a.mode !== undefined && !MODES.has(a.mode)) return reply.code(400).send({ error: 'bad mode' });
  if (a.answers !== undefined && (typeof a.answers !== 'object' || a.answers === null || Array.isArray(a.answers) || Object.values(a.answers).some((v) => typeof v !== 'string')))
    return reply.code(400).send({ error: 'answers must map question to string' });
  return answerApproval(id, aid, a) ? { ok: true } : reply.code(410).send({ error: 'no longer waiting (answered, cancelled or server restarted)' });
});

app.get('/api/sessions/:id/tasks', async (req, reply) => {
  const { id } = req.params as { id: string };
  const s = sessions.get(id);
  if (!s) return reply.code(404).send({ error: 'not found' });
  const live = isLive(id);
  // A terminal or the desktop app holding the session keeps its background work going (its events come from the transcript).
  // Codex's are followed for as long as they run, loaded or not.
  const ev = tasksOf(id, live || s.agent === 'codex' || (!!s.sdk_session_id && heldOnComputer(s.sdk_session_id)));
  // Relay's own CLI reports its tasks as events; anything else running the session only leaves files.
  return withFileTasks(ev, s.sdk_session_id, !live && !!s.sdk_session_id && (await openElsewhere()).has(s.sdk_session_id), live);
});

async function workflowOf(id: string, wid: string) {
  const s = sessions.get(id);
  if (!s) return null;
  const live = isLive(id);
  const ev = tasksOf(id, live).find((t) => t.id === wid && t.type === 'local_workflow') ?? null;
  const evs = ev ? events.tasks(id).map((e) => e.data as any).filter((m) => m.task_id === wid) : [];
  const held = !live && !!s.sdk_session_id && (await openElsewhere()).has(s.sdk_session_id);
  return workflowDetail(s.sdk_session_id, wid, ev, evs.map((m) => m.workflow_progress).filter(Array.isArray),
    evs.find((m) => m.subtype === 'task_started'), held);
}

app.get('/api/sessions/:id/workflows/:wid', async (req, reply) => {
  const { id, wid } = req.params as { id: string; wid: string };
  return (await workflowOf(id, wid)) ?? reply.code(404).send({ error: 'no such workflow' });
});

// Relaunch a stopped run: agents that already finished come back from cache, the rest run again.
app.post('/api/sessions/:id/workflows/:wid/resume', async (req, reply) => {
  const { id, wid } = req.params as { id: string; wid: string };
  const w = await workflowOf(id, wid);
  if (!w) return reply.code(404).send({ error: 'no such workflow' });
  if (w.status === 'running' || w.status === 'pending') return reply.code(409).send({ error: 'still running' });
  if (!w.runId || !w.scriptPath) return reply.code(409).send({ error: "this run can't be resumed (its files are gone)" });
  await syncOutside(id);
  sendPrompt(id, `Resume the workflow "${w.name}" where it stopped: run the Workflow tool with scriptPath "${w.scriptPath}" and resumeFromRunId "${w.runId}".`, 'user', []);
  return { ok: true };
});

app.get('/api/sessions/:id/tasks/:tid/output', async (req, reply) => {
  const { id, tid } = req.params as { id: string; tid: string };
  const s = sessions.get(id);
  const out = s?.agent === 'codex' ? codex.taskOutput(id, tid) : s && (taskOutput(id, tid) || (s.sdk_session_id && await fileTaskOutput(s.sdk_session_id, tid)));
  return out || reply.code(404).send({ error: 'no output (yet)' });
});

app.post('/api/sessions/:id/tasks/:tid/stop', async (req, reply) => {
  const { id, tid } = req.params as { id: string; tid: string };
  return (await stopTask(id, tid)) ? { ok: true } : reply.code(409).send({ error: 'session not running' });
});

// A file attached on the phone, raw bytes (any type: it's the owner's own computer). Stored under uploads/files; the
// prompt then carries its path (attach.ts). ?name= is only a suggestion, cleaned.
// The body is left unread here (no buffering): saveUpload streams req.raw to disk. ?size= stands in for a missing
// Content-Length (Android streams chunked) for the up-front size and disk checks.
app.addContentTypeParser('application/octet-stream', (_req, _body, done) => done(null));
app.post('/api/uploads', async (req, reply) => {
  if (!String(req.headers['content-type']).startsWith('application/octet-stream')) return reply.code(415).send({ error: 'send the file as application/octet-stream' });
  const q = req.query as { name?: unknown; size?: unknown };
  const size = Number(req.headers['content-length'] ?? q.size);
  try {
    return await saveUpload(String(q.name ?? ''), req.raw, Number.isSafeInteger(size) && size >= 0 ? size : undefined);
  } catch (err) {
    const code = (err as { statusCode?: number }).statusCode;
    if (code === 413 || code === 507) return reply.code(code).header('connection', 'close').send({ error: (err as Error).message }); // rest of the body unread: drop the connection after
    throw err;
  }
});

app.get('/api/uploads/:file', async (req, reply) => {
  const m = /^([0-9a-f-]{36})\.(png|jpg|gif|webp)$/.exec((req.params as { file: string }).file);
  const type = m && Object.keys(IMAGE_TYPES).find((t) => IMAGE_TYPES[t] === m[2]);
  const path = m && type && uploadPath({ id: m[1], media_type: type });
  if (!path || !existsSync(path)) return reply.code(404).send({ error: 'not found' });
  return reply.header('content-type', type).header('cache-control', 'private, max-age=31536000, immutable').send(createReadStream(path));
});

app.get('/api/sessions/:id/children', async (req) => sessions.children((req.params as { id: string }).id).map((s) => ({ ...s, live: isLive(s.id) })));

app.get('/api/sessions/:id/context', async (req, reply) => {
  const { id } = req.params as { id: string };
  if (!sessions.get(id)) return reply.code(404).send({ error: 'not found' });
  return (await contextUsage(id)) ?? reply.code(409).send({ error: 'session not running; send a message first' });
});

app.get('/api/search', async (req) => {
  const text = String((req.query as { q?: unknown }).q ?? '').slice(0, 200);
  return search(text).map((s) => ({ ...s, live: isLive(s.id), waiting: waitingOn(s.id).length }));
});
const familyRead = new Set<string>();
app.get('/api/sessions', async () => {
  const held = await openElsewhere();
  // Sessions the desktop app started from another: their starter is in the transcript, open on the computer or not (once per run).
  for (const s of sessions.list()) if (s.sdk_session_id && s.agent === 'claude' && !familyRead.has(s.id)) {
    familyRead.add(s.id);
    void desktopFamily(s.sdk_session_id).then((f) => f?.parentHost && sessions.setFamily(s.id, null, f.parentHost)).catch(() => {});
  }
  const up = sessions.hostParents();
  return Promise.all(sessions.list().map(async (s) => {
    const live = isLive(s.id);
    // Not run by Relay right now: count work a terminal or the desktop app has going (recent files only, see watch.ts).
    const out = live || s.agent === 'codex' || !s.sdk_session_id ? null : await runningOutside(s.sdk_session_id, held.has(s.sdk_session_id));
    // Background commands and agents the computer reported in its transcript (files only cover agents and workflows).
    if (out && held.has(s.sdk_session_id!)) for (const t of tasksOf(s.id))
      if ((t.status === 'running' || t.status === 'pending') && !out.some((f) => f.id === t.id || (t.toolUseId && f.toolUseId === t.toolUseId))) out.push(t as never);
    const bg = out ? out.length : bgTasks(s.id);
    const wf = out ? out.filter((t) => t.type === 'local_workflow').length : bgWorkflows(s.id);
    return { ...s, parent_id: s.parent_id ?? up.get(s.id) ?? null, live, waiting: waitingOn(s.id).length, bg, wf, bridge: bridge.bridgeInfo(s.sdk_session_id) ?? codex.terminalInfo(s), loops: loops.shown(s.id) };
  }));
});

app.get('/api/sessions/:id', async (req, reply) => {
  const { id } = req.params as { id: string };
  await syncOutside(id); // messages added in the desktop app or a terminal since last time
  const s = sessions.get(id);
  if (!s) return reply.code(404).send({ error: 'not found' });
  // Also open in the desktop app or a terminal: that copy won't see what's sent from here.
  // With the bridge mod connected, prompts run in that copy instead, so it's no longer behind.
  const b = bridge.bridgeInfo(s.sdk_session_id) ?? codex.terminalInfo(s);
  const open_in = !b && s.sdk_session_id ? (await openElsewhere()).get(s.sdk_session_id) ?? null : null;
  // resume: what continues it in a terminal here; null = can't.
  return { ...s, live: isLive(s.id), waiting: waitingOn(s.id), open_in, bridge: b, plan: shownPlan(s.id), loops: loops.shown(s.id), resume: resumeCommand(s, codex.ownSocket()) };
});

// "Continue on your computer": the resume command onto this computer's clipboard. Built here from the session, so the
// phone can't put arbitrary text on the clipboard of the computer you'd paste it into a terminal on.
app.post('/api/sessions/:id/copy-resume', async (req, reply) => {
  const s = sessions.get((req.params as { id: string }).id);
  if (!s?.sdk_session_id) return reply.code(404).send({ error: 'not found' });
  if (!resumeCommand(s, codex.ownSocket())) return reply.code(409).send({ error: "Codex sessions can't be continued in a terminal on Windows yet." });
  try {
    if (s.agent === 'codex') await codex.loadThread(s); // its server is up and the thread loaded by the time it's pasted
    await copyHere(resumeCommand(s, codex.ownSocket())!); // which server that is, is known by now
  } catch (e) { return reply.code(409).send({ error: (e as Error).message }); }
  return { ok: true };
});

app.post('/api/sessions', async (req, reply) => {
  const b = req.body as { cwd?: string; agent?: Agent; model?: string; permission_mode?: string; prompt?: string; effort?: string | null; compact_window?: string | null; speed?: string | null; images?: InImage[]; files?: string[] };
  const agent = b.agent ?? 'claude';
  if (!AGENTS.has(agent)) return reply.code(400).send({ error: 'unknown agent' });
  const effort = b.effort ?? null, speed = b.speed ?? null, compact_window = agent === 'codex' ? null : b.compact_window ?? null;
  const cwd = b.cwd && insideRoot(b.cwd);
  let model = b.model;
  if (!model && agent === 'codex') {
    try { model = (await codex.modelList()).find((m) => m.isDefault)?.value; } catch (e) { return reply.code(502).send({ error: (e as Error).message }); }
  }
  model ??= 'opus';
  const permission_mode = b.permission_mode ?? 'acceptEdits';
  const prompt = b.prompt?.trim() ?? '';
  const files = attached(b.files);
  if (!files) return reply.code(400).send({ error: FILES_ERR });
  if (!cwd || !(await validModel(model, agent)) || !MODES.has(permission_mode) || !(await validEffort(effort, agent, model)) || !(await validSpeed(speed, agent, model)) || !validWindow(compact_window) || !validImages(b.images) || !(prompt || b.images?.length || files.length))
    return reply.code(400).send({ error: 'need cwd under home, valid model/mode and a prompt' });
  const id = randomUUID();
  sessions.create({ id, cwd, agent, model, permission_mode, effort, compact_window, speed, title: prompt.replace(/@\[([^\]\n]{1,120})\]\(session:[0-9a-f-]{36}\)/g, '@$1').replace(/\s+/g, ' ').slice(0, 80) || files[0]?.name || 'Image' });
  sendPrompt(id, prompt, 'user', saveImages(b.images ?? []), false, files);
  return sessions.get(id);
});

app.post('/api/sessions/:id/prompt', async (req, reply) => {
  const { id } = req.params as { id: string };
  const b = (req.body ?? {}) as { text?: string; images?: InImage[]; files?: string[]; stop?: boolean };
  const text = b.text?.trim() ?? '';
  if (!sessions.get(id)) return reply.code(404).send({ error: 'not found' });
  if (bridge.isClear(text) && !b.images?.length && !b.files?.length) { await syncOutside(id); return clear(id, b.stop === true); } // stop: what still runs may be stopped for it
  if (!validImages(b.images)) return reply.code(400).send({ error: `up to ${MAX_IMAGES} png/jpeg/gif/webp images` });
  const files = attached(b.files);
  if (!files) return reply.code(400).send({ error: FILES_ERR });
  if (!text && !b.images?.length && !files.length) return reply.code(400).send({ error: 'empty prompt' });
  await syncOutside(id); // so Claude continues from what was said on the computer too
  const images = saveImages(b.images ?? []);
  if (bridge.sendToBridge(id, text, images, 'user', files)) return { ok: true, bridged: true }; // open on the computer: runs there
  sendPrompt(id, text, 'user', images, false, files);
  return { ok: true };
});

// Side chat: answered from a fork of the transcript, never added to the session.
app.post('/api/sessions/:id/btw', async (req, reply) => {
  const { id } = req.params as { id: string };
  const s = sessions.get(id);
  if (!s) return reply.code(404).send({ error: 'not found' });
  const b = (req.body ?? {}) as { text?: unknown; history?: unknown };
  const text = typeof b.text === 'string' ? b.text.trim() : '';
  if (!text || text.length > 20_000) return reply.code(400).send({ error: 'need a question' });
  const history: BtwTurn[] = (Array.isArray(b.history) ? b.history : [])
    .filter((h): h is BtwTurn => typeof h?.q === 'string' && typeof h?.a === 'string')
    .slice(-10).map((h) => ({ q: h.q.slice(0, 20_000), a: h.a.slice(0, 20_000) }));
  if (!s.sdk_session_id) return reply.code(409).send({ error: 'Send a message first' });
  try { return { answer: await btw(id, text, history) }; }
  catch (e) { req.log.warn({ err: e }, 'btw failed'); return reply.code(502).send({ error: (e as Error).message }); }
});

// Held by a Stop on the computer, nobody there: close that Claude Code and run the phone's prompts here.
app.post('/api/sessions/:id/takeover', async (req, reply) => {
  const r = await bridge.takeOver((req.params as { id: string }).id);
  return 'error' in r ? reply.code(r.code).send({ error: r.error }) : r;
});
// A prompt still waiting for the computer, taken back.
app.delete('/api/sessions/:id/queued/:seq', async (req, reply) => {
  const { id, seq } = req.params as { id: string; seq: string };
  if (bridge.cancelQueued(id, Number(seq))) return { ok: true };
  const delivered = events.after(id, Number(seq)).some((e) => e.type === 'relay_delivered' && (e.data as { seq?: number }).seq === Number(seq));
  return reply.code(409).send({ error: delivered
    ? "Claude Code on your computer already has it: it runs when this turn ends and can't be taken back from there"
    : "It isn't waiting anymore: it ran, or was dropped" });
});
// A turn stopped by a plan limit: carry on once it resets (limit.ts), or not after all.
app.post('/api/sessions/:id/limit/:seq', async (req, reply) => {
  const { id, seq } = req.params as { id: string; seq: string };
  if (!sessions.get(id)) return reply.code(404).send({ error: 'not found' });
  const why = limit.schedule(id, Number(seq));
  return why ? reply.code(409).send({ error: why }) : { ok: true };
});
app.delete('/api/sessions/:id/limit', async (req, reply) =>
  limit.cancel((req.params as { id: string }).id) ? { ok: true } : reply.code(409).send({ error: "It isn't scheduled anymore" }));
app.post('/api/sessions/:id/interrupt', async (req) => {
  const { id } = req.params as { id: string };
  if (!isLive(id) && bridge.interruptBridge(id)) { limit.cancel(id); loops.stopped(id); return { ok: true }; }
  await interrupt(id);
  return { ok: true };
});
// What goes on by itself (loops.ts): one of the session's loops, scheduled jobs or its goal. Only a goal pauses.
app.post('/api/sessions/:id/loops/:loop/:what', async (req, reply) => {
  const { id, loop, what } = req.params as { id: string; loop: string; what: string };
  if (!['stop', 'pause', 'resume'].includes(what)) return reply.code(400).send({ error: 'stop, pause or resume' });
  if (!sessions.get(id)) return reply.code(404).send({ error: 'not found' });
  const why = await loops.act(id, loop, what).catch((e: Error) => e.message);
  return why ? reply.code(409).send({ error: why }) : { ok: true };
});

app.get('/api/sessions/:id/prompts', async (req, reply) => {
  const { id } = req.params as { id: string };
  return sessions.get(id) ? promptsOf(id) : reply.code(404).send({ error: 'not found' });
});
app.post('/api/sessions/:id/rewind', async (req, reply) => {
  const { id } = req.params as { id: string };
  const b = (req.body ?? {}) as { seq?: unknown; code?: unknown };
  if (!Number.isInteger(b.seq)) return reply.code(400).send({ error: 'seq' });
  return rewind(id, b.seq as number, b.code === true, {
    running: (x) => sessions.get(x)?.status === 'running' || !!bridge.bridgeInfo(sessions.get(x)?.sdk_session_id)?.running,
    onComputer: async (sdk, at) => bridge.rewindOnComputer(sdk, at),
    closeOwn,
    emit,
  });
});

app.post('/api/sessions/:id/archive', async (req, reply) => {
  const { id } = req.params as { id: string };
  // Archive the whole subtree with it.
  const ids = [id];
  for (let i = 0; i < ids.length; i++) ids.push(...sessions.children(ids[i]).map((c) => c.id));
  // Archived first: a sub-session being stopped reports to its parent, which must not start on it.
  if (!ids.map((x) => sessions.archive(x))[0]) return reply.code(404).send({ error: 'not found' });
  await Promise.all(ids.map((x) => interrupt(x)));
  return { ok: true };
});

// Delete for good: the session, its sub-sessions, their history and the images only they used.
app.delete('/api/sessions/:id', async (req, reply) => {
  const { id } = req.params as { id: string };
  if (!sessions.get(id)) return reply.code(404).send({ error: 'not found' });
  // Open on the computer: deleting its transcript there leaves that Claude Code going on from memory, writing a new
  // transcript with only what comes next (and Relay brings that back in as a new session without the history).
  const tree = [id];
  for (let i = 0; i < tree.length; i++) tree.push(...sessions.children(tree[i]).map((c) => c.id));
  for (const sid of tree) {
    const s = sessions.get(sid)!, where = s.sdk_session_id ? heldWhere(s.sdk_session_id) : null;
    if (where) return reply.code(409).send({ error: `"${s.title}" is open in ${where === 'desktop' ? 'the desktop app' : 'a terminal'} on your computer. Close or delete it there first, or archive it here.` });
  }
  return { ok: true, ...(await removeTree(id)) };
});

// ---------------------------------------------------------------- changes (git)
const gitDir = (d: unknown) => (typeof d === 'string' && d ? insideRoot(d) : null);
const commitMessage = (m: unknown) => (typeof m === 'string' && m.trim() && m.length <= 10_000 ? m.trim() : null);
const bad = (msg: string, code = 400) => Object.assign(new Error(msg), { statusCode: code });

app.get('/api/git', async (req, reply) => {
  const dir = gitDir((req.query as { dir?: unknown }).dir);
  return dir ? gitStatus(dir) : reply.code(400).send({ error: 'not a folder under home' });
});

app.get('/api/git/diff', async (req, reply) => {
  const q = req.query as { dir?: unknown; path?: unknown; from?: unknown; to?: unknown };
  const dir = gitDir(q.dir), root = dir && await repoRoot(dir);
  if (!root) throw bad('not a git repository under home');
  const path = safePath(root, String(q.path ?? ''));
  if (!path) throw bad('bad path');
  const trees = q.from !== undefined || q.to !== undefined;
  if (trees && !(SHA.test(String(q.from)) && SHA.test(String(q.to)))) throw bad('bad sha');
  const text = await fileDiff(root, path, trees ? String(q.from) : undefined, trees ? String(q.to) : undefined);
  return reply.type('text/plain; charset=utf-8').send(text);
});

app.post('/api/git/commit', async (req) => {
  const b = (req.body ?? {}) as { dir?: unknown; message?: unknown };
  const dir = gitDir(b.dir), root = dir && await repoRoot(dir), message = commitMessage(b.message);
  if (!root) throw bad('not a git repository under home');
  if (!message) throw bad('need a commit message');
  return { commit: await commitAll(root, message) };
});

// Push, pull request, CI (ship.ts). The bodies name what the user saw; ship.ts checks it's still so.
const shipRoot = async (dir: unknown) => { const d = gitDir(dir), root = d && await repoRoot(d); if (!root) throw bad('not a git repository under home'); return root; };
app.get('/api/git/push', async (req) => ship.target(await shipRoot((req.query as { dir?: unknown }).dir)));
app.get('/api/git/pr', async (req) => ship.prInfo(await shipRoot((req.query as { dir?: unknown }).dir)));
app.get('/api/git/branch', async (req) => { const q = req.query as { dir?: unknown; base?: unknown }; return ship.branchChanges(await shipRoot(q.dir), q.base); });
app.post('/api/git/push', async (req) => {
  const b = (req.body ?? {}) as ship.Confirmed & { dir?: unknown; session?: unknown }, root = await shipRoot(b.dir);
  const t = await ship.push(root, b);
  if (typeof b.session === 'string' && sessions.get(b.session)) {
    noteForAgent(b.session, `The user pushed branch ${t.branch} (${t.head.slice(0, 7)}) to ${t.remote}.`);
    void ship.followPush(b.session, root, t); // not awaited: it asks GitHub
  }
  return { remote: t.remote, branch: t.branch, head: t.head };
});
app.post('/api/git/pr', async (req) => {
  const b = (req.body ?? {}) as ship.Confirmed & { dir?: unknown; session?: unknown }, root = await shipRoot(b.dir);
  const { pr, existing, w } = await ship.createPr(root, b);
  if (!existing && typeof b.session === 'string' && sessions.get(b.session)) {
    noteForAgent(b.session, `The user opened pull request #${pr.number} from branch ${w.t.branch}: ${pr.url}`);
    ship.follow(b.session, root, w.repo, w.t, pr);
  }
  return { pr, existing };
});
app.post('/api/sessions/:id/checks/:seq/fix', async (req) => {
  const { id, seq } = req.params as { id: string; seq: string };
  if (!sessions.get(id) || !Number.isInteger(Number(seq))) throw bad('not found', 404);
  const text = await ship.fixPrompt(id, Number(seq));
  await syncOutside(id);
  // Nothing awaited from here on: a second tap finds it sent, and one that couldn't be sent can be tried again.
  ship.notSent(id, Number(seq));
  sendPrompt(id, text); // or to the computer, when it's open there
  emit(id, 'relay_checks_sent', { seq: Number(seq) });
  return { ok: true };
});

const fileList = (p: string[]) => (p.length > 10 ? `${p.length} files` : p.join(', '));

/** The relay_changes event at `seq`, still open (not reverted or committed). */
function turnChange(id: string, seqParam: string) {
  const seq = Number(seqParam);
  const log = Number.isInteger(seq) && seq > 0 && sessions.get(id) ? events.after(id, seq - 1) : [];
  if (log[0]?.seq !== seq || log[0].type !== 'relay_changes') throw bad('no such change', 404);
  if (log.some((e) => e.type === 'relay_changes_done' && (e.data as { seq?: number }).seq === seq)) throw bad('already reverted or committed', 409);
  const d = log[0].data as { root: string; from: string; to: string; files: FileChange[]; truncated?: boolean };
  if (d.truncated) throw bad('too many files in this change to do that from here', 409);
  const root = insideRoot(d.root);
  if (!root) throw bad('repository is gone', 409);
  return { ...d, root, seq };
}

app.post('/api/sessions/:id/changes/:seq/revert', async (req, reply) => {
  const { id, seq } = req.params as { id: string; seq: string };
  const c = turnChange(id, seq);
  let reverted: string[];
  try { reverted = await revert(c.root, c.from, c.to, c.files); }
  catch (e) { const conflicts = (e as { conflicts?: string[] }).conflicts; if (conflicts) return reply.code(409).send({ error: (e as Error).message, conflicts }); throw e; }
  emit(id, 'relay_changes_done', { seq: c.seq, action: 'reverted', files: reverted });
  noteForAgent(id, `The user reverted your changes to ${fileList(reverted)} from a previous turn.`);
  return { reverted };
});

app.post('/api/sessions/:id/changes/:seq/commit', async (req) => {
  const { id, seq } = req.params as { id: string; seq: string };
  const message = commitMessage((req.body as { message?: unknown } | undefined)?.message);
  if (!message) throw bad('need a commit message');
  const c = turnChange(id, seq);
  const commit = await commitTurn(c.root, c.to, c.files, message);
  emit(id, 'relay_changes_done', { seq: c.seq, action: 'committed', commit, files: c.files.map((f) => f.path) });
  noteForAgent(id, `The user committed your changes to ${fileList(c.files.map((f) => f.path))} as ${commit}.`);
  return { commit };
});

app.post('/api/sessions/:id/second-opinion', async (req) => {
  const { id } = req.params as { id: string };
  if (!sessions.get(id)) throw bad('not found', 404);
  const seq = (req.body as { seq?: unknown } | undefined)?.seq;
  if (seq !== undefined && !Number.isInteger(seq)) throw bad('bad seq');
  return secondOpinion(id, seq as number | undefined);
});

// ---------------------------------------------------------------- previews
// A second listener serves previews only (preview.ts), published once by the installer at a fixed tailnet HTTPS port.
// Linux service: a private socket next to Relay's; otherwise a loopback port.
const PREVIEW_SOCKET = process.env.RELAY_PREVIEW_SOCKET ?? (process.env.RELAY_SOCKET ? join(dirname(process.env.RELAY_SOCKET), 'relay-preview.sock') : undefined);
let previewAt: string | number = 0; // the socket path or port it ended up on
const ownPorts = () => [PORT, ...(typeof previewAt === 'number' ? [previewAt] : []), ...(process.platform === 'win32' ? [Number(process.env.RELAY_CODEX_PORT) || 8790] : [])];
app.get('/api/previews', async () => {
  const [list, at] = await Promise.all([preview.userPorts(ownPorts()), preview.previewOrigin(preview.serveTarget(previewAt))]);
  return { ...list, ...at };
});
const previews = preview.previewServer(OWNER, ownPorts);
app.addHook('onClose', async () => { previews.closeAllConnections(); previews.close(); });
app.post('/api/previews', async (req, reply) => {
  const port = (req.body as { port?: unknown } | undefined)?.port;
  if (!preview.okPort(port, ownPorts())) throw bad('bad port');
  const at = await preview.previewOrigin(preview.serveTarget(previewAt));
  return at.url ? { url: `${at.url}/__relay/${port}` } : reply.code(409).send({ error: 'Previews need a one-time setup', fix: at.fix });
});

// Older history, a page at a time: drawable events before ?before=seq; `before` in the reply is the next cursor (0 = start reached).
const pageSize = (v: unknown) => Math.min(500, Math.max(1, Number(v) || 150));
app.get('/api/sessions/:id/events', async (req, reply) => {
  const { id } = req.params as { id: string };
  const qs = req.query as { before?: string; limit?: string };
  return sessions.get(id) ? events.page(id, Number(qs.before) || Number.MAX_SAFE_INTEGER, pageSize(qs.limit)) : reply.code(404).send({ error: 'not found' });
});

// Replay drawable events after ?after=seq (or, with ?limit=N on a fresh open, only the newest N; relay_caught_up.before
// is then the cursor for /api/sessions/:id/events), then stream live. SQLite is synchronous, so subscribing
// and reading the backlog in one tick leaves no gap; the client dedupes by seq anyway.
app.get('/ws/sessions/:id', { websocket: true }, (socket, req) => {
  const { id } = req.params as { id: string };
  const qs = req.query as { after?: string; limit?: string };
  const after = Number(qs.after ?? 0) || 0;
  if (!sessions.get(id)) return socket.close(4404, 'not found');
  const unsub = subscribe(id, (e) => socket.send(JSON.stringify('seq' in e ? slim(e) : e)));
  const backlog = !after && qs.limit ? events.page(id, Number.MAX_SAFE_INTEGER, pageSize(qs.limit)) : { events: events.shownAfter(id, after), before: 0 };
  for (const e of backlog.events) socket.send(JSON.stringify(e));
  socket.send(JSON.stringify({ type: 'relay_caught_up', before: backlog.before }));
  for (const data of codex.liveOutputs(id)) socket.send(JSON.stringify({ type: 'partial', data }));
  const ping = setInterval(() => socket.ping(), 25_000);
  sockets++;
  socket.on('close', () => { sockets--; unsub(); clearInterval(ping); });
});

// Machine-wide notification stream for the phone's background service (approvals, finished turns).
app.get('/ws/notices', { websocket: true }, (socket) => {
  const unsub = subscribeNotices((n) => socket.send(JSON.stringify(n)));
  const ping = setInterval(() => socket.ping(), 25_000);
  sockets++;
  socket.on('close', () => { sockets--; unsub(); clearInterval(ping); });
});

// Sideload the Android app over the tailnet: https://<host>/relay.apk
const apk = fileURLToPath(new URL('../../android/app/build/outputs/apk/release/app-release.apk', import.meta.url));
app.get('/relay.apk', async (_req, reply) => {
  if (!existsSync(apk)) return reply.code(404).send({ error: 'apk not built' });
  reply.header('content-type', 'application/vnd.android.package-archive').header('content-disposition', 'attachment; filename="Relay.apk"');
  return reply.send(createReadStream(apk));
});

// Release bundle: web/ sits next to server.mjs. Source checkout: server/dist -> ../../web/dist.
const webDist = [new URL('./web', import.meta.url), new URL('../../web/dist', import.meta.url)].map((u) => fileURLToPath(u)).find((p) => existsSync(join(p, 'index.html'))) ?? fileURLToPath(new URL('../../web/dist', import.meta.url));
if (existsSync(webDist)) {
  await app.register(fastifyStatic, { root: webDist });
  app.setNotFoundHandler((req, reply) =>
    req.url.startsWith('/api') || req.url.startsWith('/ws') ? reply.code(404).send({ error: 'not found' }) : reply.sendFile('index.html'));
}

// Across a restart (bridge.ts waitingNow, runner.ts keptNow): what the phone sent that no computer has taken yet, prompts
// shown before their transcript copy, and the repo as running turns found it. Written each second it changed and as
// Relay stops (a signal, or the update drain's exit), so a crash keeps them too; queued prompts nobody kept are then
// marked dropped (dropLost).
const KEPT = join(dataDir, 'restart.json');
const kept = (() => { try { return JSON.parse(readFileSync(KEPT, 'utf8')) as { waiting?: bridge.Waiting[]; runner?: Parameters<typeof restoreKept>[0] }; } catch { return null; } })();
rmSync(KEPT, { force: true });
if (kept) { bridge.restoreWaiting(kept.waiting ?? []); restoreKept(kept.runner ?? {}); }
stopLostTasks();
codex.restoreCards();
limit.restore();
loops.restore(cutOff);
dropLost(new Set((kept?.waiting ?? []).flatMap((w) => [...(w.queue ?? []), ...(w.later ?? []), ...(w.held?.prompts ?? [])].flatMap((c) => (c.seq ? [c.seq] : [])))));
const keep = keepSaving(KEPT);
process.on('exit', keep);
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.once(sig, () => {
  keep();
  // Codex's shared server goes on, turns and all, and the next Relay follows them. One of Relay's own is stopped along with it
  // under a supervisor; elsewhere that goes on too.
  void (supervisedRun ? codex.quit() : Promise.resolve()).finally(() => { keep(); process.kill(process.pid, sig); });
});

// RELAY_SOCKET: listen on a Unix socket only this user (and root's tailscaled) can open, so other local accounts can't
// connect and fake the owner header. Otherwise loopback TCP (Windows, dev).
const SOCKET = process.env.RELAY_SOCKET;
if (SOCKET) {
  // Remove only a stale socket: if something answers on it, another Relay owns it.
  const live = await new Promise<boolean>((res) => { const c = connect(SOCKET).once('connect', () => { c.destroy(); res(true); }).once('error', () => res(false)); });
  if (live) { app.log.error({ socket: SOCKET }, 'another Relay is already listening on this socket; unset RELAY_SOCKET or pick another path'); process.exit(1); }
  rmSync(SOCKET, { force: true });
  const mask = process.umask(0o177);
  try { await app.listen({ path: SOCKET }); } finally { process.umask(mask); }
  chmodSync(SOCKET, 0o600);
} else await app.listen({ host: '127.0.0.1', port: PORT });
bridge.advertise(SOCKET ? { socket: SOCKET } : { port: (app.server.address() as AddressInfo).port });
// Turns a restart cut off: told in their chats, and carried on (runner.ts). Before anything waits, so no new message is taken for one from before.
// What waits for a plan limit's reset starts after that: a chat being picked up still looks idle.
void resumeCutOff(cutOff).catch((err) => app.log.warn({ err }, 'resume after restart')).finally(() => { limit.start(); loops.start(cutOff); void codex.regainAll().finally(codex.watchTerminals); });
ship.followAgain();
watchForUpdate((m) => app.log.info(m));
update.startUpdater((m) => app.log.warn(m));
startAwake((m) => app.log.warn(m));

// Previews never stop Relay from starting: a failed listener is logged and the API offers the setup fix.
const listen = (arg: object) => new Promise<void>((ok, fail) => { previews.once('error', fail).listen(arg, () => { previews.off('error', fail); ok(); }); });
try {
  if (PREVIEW_SOCKET) {
    rmSync(PREVIEW_SOCKET, { force: true }); // ours: the main socket check above already proved no other Relay runs
    const mask = process.umask(0o177);
    try { await listen({ path: PREVIEW_SOCKET }); } finally { process.umask(mask); }
    chmodSync(PREVIEW_SOCKET, 0o600);
    previewAt = PREVIEW_SOCKET;
  } else {
    const fixed = Number(process.env.RELAY_PREVIEW_PORT) || 0;
    let port = fixed || (PORT ? PORT + 1 : 0);
    for (;; port++) {
      try { await listen({ host: '127.0.0.1', port }); break; }
      catch (e) { if (fixed || !port || (e as NodeJS.ErrnoException).code !== 'EADDRINUSE' || port > 65534) throw e; } // default port taken: next one
    }
    previewAt = (previews.address() as AddressInfo).port;
  }
  app.log.info({ preview: previewAt }, 'previews listening');
} catch (err) { app.log.warn({ err }, 'previews unavailable'); }
// Index outside Claude Code sessions in the background so the first Resume opens fast.
setTimeout(() => { outsideSessions('', new Set()).catch(() => {}); }, 5000).unref();
// Old archived history out, and a weekly VACUUM (db.ts prune): a minute after start, then daily.
const pruneDb = () => { try { const r = prune(); if (r.sessions || r.orphans || r.unsent || r.vacuumed) app.log.info(r, 'database pruned'); } catch (err) { app.log.warn({ err }, 'database prune'); } };
setTimeout(pruneDb, 60_000).unref();
setInterval(pruneDb, 86_400_000).unref();
app.log.info({ owner: OWNER }, 'relay up');
