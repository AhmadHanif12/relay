import { createPublicKey, verify } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { dir } from './db.js';
import { FLAG } from './drain.js';
import { CLAUDE } from './runner.js';

// Self-update for installed releases: the launcher ($DATA/launcher.mjs) runs $DATA/versions/<current>/server.mjs.
// We fetch the newest GitHub release, check its signature, unpack it beside the running one, point current.json at it
// and drop the restart-when-idle flag, so the switch happens once nothing is running (drain.ts). The launcher goes
// back to the previous version if a new one keeps failing to start.
export const VERSION = process.env.RELAY_VERSION ?? 'dev';
const RELEASES = process.env.RELAY_UPDATE_URL ?? 'https://api.github.com/repos/AhmadHanif12/relay/releases/latest';
const KEY = createPublicKey('-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEATyFJWoSm17Rf/BIFV+1edfcS4VoeX30av2D9ZKeKaXE=\n-----END PUBLIC KEY-----\n');
const ASSET = 'relay-server.tgz';
const EVERY = 60 * 60_000;
/** Only a release started by the launcher can replace itself; a developer checkout updates with git. */
export const managed = !!process.env.RELAY_LAUNCHER;

const VERSIONS = join(dir, 'versions');
const CURRENT = join(dir, 'current.json');
const SETTINGS = join(dir, 'settings.json');
const read = (p: string) => { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return {}; } };

export const newer = (a: string, b: string) => {
  const x = a.split('.').map(Number), y = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
  return false;
};
export const signed = (data: Buffer, sig: Buffer) => sig.length === 64 && verify(null, data, KEY, sig);

type Release = { version: string; tgz: string; sig: string };
const state: { latest: string | null; checkedAt: number | null; error: string | null; installing: boolean } =
  { latest: null, checkedAt: null, error: null, installing: false };
let release: Release | null = null;

export const auto = () => read(SETTINGS).autoUpdate !== false;
export function setAuto(on: boolean) {
  writeFileSync(SETTINGS, JSON.stringify({ ...read(SETTINGS), autoUpdate: on }, null, 2));
  if (on) void tick();
}
/** Keep the computer from sleeping while Claude works (awake.ts); lives here beside autoUpdate. */
export const keepAwake = () => read(SETTINGS).keepAwake !== false;
export const setKeepAwake = (on: boolean) => writeFileSync(SETTINGS, JSON.stringify({ ...read(SETTINGS), keepAwake: on }, null, 2));

/** What the app shows: staged = downloaded and waiting for nothing to be running. */
export function status() {
  const cur = read(CURRENT);
  const staged = managed && cur.version && cur.version !== VERSION ? cur.version : null;
  const available = !!state.latest && newer(state.latest, staged ?? VERSION) && !(cur.bad ?? []).includes(state.latest);
  return { version: VERSION, managed, auto: auto(), keepAwake: keepAwake(), latest: state.latest, available, staged, checkedAt: state.checkedAt, error: state.error, installing: state.installing };
}

async function get(url: string) {
  const r = await fetch(url, { headers: { 'user-agent': 'relay-server', accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(120_000) });
  if (!r.ok) throw new Error(`${r.status} from ${new URL(url).host}`);
  return r;
}

export async function check() {
  try {
    const rel: any = await (await get(RELEASES)).json();
    const url = (n: string) => rel.assets?.find((a: any) => a.name === n)?.browser_download_url as string | undefined;
    const version = String(rel.tag_name ?? '').replace(/^v/, ''), tgz = url(ASSET), sig = url(`${ASSET}.sig`);
    // Releases before self-update have no server bundle: nothing to install from them.
    release = tgz && sig && /^\d+\.\d+\.\d+$/.test(version) ? { version, tgz, sig } : null;
    state.latest = release?.version ?? null;
    state.error = null;
  } catch (e) { state.error = `Couldn't check for updates: ${(e as Error).message}`; }
  state.checkedAt = Date.now();
  return status();
}

/** Download, verify and unpack the newest release, then switch to it once idle. */
export async function apply() {
  if (!managed) throw new Error('This Relay runs from a source checkout; update it with git.');
  if (!status().available || !release || state.installing) return status();
  const r = release;
  state.installing = true;
  const tmp = join(VERSIONS, `.${r.version}-${process.pid}`);
  try {
    const [tgz, sig] = await Promise.all([r.tgz, r.sig].map(async (u) => Buffer.from(await (await get(u)).arrayBuffer())));
    if (!signed(tgz, sig)) throw new Error('the download is not signed by Relay; not installing it');
    rmSync(tmp, { recursive: true, force: true });
    mkdirSync(tmp, { recursive: true });
    writeFileSync(join(tmp, ASSET), tgz);
    // Windows ships bsdtar as System32\tar.exe; a Git-for-Windows tar on PATH can't read C:\ paths.
    const tar = process.platform === 'win32' ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
    await promisify(execFile)(tar, ['-xzf', ASSET], { cwd: tmp });
    const unpacked = join(tmp, 'relay-server');
    if (read(join(unpacked, 'version.json')).version !== r.version) throw new Error('the download has the wrong version inside');
    const dest = join(VERSIONS, r.version);
    rmSync(dest, { recursive: true, force: true });
    renameSync(unpacked, dest);
    const cur = read(CURRENT);
    writeFileSync(CURRENT, JSON.stringify({ ...cur, version: r.version, previous: VERSION, tries: 0 }, null, 2));
    writeFileSync(FLAG, '');
    // Keep the running version (to go back to) and the new one.
    for (const v of readdirSync(VERSIONS)) if (v !== r.version && v !== VERSION && !v.startsWith('.')) rmSync(join(VERSIONS, v), { recursive: true, force: true });
    state.error = null;
  } catch (e) {
    state.error = `Update failed: ${(e as Error).message}`;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
    state.installing = false;
  }
  return status();
}

async function tick() {
  await check();
  if (managed && auto() && status().available) await apply();
}

/**
 * Relay's mod for Claude Code (mod/relay-bridge) comes from this repository's marketplace. After each start (so after
 * each update) bring it to this release's version, if it's installed; adding it is the installer's question.
 * ponytail: Claude Code's own marketplace autoUpdate refreshed the catalog but left the installed mod as it was.
 */
export async function updateMod(log: (m: string) => void) {
  const plugin = (...a: string[]) => promisify(execFile)(CLAUDE, ['plugin', ...a], { cwd: homedir(), timeout: 120_000 });
  try {
    if (!(await plugin('list')).stdout.includes('relay-bridge@relay')) return;
    await plugin('marketplace', 'update', 'relay');
    await plugin('update', 'relay-bridge@relay', '--scope', 'user');
  } catch (e) { log(`Couldn't update the Relay mod for Claude Code: ${(e as Error).message}`); }
}

export function startUpdater(log: (m: string) => void) {
  if (!managed) return;
  const run = () => tick().then(() => state.error && log(state.error), () => {});
  setTimeout(() => { void run(); void updateMod(log); }, 60_000).unref(); // let the server settle first
  setInterval(run, EVERY).unref();
}
