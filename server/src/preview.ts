// Live preview of dev servers: list the ports this user's programs listen on, and serve them on the tailnet through
// ONE fixed origin. The installer maps an HTTPS port (`tailscale serve --https=8443`) to Relay's preview listener once;
// /__relay/<port>/ picks the dev server (a cookie), and everything else on that origin is proxied to it.
// Relay never changes `tailscale serve` itself: on Linux that needs root while Relay's own mapping is a socket.
import { execFile } from 'node:child_process';
import { readFileSync, readdirSync, readlinkSync } from 'node:fs';
import { basename } from 'node:path';
import http from 'node:http';
import net, { type LookupFunction } from 'node:net';
import type { Duplex } from 'node:stream';

export type Port = { port: number; name: string; pid: number };
const ts = () => process.env.RELAY_TS_BIN ?? 'tailscale';
const run = (bin: string, args: string[], timeout = 15_000) => new Promise<string>((done, fail) =>
  execFile(bin, args, { encoding: 'utf8', timeout, windowsHide: true }, (err, out, errOut) =>
    err ? fail(Object.assign(new Error((errOut || out || err.message).trim()), { out: `${out}\n${errOut}` })) : done(out)));

// ---------------------------------------------------------------- listening ports
const RUNTIMES = /^(node|nodejs|bun|deno|python[\d.]*|ruby|php|java|dotnet|npm|npx|pnpm|yarn)(\.exe)?$/i;
/** "node vite" reads better than "node": for interpreters, add the script's name. */
function niceName(comm: string, args: string[]): string {
  if (!RUNTIMES.test(comm)) return comm;
  const script = args.slice(1).find((a) => !a.startsWith('-'));
  return script && /^[\w@./\\:-]+$/.test(script) ? `${comm} ${basename(script)}` : comm; // a file, not `-e` code
}

function linuxPorts(): Port[] {
  const uid = process.getuid!();
  const inodes = new Map<string, number>(); // socket inode -> port
  for (const f of ['/proc/net/tcp', '/proc/net/tcp6']) {
    let text = '';
    try { text = readFileSync(f, 'utf8'); } catch { continue; } // no IPv6
    for (const line of text.split('\n').slice(1)) {
      const c = line.trim().split(/\s+/);
      if (c[3] !== '0A' || Number(c[7]) !== uid) continue; // 0A = LISTEN, and ours
      inodes.set(c[9], parseInt(c[1].split(':').pop()!, 16));
    }
  }
  const out = new Map<number, Port>();
  for (const pid of readdirSync('/proc').filter((d) => /^\d+$/.test(d))) {
    let fds: string[];
    try { fds = readdirSync(`/proc/${pid}/fd`); } catch { continue; } // someone else's process, or gone
    for (const fd of fds) {
      let link: string;
      try { link = readlinkSync(`/proc/${pid}/fd/${fd}`); } catch { continue; }
      const port = link.startsWith('socket:[') ? inodes.get(link.slice(8, -1)) : undefined;
      if (port === undefined || out.has(port)) continue;
      let comm = '', args: string[] = [];
      try { comm = readFileSync(`/proc/${pid}/comm`, 'utf8').trim(); args = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean); } catch { /* gone */ }
      out.set(port, { port, name: niceName(comm, args), pid: Number(pid) });
    }
  }
  // Listening sockets whose process we couldn't see (fd passed elsewhere) still count.
  for (const port of inodes.values()) if (!out.has(port)) out.set(port, { port, name: '', pid: 0 });
  return [...out.values()];
}

// ponytail: macOS/Windows parsing is best effort and untested on those systems.
async function macPorts(): Promise<Port[]> {
  const out = new Map<number, Port>();
  let pid = 0, name = '';
  // lsof exits 1 when nothing listens.
  const text = await run('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-F', 'pcn']).catch((e) => (e.out.trim() ? Promise.reject(e) : ''));
  for (const l of text.split('\n')) {
    if (l[0] === 'p') pid = Number(l.slice(1));
    else if (l[0] === 'c') name = l.slice(1);
    else if (l[0] === 'n') { const port = Number(l.split(':').pop()); if (port && !out.has(port)) out.set(port, { port, name, pid }); }
  }
  return [...out.values()];
}

