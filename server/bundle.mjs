// Release bundle: the whole server in one file (no node_modules on users' machines), plus the web app, packed and
// signed for self-update (update.ts checks the signature with the public key it carries).
//   node bundle.mjs <version>  ->  ../release/relay-server.tgz(.sig), unpacked in ../release/relay-server/
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { createPrivateKey, sign } from 'node:crypto';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';

const version = process.argv[2];
if (!/^\d+\.\d+\.\d+$/.test(version ?? '')) throw new Error('usage: node bundle.mjs <x.y.z>');
const out = new URL('../release/relay-server/', import.meta.url).pathname;
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
await build({
  entryPoints: ['src/index.ts'], outfile: `${out}server.mjs`, bundle: true, platform: 'node', format: 'esm', target: 'node22',
  // CommonJS dependencies call require(); give the ESM bundle one.
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  define: { 'process.env.RELAY_VERSION': JSON.stringify(version) },
  legalComments: 'none', minify: false, logLevel: 'warning',
});
cpSync(new URL('../web/dist/', import.meta.url).pathname, `${out}web`, { recursive: true });
cpSync(new URL('launcher.mjs', import.meta.url).pathname, `${out}launcher.mjs`);
writeFileSync(`${out}version.json`, JSON.stringify({ version, node: '>=22.13' }) + '\n');
const tgz = `${out}../relay-server.tgz`;
execFileSync('tar', ['-czf', tgz, '-C', `${out}..`, 'relay-server']);
const key = createPrivateKey(readFileSync(process.env.RELAY_SIGNING_KEY ?? `${homedir()}/.config/relay-signing/ed25519.pem`));
writeFileSync(`${tgz}.sig`, sign(null, readFileSync(tgz), key));
console.log(tgz);
