import { test } from 'node:test';
import assert from 'node:assert/strict';
import { candidates, resumeCommand } from './clipboard.ts';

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

test('the command that continues a session in a terminal here', () => {
  const s = { agent: 'claude', cwd: "/home/me/it's $HOME", sdk_session_id: 'abc' };
  assert.equal(resumeCommand(s, '/d/codex.sock', 'linux'), "cd '/home/me/it'\\''s $HOME'; claude --resume abc");
  // Codex: joined to Relay's server, else it's refused while Relay has the thread open. Not on Windows (a port and a token there).
  const c = { agent: 'codex', cwd: '/w', sdk_session_id: 'abc' };
  assert.equal(resumeCommand(c, '/my data/codex.sock', 'darwin'), "cd '/w'; codex resume --remote 'unix:///my data/codex.sock' abc");
  assert.equal(resumeCommand(c, null, 'linux'), "cd '/w'; codex resume abc", 'on the shared server');
  assert.equal(resumeCommand(c, 'x', 'win32'), null);
  assert.equal(resumeCommand({ ...s, cwd: 'C:\\p' }, 'x', 'win32'), 'cd "C:\\p"; claude --resume abc');
  assert.equal(resumeCommand({ ...c, sdk_session_id: null }, 'x', 'linux'), null);
});
