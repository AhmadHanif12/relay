import { realpathSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, relative, isAbsolute, parse } from 'node:path';

export const HOME = realpathSync(homedir());

/** Where browsing and session folders may live: home, plus every drive on Windows (C:, D:, a USB stick…). */
export function roots(platform = process.platform): string[] {
  if (platform !== 'win32') return [HOME];
  const drives = 'CDEFGHIJKLMNOPQRSTUVWXYZ'.split('').map((l) => `${l}:\\`)
    .filter((d) => { try { return statSync(d).isDirectory(); } catch { return false; } }); // empty card readers throw
  return [HOME, ...drives];
}

function within(real: string, root: string) {
  // relative() handles both separators and Windows' case-insensitive drive paths.
  const rel = relative(root, real);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/** Resolve symlinks and refuse anything outside the allowed roots (or the given root). Returns the real path or null. */
export function insideRoot(p: string, root?: string): string | null {
  let real: string;
  try { real = realpathSync(p); } catch { return null; }
  return (root ? [root] : roots()).some((r) => within(real, r)) ? real : null;
}

/** A regular file inside the allowed roots: real path, name and size; null otherwise. */
export function fileAt(p: string) {
  const real = insideRoot(p);
  if (!real) return null;
  const st = statSync(real);
  return st.isFile() ? { path: real, name: basename(real), size: st.size } : null;
}

const EXT: Record<string, string> = {
  pdf: 'application/pdf', txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', json: 'application/json', html: 'text/html',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml',
  mp4: 'video/mp4', mov: 'video/quicktime', mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', zip: 'application/zip',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  apk: 'application/vnd.android.package-archive',
};
export const mimeOf = (name: string) => EXT[name.split('.').pop()!.toLowerCase()] ?? 'application/octet-stream';

export function listDirs(p: string, withFiles = false) {
  const real = insideRoot(p);
  if (!real || !statSync(real).isDirectory()) return null;
  const entries = readdirSync(real, { withFileTypes: true });
  const dirs = entries
    .filter((d) => {
      if (d.isDirectory()) return true;
      if (!d.isSymbolicLink()) return false;
      const t = insideRoot(join(real, d.name));
      return !!t && statSync(t).isDirectory();
    })
    .map((d) => d.name)
    .sort((a, b) => a.localeCompare(b));
  // Files only when asked (folder pickers don't want them); symlinks must land on a file inside the roots.
  const files = withFiles ? entries.flatMap((d) => {
    if (!d.isFile() && !d.isSymbolicLink()) return [];
    try { const f = fileAt(join(real, d.name)); return f ? [{ name: d.name, size: f.size }] : []; } catch { return []; }
  }).sort((a, b) => a.name.localeCompare(b.name)) : undefined;
  const all = roots();
  // Up stops at home, or at a drive's top on Windows.
  const top = real === HOME || parse(real).root === real;
  const parent = top ? null : join(real, '..');
  return { path: real, parent: parent && insideRoot(parent) ? parent : null, dirs, ...(files ? { files } : {}), ...(all.length > 1 ? { roots: all } : {}) };
}
