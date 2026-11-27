import { realpathSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const HOME = realpathSync(homedir());

/** Resolve symlinks and refuse anything outside root. Returns the real path or null. */
export function insideRoot(p: string, root = HOME): string | null {
  let real: string;
  try { real = realpathSync(p); } catch { return null; }
  return real === root || real.startsWith(root + '/') ? real : null;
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
  return { path: real, parent: real === HOME ? null : join(real, '..'), dirs };
}
