import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { sessions } from './db.js';
import { bgTasks, emit, handOver, interrupt } from './runner.js';
import * as bridge from './bridge.js';
import * as codex from './codex.js';
import * as limit from './limit.js';
import * as loops from './loops.js';
import { rewinding, startOver } from './rewind.js';
import { heldOnComputer } from './terminal.js';

// /clear: the chat stays, the agent forgets it. A session Relay runs itself just lets go of its conversation: the next
// message starts a new one. One open on the computer runs its own /clear there, and the chat moves on to the
// conversation that starts (bridge.ts poll).

/** What /clear would cut off, in words; null = nothing goes on. */
function goingOn(id: string, there: boolean): string | null {
  const s = sessions.get(id)!, name = s.agent === 'codex' ? 'Codex' : 'Claude';
  if (s.status === 'running' || bridge.bridgeInfo(s.sdk_session_id)?.running) return `${name} is still working`;
  if (there) return null; // what else runs there goes on past a /clear
  const n = bgTasks(id);
  if (n) return n === 1 ? 'A background task is still running' : `${n} background tasks are still running`;
  return loops.listOf(id).length ? 'Something is still scheduled here (a loop, a job or a goal)' : null;
}

/** stop: the user said what still goes on may be stopped. Else that's an error with `fix: 'clear'`, which the apps ask about. */
export function clear(id: string, stop = false) {
  if (rewinding.has(id)) throw Object.assign(new Error('Busy with a rewind or a /clear: try again in a moment'), { statusCode: 409 });
  const done = clearNow(id, stop).finally(() => rewinding.delete(id));
  rewinding.set(id, done.catch(() => {})); // what's sent meanwhile waits, and starts the new conversation
  return done;
}
async function clearNow(id: string, stop: boolean): Promise<{ ok: true; bridged?: true }> {
  const fail = (msg: string, fix?: string): never => { throw Object.assign(new Error(msg), { statusCode: 409, fix }); };
  const s = sessions.get(id)!, there = !!bridge.bridgeInfo(s.sdk_session_id);
  if (!there && s.agent === 'claude' && s.sdk_session_id && heldOnComputer(s.sdk_session_id)) fail('Open on your computer without the Relay mod: type /clear there');
  const busy = goingOn(id, there);
  if (busy && !stop) fail(`${busy}: /clear would stop it.`, 'clear');
  if (busy) {
    limit.cancel(id);
    if (!there) await loops.forget(id);
    if (!there || !bridge.interruptBridge(id)) await Promise.race([interrupt(id), sleep(10_000)]).catch(() => {});
    for (const end = Date.now() + 10_000; Date.now() < end && goingOn(id, true); ) await sleep(100);
    if (goingOn(id, true)) fail(`${s.agent === 'codex' ? 'Codex' : 'Claude'} didn't stop, so nothing was cleared. Try again in a moment`);
  }
  if (there) {
    if (!bridge.sendToBridge(id, '/clear')) fail("Your computer isn't answering right now, so nothing was cleared. Try again in a moment");
    return { ok: true, bridged: true };
  }
  if (s.agent === 'codex') await codex.forget(id); else handOver(id);
  emit(id, 'relay_prompt', { text: '/clear', from: 'user', cid: randomUUID() });
  startOver(id, null, emit);
  codex.note(id, bridge.CLEARED);
  return { ok: true };
}
