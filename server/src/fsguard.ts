import { realpathSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative, isAbsolute, parse } from 'node:path';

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

export function listDirs(p: string) {
  const real = insideRoot(p);
  if (!real || !statSync(real).isDirectory()) return null;
  const dirs = readdirSync(real, { withFileTypes: true })
    .filter((d) => {
      if (d.isDirectory()) return true;
      if (!d.isSymbolicLink()) return false;
      const t = insideRoot(join(real, d.name));
      return !!t && statSync(t).isDirectory();
    })
    .map((d) => d.name)
    .sort((a, b) => a.localeCompare(b));
  const all = roots();
  // Up stops at home, or at a drive's top on Windows.
  const top = real === HOME || parse(real).root === real;
  const parent = top ? null : join(real, '..');
  return { path: real, parent: parent && insideRoot(parent) ? parent : null, dirs, ...(all.length > 1 ? { roots: all } : {}) };
}
