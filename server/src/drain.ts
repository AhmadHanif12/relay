import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dir, sessions } from './db.js';
import { isShared } from './codex.js';
import { holdGoals } from './loops.js';
import { bgTasks, isLive } from './runner.js';

// Updating Relay must not kill running work: every Claude process is a child of this server, so restarting it
// ends their turns, workflows and background agents. Installers build the new version beside the running one,
// then drop this flag; we exit once nothing is running and the supervisor starts the new code.
export const FLAG = join(dir, 'restart-when-idle');
const STATE = join(dir, 'state.json');
// Something starts us again after we exit: systemd (INVOCATION_ID), launchd (XPC_SERVICE_NAME), Windows run.cmd loop.
const supervised = !!(process.env.INVOCATION_ID || process.env.XPC_SERVICE_NAME?.includes('relay') || process.env.RELAY_SUPERVISED);
const EXIT = 75; // non-zero so systemd's Restart=on-failure starts us again

/** Sessions with a turn in flight here (incl. waiting on an approval) or background tasks still going. A session
 *  running in a terminal or the desktop app shows as running too, but it's not our process: a restart can't hurt it,
 *  so it doesn't hold back an update (a long workflow there would otherwise keep the old version forever). Nor does
 *  something scheduled: the new version starts it again (loops.ts). */
export const busySessions = () => sessions.list().filter((s) => (s.status === 'running' && isLive(s.id)) || bgTasks(s.id) > 0);

/** idleTicks: consecutive idle checks; two in a row so a reply that just ended doesn't race the next prompt. */
export function tick(idleTicks: number, busy: number, flag: boolean): number | 'exit' {
  if (!flag || !supervised) return 0;
  const n = busy ? 0 : idleTicks + 1;
  return n >= 2 ? 'exit' : n;
}

export function watchForUpdate(log: (msg: string) => void, everyMs = 10_000) {
  rmSync(FLAG, { force: true }); // we are the new version
  let idle = 0;
  const check = () => {
    if (supervised && existsSync(FLAG) && !isShared()) holdGoals(); // else its turns follow each other for days
    const busy = busySessions().filter((s) => !(s.agent === 'codex' && isShared())).length; // Codex's shared server doesn't stop with Relay
    // Installers read this: drain = this server restarts itself when idle; busy = what an update would interrupt.
    try { writeFileSync(STATE, JSON.stringify({ pid: process.pid, busy, drain: supervised, pending: existsSync(FLAG), at: Date.now() })); } catch {}
    const r = tick(idle, busy, existsSync(FLAG));
    if (r !== 'exit') { idle = r; return; }
    rmSync(FLAG, { force: true });
    log('update installed and nothing is running: restarting into the new version');
    process.exit(EXIT);
  };
  check();
  setInterval(check, everyMs).unref();
}

export const updatePending = () => existsSync(FLAG);
export const supervisedRun = supervised;
