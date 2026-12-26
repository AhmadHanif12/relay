import { spawn } from 'node:child_process';

// Put text on this computer's clipboard, so a command sent from the phone is ready to paste in a terminal here.

/**
 * What to type in a terminal here to go on with a session; null = not possible.
 * Codex: a plain resume joins the shared server Relay uses too, so both show the same live conversation. codexSocket: Relay
 * runs a server of its own instead, which the terminal has to be pointed at (a conversation has one writer).
 * ponytail: not on Windows, where that server listens on a port and needs a token handed over in the environment.
 */
export function resumeCommand(s: { agent: string; cwd: string; sdk_session_id: string | null }, codexSocket: string | null, platform: NodeJS.Platform = process.platform): string | null {
  if (!s.sdk_session_id) return null;
  const win = platform === 'win32';
  const q = (p: string) => (win ? `"${p}"` : `'${p.replaceAll("'", `'\\''`)}'`);
  if (s.agent !== 'codex') return `cd ${q(s.cwd)}; claude --resume ${s.sdk_session_id}`;
  return win ? null : `cd ${q(s.cwd)}; codex resume ${codexSocket ? `--remote ${q(`unix://${codexSocket}`)} ` : ''}${s.sdk_session_id}`;
}

// Windows: the boot task runs Relay as S4U in session 0, whose clipboard isn't the desktop's. From there a one-shot
// Interactive task (as this user, no admin needed) sets it in the logged-in session instead.
// ponytail: not tried on Windows yet; the temp task flashes a hidden PowerShell for a moment.
const winScript = (text: string) => {
  const set = `Set-Clipboard -Value ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(text, 'utf8').toString('base64')}')))`;
  const inner = Buffer.from(set, 'utf16le').toString('base64');
  return `$ErrorActionPreference = 'Stop'
if ([Diagnostics.Process]::GetCurrentProcess().SessionId -ne 0) { ${set}; exit 0 }
$n = 'RelayClipboard'
$a = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument '-NoProfile -NonInteractive -WindowStyle Hidden -EncodedCommand ${inner}'
$p = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\\$env:USERNAME" -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName $n -Action $a -Principal $p -Force | Out-Null
try {
  Start-ScheduledTask -TaskName $n
  $end = (Get-Date).AddSeconds(8)
  # 267011 = hasn't run yet (still starting, or nobody signed in to start it in)
  do { Start-Sleep -Milliseconds 200; $s = (Get-ScheduledTask -TaskName $n).State; $i = Get-ScheduledTaskInfo -TaskName $n } while (($s -ne 'Ready' -or $i.LastTaskResult -eq 267011) -and (Get-Date) -lt $end)
  if ($i.LastTaskResult -ne 0) { throw "nobody is signed in to the desktop ($($i.LastTaskResult))" }
} finally { Unregister-ScheduledTask -TaskName $n -Confirm:$false }`;
};

/** The commands to try in order, each reading the text on stdin unless `stdin` is false. */
export function candidates(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, text: string): { cmd: string[]; stdin: boolean }[] {
  if (platform === 'darwin') return [{ cmd: ['pbcopy'], stdin: true }];
  if (platform === 'win32') return [{ cmd: ['powershell', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(winScript(text), 'utf16le').toString('base64')], stdin: false }];
  const wl = { cmd: ['wl-copy'], stdin: true };
  const x = [{ cmd: ['xclip', '-selection', 'clipboard'], stdin: true }, { cmd: ['xsel', '--clipboard', '--input'], stdin: true }];
  return env.WAYLAND_DISPLAY ? [wl, ...x] : env.DISPLAY ? x : [];
}

const run = (cmd: string[], stdin: string | null) => new Promise<boolean | 'missing'>((done) => {
  // stdout/stderr ignored: xclip and wl-copy leave a child serving the clipboard, which would hold a pipe open forever.
  const c = spawn(cmd[0], cmd.slice(1), { stdio: [stdin === null ? 'ignore' : 'pipe', 'ignore', 'ignore'], windowsHide: true });
  const t = setTimeout(() => { c.kill(); done(false); }, 15_000);
  c.once('error', (e: NodeJS.ErrnoException) => { clearTimeout(t); done(e.code === 'ENOENT' ? 'missing' : false); });
  c.once('exit', (code) => { clearTimeout(t); done(code === 0); });
  if (stdin !== null) c.stdin!.end(stdin);
});

/** Throws a message fit to show the user when the clipboard can't be set. */
export async function copyHere(text: string): Promise<void> {
  const list = candidates(process.platform, process.env, text);
  if (!list.length) throw new Error('No desktop session to copy to on this computer.');
  let missing = 0;
  for (const { cmd, stdin } of list) {
    const r = await run(cmd, stdin ? text : null);
    if (r === true) return;
    if (r === 'missing') missing++;
  }
  if (missing === list.length && process.platform === 'linux') throw new Error(`Install ${list[0].cmd[0] === 'wl-copy' ? 'wl-clipboard' : 'xclip'} on this computer to copy to its clipboard.`);
  throw new Error("Couldn't copy to this computer's clipboard.");
}
