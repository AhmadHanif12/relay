import { spawn, type ChildProcess } from 'node:child_process';
import { busySessions } from './drain.js';
import { bridgeRunning } from './bridge.js';
import { soon } from './loops.js';
import { keepAwake } from './update.js';

// A laptop that idle-sleeps mid-turn stops the work and drops off the tailnet, so the phone can't reach Relay. While
// anything runs (here, or in a terminal / the desktop app through the bridge) we hold the OS sleep inhibitor; a locked
// screen is fine. GRACE keeps holding between back-to-back prompts so it doesn't flap.
const GRACE = 2 * 60_000;

/** Hold while busy and until GRACE has passed since work was last seen. */
export const hold = (busy: boolean, lastBusy: number, now: number, grace = GRACE) => busy || now - lastBusy < grace;

const pid = process.pid;
const PS = `Add-Type -Namespace W -Name P -MemberDefinition '[DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint f);'
[W.P]::SetThreadExecutionState([uint32]2147483649) | Out-Null
while (Get-Process -Id ${pid} -ErrorAction SilentlyContinue) { Start-Sleep 10 }`;
// Each also ends by itself once we're gone (tail --pid, caffeinate -w, the PowerShell loop): no orphan after a crash.
const CMD: Partial<Record<NodeJS.Platform, string[]>> = {
  linux: ['systemd-inhibit', '--what=idle:sleep', '--who=Relay', '--why=Claude is working', '--mode=block', 'tail', `--pid=${pid}`, '-f', '/dev/null'],
  darwin: ['caffeinate', '-i', '-w', String(pid)],
  // ponytail: ES_CONTINUOUS|ES_SYSTEM_REQUIRED (0x80000001) held by a PowerShell child; not tried on Windows yet.
  win32: ['powershell', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(PS, 'utf16le').toString('base64')],
};

let child: ChildProcess | null = null;
let failed = false; // ponytail: missing or refused (e.g. polkit) = give up until the next start, no retry loop

export function acquire(log: (m: string) => void) {
  const cmd = CMD[process.platform];
  if (child || failed || !cmd) return;
  // Own process group on Unix, so releasing also ends systemd-inhibit's child.
  const c = spawn(cmd[0], cmd.slice(1), { stdio: 'ignore', detached: process.platform !== 'win32', windowsHide: true });
  c.unref();
  const fail = (why: string) => { if (child !== c) return; child = null; failed = true; log(`Can't keep the computer awake while Claude works: ${why}`); };
  c.once('error', (e) => fail(e.message));
  c.once('exit', (code) => fail(`${cmd[0]} exited (${code})`));
  child = c;
}

export function release() {
  const c = child;
  child = null;
  if (!c?.pid || c.exitCode !== null || c.signalCode !== null) return;
  try { if (process.platform === 'win32') c.kill(); else process.kill(-c.pid); } catch {}
}

export function startAwake(log: (m: string) => void, everyMs = 10_000) {
  let last = 0;
  const check = () => {
    const now = Date.now(), busy = busySessions().length > 0 || bridgeRunning() || soon(now);
    if (busy) last = now;
    if (keepAwake() && hold(busy, last, now)) acquire(log); else release();
  };
  process.on('exit', release);
  // Only release: index.ts ends the process, once it has stopped Codex's turns.
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.once(sig, release);
  check();
  setInterval(check, everyMs).unref();
}
