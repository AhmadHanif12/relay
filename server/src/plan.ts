import { db } from './db.js';

// The session's task list, kept here (not rebuilt by each app from the events it happens to have loaded): the desktop
// app's update_plan, the CLI's TaskCreate/TaskUpdate, the SDK's TodoWrite. Each change is stored as a relay_plan event
// holding the whole list, so the apps pin the latest one above the composer and it survives paging and restarts.

export type Step = { content: string; status: string; id?: string };
/** n: the CLI numbers its tasks per session (TaskCreate #1, #2, ...), across lists. */
export type Plan = { steps: Step[]; n: number };

const PLAN_TOOLS = /^(mcp__ccd_turn__update_plan|TodoWrite|TaskCreate|TaskUpdate|mcp__ccd_turn__wrap_up)$/;

const json = (v: unknown) => { if (typeof v !== 'string') return v; try { return JSON.parse(v); } catch { return null; } };
const listOf = (name: string, input: any): Step[] =>
  ((json(name === 'TodoWrite' ? input?.todos : input?.items) as any[] | null) ?? []).map((x: any) => ({ content: String(x.content ?? x.subject ?? ''), status: String(x.status ?? 'pending') }));

/** One task-list call applied to the list; a new object when it changed, else the same one. */
function apply(p: Plan, name: string, input: any, result: string): Plan {
  if (name === 'TodoWrite' || (name === 'mcp__ccd_turn__update_plan' && input?.items)) return { steps: listOf(name, input), n: p.n };
  const steps = p.steps.map((x) => ({ ...x }));
  const at = (i: number) => steps[i - 1];
  if (name === 'mcp__ccd_turn__update_plan') {
    if (input?.advance) {
      const i = steps.findIndex((x) => x.status === 'in_progress');
      if (i >= 0) steps[i].status = 'completed';
      const n = steps.find((x) => x.status === 'pending');
      if (n) n.status = 'in_progress';
    }
    for (const n of input?.done ?? []) if (at(n)) at(n).status = 'completed';
    if (input?.start && at(input.start)) at(input.start).status = 'in_progress';
  } else if (name === 'mcp__ccd_turn__wrap_up') {
    for (const x of steps) x.status = 'completed'; // wrap_up closes the list, steps left pending included, as the desktop app shows it
  } else if (name === 'TaskCreate') {
    // A new task after a finished list starts the next list. Its id is the CLI's ("Task #3 created"), else the next one.
    const fresh = steps.length > 0 && steps.every((x) => x.status === 'completed');
    const n = Number(result.match(/Task #(\d+)/)?.[1] ?? p.n + 1);
    return { steps: [...(fresh ? [] : steps), { content: String(input?.subject ?? ''), status: 'pending', id: String(n) }], n: Math.max(n, p.n) };
  } else if (name === 'TaskUpdate') {
    const t = steps.find((x) => x.id === String(input?.taskId));
    if (!t) return p;
    if (input.status === 'deleted') steps.splice(steps.indexOf(t), 1);
    else Object.assign(t, input.status && { status: input.status }, input.subject && { content: input.subject });
  }
  return JSON.stringify(steps) === JSON.stringify(p.steps) ? p : { steps, n: p.n };
}

// A call changes the list only once its result is in and isn't an error (a hook can block it, the desktop app can reject
// it): calls wait here by tool_use id. ponytail: in memory; a result that lands across a server restart is missed.
type Call = { name: string; input: any };
const waiting = new Map<string, Call>();
const resultText = (b: any) => (typeof b.content === 'string' ? b.content : Array.isArray(b.content) ? b.content.map((c: any) => c?.text ?? '').join('\n') : '');

/** An assistant message's task-list calls, held until their results. Subagents' lists stay theirs. */
export function track(data: any, calls = waiting) {
  if (data?.parent_tool_use_id || !Array.isArray(data?.message?.content)) return;
  for (const b of data.message.content) if (b?.type === 'tool_use' && PLAN_TOOLS.test(b.name)) calls.set(b.id, { name: b.name, input: b.input });
}
/** Whether a user message answers a task-list call (cheap: no DB). */
export const touchesPlan = (data: any, calls = waiting) =>
  Array.isArray(data?.message?.content) && data.message.content.some((b: any) => b?.type === 'tool_result' && calls.has(b.tool_use_id));

/** The list after a user message's tool results, or null if they didn't change it. */
export function nextPlan(prev: Plan, data: any, calls = waiting): Plan | null {
  let p = prev;
  for (const b of Array.isArray(data?.message?.content) ? data.message.content : []) {
    const c = b?.type === 'tool_result' && calls.get(b.tool_use_id);
    if (!c) continue;
    calls.delete(b.tool_use_id);
    if (!b.is_error) p = apply(p, c.name, c.input, resultText(b));
  }
  return p === prev ? null : p;
}

const EMPTY: Plan = { steps: [], n: 0 };
const q = {
  last: db.prepare(`SELECT seq, json FROM events WHERE session_id = ? AND type = 'relay_plan' ORDER BY seq DESC LIMIT 1`),
  history: db.prepare(`SELECT type, json FROM events WHERE session_id = ? AND ((type = 'assistant' AND (instr(json, '"TodoWrite"') OR instr(json, '"TaskCreate"')
    OR instr(json, '"TaskUpdate"') OR instr(json, '"mcp__ccd_turn__'))) OR (type = 'user' AND instr(json, '"tool_result"'))) ORDER BY seq`),
  promptAfter: db.prepare(`SELECT 1 FROM events WHERE session_id = ? AND type = 'relay_prompt' AND seq > ? LIMIT 1`),
};

/** The session's list as it stands: its last relay_plan, or (a session from before relay_plan) rebuilt from its history. */
export function planOf(sessionId: string): Plan & { seq: number } {
  const r = q.last.get(sessionId) as { seq: number; json: string } | undefined;
  if (r) return { ...(JSON.parse(r.json) as Plan), seq: r.seq };
  let p = EMPTY;
  const calls = new Map<string, Call>();
  for (const r of q.history.iterate(sessionId) as unknown as Iterable<{ type: string; json: string }>) {
    if (r.type === 'assistant') track(JSON.parse(r.json), calls);
    else if (calls.size) { const d = JSON.parse(r.json); if (touchesPlan(d, calls)) p = nextPlan(p, d, calls) ?? p; }
  }
  return { ...p, seq: 0 };
}

/** For the app: the list to pin, until it's all done and the user has moved on (sent another prompt). */
export function shownPlan(sessionId: string): Step[] | null {
  const p = planOf(sessionId);
  if (!p.steps.length) return null;
  if (p.steps.every((x) => x.status === 'completed') && (!p.seq || q.promptAfter.get(sessionId, p.seq))) return null;
  return p.steps;
}
