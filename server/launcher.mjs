// Relay's service starts this file ($DATA/launcher.mjs). It runs the installed version named in current.json, and goes
// back to the previous one if a new version keeps failing to start (so a bad update can't leave the computer without Relay).
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const data = dirname(fileURLToPath(import.meta.url));
const file = join(data, 'current.json');
const read = () => JSON.parse(readFileSync(file, 'utf8'));
const write = (c) => writeFileSync(file, JSON.stringify(c, null, 2));

const c = read(); // { version, previous, good, tries, bad }
if (c.version !== c.good) {
  c.tries = (c.tries ?? 0) + 1;
  if (c.tries > 3 && c.previous && c.previous !== c.version) {
    console.error(`Relay ${c.version} failed to start ${c.tries - 1} times; going back to ${c.previous}`);
    c.bad = [...new Set([...(c.bad ?? []), c.version])];
    Object.assign(c, { version: c.previous, previous: null, tries: 0 });
  }
  write(c);
}
const version = c.version;
// Up for a minute: this version works.
setTimeout(() => { const n = read(); n.good = version; if (n.version === version) n.tries = 0; write(n); }, 60_000).unref();

process.env.RELAY_DATA ??= data;
process.env.RELAY_LAUNCHER = '1';
// node:sqlite still prints an "experimental" warning on every start.
process.removeAllListeners('warning');
process.on('warning', (w) => { if (w.name !== 'ExperimentalWarning') console.warn(w); });
await import(pathToFileURL(join(data, 'versions', version, 'server.mjs')).href);