async function windowsPorts(): Promise<Port[]> {
  const names = new Map<number, string>();
  for (const l of (await run('tasklist', ['/fo', 'csv', '/nh'])).split('\n')) {
    const m = /^"([^"]*)","(\d+)"/.exec(l.trim());
    if (m) names.set(Number(m[2]), m[1].replace(/\.exe$/i, ''));
  }
  const out = new Map<number, Port>();
  for (const l of (await run('netstat', ['-ano'])).split('\n')) {
    const c = l.trim().split(/\s+/);
    if (c[0] !== 'TCP' || c[3] !== 'LISTENING') continue;
    const port = Number(c[1].split(':').pop()), pid = Number(c[4]);
    if (port && !out.has(port)) out.set(port, { port, name: names.get(pid) ?? '', pid });
  }
  return [...out.values()];
}

export const listPorts = (): Promise<Port[]> =>
  process.platform === 'linux' ? Promise.resolve(linuxPorts()) : process.platform === 'darwin' ? macPorts() : windowsPorts();

// ---------------------------------------------------------------- which ports may be previewed
/** A port number the apps may ask for: unprivileged and not one of Relay's own. */
export const okPort = (n: unknown, skip: number[]): n is number => Number.isInteger(n) && (n as number) >= 1024 && (n as number) <= 65535 && !skip.includes(n as number);

/** This user's listening ports, minus privileged ones and Relay's own (this process, and `skip`). */
export async function userPorts(skip: number[] = []): Promise<{ ports: { port: number; name: string }[]; error?: string }> {
  let list: Port[];
  try { list = await listPorts(); } catch (e) { return { ports: [], error: `Could not list ports: ${(e as Error).message}` }; }
  return { ports: list.filter((p) => okPort(p.port, skip) && p.pid !== process.pid).sort((a, b) => a.port - b.port).map(({ port, name }) => ({ port, name })) };
}

// ---------------------------------------------------------------- the preview listener
// Try 127.0.0.1, then [::1]: dev servers bind one or the other ("localhost" means either).
const both: LookupFunction = (_h, o, cb) => (o.all ? (cb as any)(null, [{ address: '127.0.0.1', family: 4 }, { address: '::1', family: 6 }]) : cb(null, '127.0.0.1', 4));
const target = (port: number) => ({ host: 'localhost', port, lookup: both, autoSelectFamily: true });

/** Request headers as the dev server should see them: its own Host/Origin, no tailnet identity. */
function upstreamHeaders(h: http.IncomingHttpHeaders, port: number) {
  const out: http.IncomingHttpHeaders = { ...h, host: `localhost:${port}` };
  if (out.origin) out.origin = `http://localhost:${port}`; // dev servers refuse HMR sockets from a "foreign" origin
  for (const k of Object.keys(out)) if (k.startsWith('tailscale-')) delete out[k];
  return out;
}

const COOKIE = 'relay_preview';
const PICK = /^\/__relay\/(\d{1,5})(\/[^?]*)?(\?.*)?$/;
const esc = (t: string) => t.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/**
 * The preview listener: owner only. GET /__relay/<port>/<rest> picks a dev server (cookie) and redirects to /<rest>;
 * every other request, WebSocket upgrades included, goes to the picked one. `skip`: Relay's own ports.
 */
