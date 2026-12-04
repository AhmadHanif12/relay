import { test } from 'node:test';
import assert from 'node:assert/strict';
import { candidates } from './clipboard.ts';

test('picks the clipboard tool for each OS and desktop', () => {
  const first = (p: NodeJS.Platform, env: NodeJS.ProcessEnv) => candidates(p, env, 'x').map((c) => c.cmd[0]);
  assert.deepEqual(first('darwin', {}), ['pbcopy']);
  assert.deepEqual(first('linux', { WAYLAND_DISPLAY: 'wayland-0', DISPLAY: ':0' }), ['wl-copy', 'xclip', 'xsel']);
  assert.deepEqual(first('linux', { DISPLAY: ':0' }), ['xclip', 'xsel']);
  assert.deepEqual(first('linux', {}), []); // headless: nothing to copy to
  assert.deepEqual(first('win32', {}), ['powershell']);
});

test('Windows gets the text base64-encoded, so quotes in a folder name cannot break out', () => {
  const text = `cd "C:\\it's \`$(x)"; claude --resume abc`;
  const [{ cmd, stdin }] = candidates('win32', {}, text);
  assert.equal(stdin, false);
  const script = Buffer.from(cmd.at(-1)!, 'base64').toString('utf16le');
  assert.ok(script.includes(Buffer.from(text, 'utf8').toString('base64')));
  assert.ok(!script.includes(text));
});
