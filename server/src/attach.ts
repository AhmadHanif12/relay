import { createWriteStream, lstatSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { statfs } from 'node:fs/promises';
import { PassThrough, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { IncomingMessage } from 'node:http';
import { randomUUID } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { UPLOADS } from './db.js';

// Files attached on the phone: stored on this computer, then named by path in the prompt so Claude Code or Codex
// opens them with its own tools (Read takes text, code, PDFs, images, notebooks; Office files need a tool of its own).
// One folder per upload keeps the original name readable for the agent and never overwrites another file.
export const FILES = join(UPLOADS, 'files');
// The agents read files from disk with their own tools, so the only limits are Relay's: the body streams to disk.
export const MAX_FILE = Number(process.env.RELAY_MAX_FILE) || 2 * 1024 ** 3; // env: tests only
export const MAX_FILES = 100;
export const MAX_TOTAL = 4 * 1024 ** 3; // per prompt
export type Upload = { path: string; name: string; size: number };

/** A name safe to put on disk and in a prompt: no folders, control or shell-awkward characters, hidden dots, or leading dash. */
export function cleanName(raw: string): string {
  const n = basename(String(raw).replace(/\\/g, '/')).normalize('NFC')
    .replace(/[\x00-\x1f\x7f<>:"|?*`$]/g, '_').replace(/^[.\s-]+|[.\s]+$/g, '');
  return (n.length > 120 ? n.slice(-120) : n) || 'file';
}

const fail = (statusCode: number, msg: string) => Object.assign(new Error(msg), { statusCode });

/** Streams the request body to files/<id>/<name>: never all in memory. Over MAX_FILE, too little disk, or the client
 *  gone mid-way: the partial file and its folder are removed. [size] = Content-Length if sent (checked up front). */
export async function saveUpload(rawName: string, req: IncomingMessage, size?: number): Promise<Upload> {
  if (size !== undefined && size > MAX_FILE) throw fail(413, 'file too large');
  mkdirSync(FILES, { recursive: true, mode: 0o700 });
  if (size !== undefined) {
    const s = await statfs(FILES); // keep a margin free for everything else on the disk
    if (s.bavail * s.bsize < size + Number(process.env.RELAY_DISK_MARGIN ?? 1024 ** 3)) throw fail(507, 'not enough free disk space on the computer');
  }
  const dir = join(FILES, randomUUID());
  mkdirSync(dir, { mode: 0o700 });
  const name = cleanName(rawName);
  const path = join(dir, name);
  let n = 0;
  const count = new Transform({ transform(c: Buffer, _e, cb) { n += c.length; cb(n > MAX_FILE ? fail(413, 'file too large') : null, c); } });
  // Through a PassThrough so an error here never destroys the request (the 413 can still be answered); req.pipe
  // doesn't forward errors, so a dropped connection is passed on by hand.
  const src = new PassThrough();
  const gone = () => { if (!req.complete) src.destroy(fail(400, 'upload interrupted')); };
  req.once('error', gone).once('close', gone).pipe(src);
  try {
    await pipeline(src, count, createWriteStream(path, { mode: 0o600, flags: 'wx' })); // wx: never over an existing file
  } catch (e) {
    req.unpipe(src);
    rmSync(dir, { recursive: true, force: true });
    throw e;
  } finally { req.off('error', gone).off('close', gone); }
  return { path: realpathSync(path), name, size: n };
}

/** The prompt's attached paths, each a regular file Relay stored (files/<id>/<name>, no symlink); null = refuse. */
export function attached(l: unknown): Upload[] | null {
  if (l === undefined) return [];
  if (!Array.isArray(l) || l.length > MAX_FILES) return null;
  let root: string;
  try { root = realpathSync(FILES); } catch { return l.length ? null : []; }
  const out: Upload[] = [];
  for (const p of l) {
    if (typeof p !== 'string' || dirname(dirname(p)) !== root) return null;
    try {
      const st = lstatSync(p);
      if (!st.isFile() || realpathSync(p) !== p) return null;
      out.push({ path: p, name: basename(p), size: st.size });
    } catch { return null; }
  }
  return out.reduce((n, f) => n + f.size, 0) > MAX_TOTAL ? null : out;
}

/** What the agent is sent: the text, then the files by absolute path (same machine as Claude Code / Codex). */
export const withFiles = (text: string, files: { path: string }[] = []) => !files.length ? text
  : [text, `[Files from my phone, saved on this computer; open them with your tools:\n${files.map((f) => f.path).join('\n')}]`].filter(Boolean).join('\n\n');
