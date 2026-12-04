import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

// Download links that work when tapped. A tap from another app or site arrives cross-site, which the
// guard refuses for /api; this query (path-bound HMAC + expiry) lets that one GET through. Host and
// tailnet owner are still checked, and /api/file still serves only what fsguard allows.
// Runs standalone too: `cd server && npx tsx src/signed.ts <path>` prints a link.

const DIR = process.env.RELAY_DATA ?? join(homedir(), '.local/share/relay'); // same as db.ts
const KEY_FILE = join(DIR, 'download.key');
export const DAY = 24 * 60 * 60;

let cached: Buffer | undefined;
/** Server secret, created once, readable only by this user. Shared by the server and the CLI. */
function key(): Buffer {
  if (cached) return cached;
  if (!existsSync(KEY_FILE)) { mkdirSync(DIR, { recursive: true }); writeFileSync(KEY_FILE, randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' }); }
  return (cached = Buffer.from(readFileSync(KEY_FILE, 'utf8').trim(), 'hex'));
}

const mac = (path: string, exp: number) => createHmac('sha256', key()).update(`${path}\n${exp}`).digest('base64url');

/** "/api/file?path=…&exp=…&sig=…", good for [ttl] seconds. */
export function signedFileUrl(path: string, ttl = DAY, now = Date.now()): string {
  const exp = Math.floor(now / 1000) + ttl;
  return `/api/file?path=${encodeURIComponent(path)}&exp=${exp}&sig=${mac(path, exp)}`;
}

/** The query carries a signature for exactly this path that hasn't expired. */
export function goodSignature(q: { path?: unknown; exp?: unknown; sig?: unknown }, now = Date.now()): boolean {
  if (typeof q.path !== 'string' || typeof q.exp !== 'string' || typeof q.sig !== 'string' || !/^\d{1,12}$/.test(q.exp)) return false;
  const exp = Number(q.exp);
  if (exp * 1000 <= now) return false;
  const want = Buffer.from(mac(q.path, exp)), got = Buffer.from(q.sig);
  return want.length === got.length && timingSafeEqual(want, got);
}

// Run as a script (never true inside the bundled server.mjs).
if (/[\\/]signed\.[jt]s$/.test(process.argv[1] ?? '')) {
  const [path, base] = process.argv.slice(2);
  if (!path) { console.error('usage: npx tsx src/signed.ts <path> [https://host]'); process.exit(2); }
  const host = base ?? (() => {
    try { return 'https://' + JSON.parse(execFileSync('tailscale', ['status', '--json'], { encoding: 'utf8' })).Self.DNSName.replace(/\.$/, ''); } catch { return ''; }
  })();
  console.log(host + signedFileUrl(path));
}