export function previewServer(owner: string, skip: () => number[]): http.Server {
  const picker = async (res: http.ServerResponse, code: number, why: string) => {
    const { ports } = await userPorts(skip());
    const items = ports.map((p) => `<li><a href="/__relay/${p.port}/">${p.port}</a> ${esc(p.name)}</li>`).join('');
    res.writeHead(code, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      .end(`<!doctype html><meta name="viewport" content="width=device-width"><title>Preview</title><p>${esc(why)}</p>` +
        (items ? `<ul>${items}</ul>` : '<p>Nothing is listening on this computer right now.</p>'));
  };
  const picked = (h: http.IncomingHttpHeaders) => {
    const n = Number(/(?:^|;\s*)relay_preview=(\d+)/.exec(h.cookie ?? '')?.[1]);
    return okPort(n, skip()) ? n : null;
  };
  const tunnels = new Set<Duplex>();
  const server = http.createServer(async (req, res) => {
    try {
      if (req.headers['tailscale-user-login'] !== owner) { res.writeHead(403, { 'content-type': 'text/plain' }).end('forbidden'); return; }
      const m = PICK.exec(req.url ?? '');
      if (m) {
        const port = Number(m[1]);
        if (!okPort(port, skip())) return picker(res, 400, `Port ${port} can't be previewed.`);
        if (!(await userPorts(skip())).ports.some((p) => p.port === port)) return picker(res, 502, `Nothing is listening on port ${port}.`);
        // Leading slashes collapsed: "//host" (or "/\host", which browsers read the same) would send the browser to another site.
        res.writeHead(302, { location: `/${(m[2] ?? '').replace(/^[/\\]+/, '')}${m[3] ?? ''}`, 'cache-control': 'no-store',
          'set-cookie': `${COOKIE}=${port}; Path=/; Secure; HttpOnly; SameSite=Lax` }).end();
        return;
      }
      const port = picked(req.headers);
      if (!port) return picker(res, 200, 'Pick what to preview:');
      const self = `http://localhost:${port}`;
      const up = http.request({ ...target(port), method: req.method, path: req.url, headers: upstreamHeaders(req.headers, port) }, (r) => {
        const h = { ...r.headers };
        if (h.location?.startsWith(self)) h.location = h.location.slice(self.length) || '/'; // stay on the preview origin
        res.writeHead(r.statusCode ?? 502, h);
        r.pipe(res);
      });
      up.on('error', () => { if (!res.headersSent) void picker(res, 502, `Nothing is answering on port ${port}.`); else res.destroy(); });
      req.pipe(up);
    } catch { if (!res.headersSent) res.writeHead(500).end(); }
  });
  server.on('upgrade', (req, sock, head) => {
    const port = picked(req.headers);
    if (req.headers['tailscale-user-login'] !== owner || !port) { sock.end('HTTP/1.1 403 Forbidden\r\nconnection: close\r\n\r\n'); return; }
    const up = net.connect(target(port), () => {
      const lines = Object.entries(upstreamHeaders(req.headers, port)).flatMap(([k, v]) => (Array.isArray(v) ? v : v === undefined ? [] : [v]).map((x) => `${k}: ${x}`));
      up.write(`${req.method} ${req.url} HTTP/1.1\r\n${lines.join('\r\n')}\r\n\r\n`);
      if (head.length) up.write(head);
      up.pipe(sock).pipe(up);
    });
    up.on('error', () => sock.destroy());
    sock.on('error', () => up.destroy());
    tunnels.add(sock);
    sock.on('close', () => { tunnels.delete(sock); up.destroy(); });
  });
  const closeAll = server.closeAllConnections.bind(server);
  server.closeAllConnections = () => { tunnels.forEach((s) => s.destroy()); closeAll(); }; // upgraded sockets aren't the server's any more
  return server;
}

// ---------------------------------------------------------------- the public origin
/** What `tailscale serve` should point at for a listener: "unix:<path>" or "http://127.0.0.1:<port>". */
export const serveTarget = (l: string | number) => (typeof l === 'string' ? `unix:${l}` : `http://127.0.0.1:${l}`);
const norm = (t: string) => (/^(unix:|https?:)/.test(t) ? t : `http://${t}`).replace('//localhost:', '//127.0.0.1:').replace(/\/$/, '');

let cached: { at: number; value: Promise<{ url?: string; fix?: string }> } | undefined;
/**
 * Where the preview listener (`target`) is published, read from `tailscale serve status --json` (works without root).
 * No mapping: `fix` is the one command that adds it (first free HTTPS port of 8443..8450). Cached for 5 s.
 */
export function previewOrigin(target: string): Promise<{ url?: string; fix?: string }> {
  if (cached && Date.now() - cached.at < 5000) return cached.value;
  const value = run(ts(), ['serve', 'status', '--json']).then((o) => JSON.parse(o.trim() || '{}')).catch(() => ({})).then((st: any) => {
    for (const [hostPort, v] of Object.entries<any>(st?.Web ?? {}))
      if (Object.values<any>(v?.Handlers ?? {}).some((h) => typeof h?.Proxy === 'string' && norm(h.Proxy) === norm(target)))
        return { url: `https://${hostPort.replace(/:443$/, '')}` };
    let free = 8443;
    while (free < 8450 && st?.TCP?.[free]) free++;
    return { fix: `${target.startsWith('unix:') ? 'sudo ' : ''}tailscale serve --bg --https=${free} ${target}` };
  });
  cached = { at: Date.now(), value };
  return value;
}
export const forgetOrigin = () => { cached = undefined; };
