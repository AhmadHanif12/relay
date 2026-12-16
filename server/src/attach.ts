import { lstatSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import { UPLOADS } from './db.js';

// Files attached on the phone: stored on this computer, then named by path in the prompt so Claude Code or Codex
// opens them with its own tools (Read takes text, code, PDFs, images, notebooks; Office files need a tool of its own).
// One folder per upload keeps the original name readable for the agent and never overwrites another file.
export const FILES = join(UPLOADS, 'files');
export const MAX_FILE = 50 * 1024 * 1024;
export const MAX_FILES = 20;
export const MAX_TOTAL = 200 * 1024 * 1024; // per prompt
export type Upload = { path: string; name: string; size: number };

/** A name safe to put on disk and in a prompt: no folders, control or shell-awkward characters, hidden dots, or leading dash. */
export function cleanName(raw: string): string {
  const n = basename(String(raw).replace(/\\/g, '/')).normalize('NFC')
    .replace(/[\x00-\x1f\x7f<>:"|?*`$]/g, '_').replace(/^[.\s-]+|[.\s]+$/g, '');
  return (n.length > 120 ? n.slice(-120) : n) || 'file';
}

export function saveUpload(rawName: string, body: Buffer): Upload {
  if (body.length > MAX_FILE) throw Object.assign(new Error('file too large'), { statusCode: 413 });
  const dir = join(FILES, randomUUID());
  mkdirSync(FILES, { recursive: true, mode: 0o700 });
  mkdirSync(dir, { mode: 0o700 });
  const name = cleanName(rawName);
  const path = join(dir, name);
  writeFileSync(path, body, { mode: 0o600, flag: 'wx' }); // wx: never over an existing file
  return { path: realpathSync(path), name, size: body.length };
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
