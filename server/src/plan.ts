import { db } from './db.js';

// The session's task list, kept here (not rebuilt by each app from the events it happens to have loaded): the desktop
// app's update_plan, the CLI's TaskCreate/TaskUpdate, the SDK's TodoWrite. Each change is stored as a relay_plan event
// holding the whole list, so the apps pin the latest one above the composer and it survives paging and restarts.

export type Step = { content: string; status: string; id?: string };
/** n: the CLI numbers its tasks per session (TaskCreate #1, #2, ...), across lists. */
export type Plan = { steps: Step[]; n: number };

const PLAN_TOOLS = /^(mcp__ccd_turn__update_plan|TodoWrite|TaskCreate|TaskUpdate|mcp__ccd_turn__wrap_up)$/;

const listOf = (name: string, input: any): Step[] =>
  ((name === 'TodoWrite' ? input?.todos : input?.items) ?? []).map((x: any) => ({ content: String(x.content ?? x.subject ?? ''), status: String(x.status ?? 'pending') }));

/** One task-list call applied to the list; a new object when it changed, else the same one. */
function apply(p: Plan, name: string, input: any): Plan {
  if (name === 'TodoWrite' || (name === 'mcp__ccd_turn__update_plan' && Array.isArray(input?.items))) return { steps: listOf(name, input), n: p.n };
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
    for (const x of steps) if (x.status === 'in_progress') x.status = 'completed'; // wrap_up checks the list off
  } else if (name === 'TaskCreate') {
    // A new task after a finished list starts the next list.
    // ponytail: ids counted from TaskCreate calls; read "Task #N created" from the result if the CLI ever skips numbers.
    const fresh = steps.length > 0 && steps.every((x) => x.status === 'completed');
    return { steps: [...(fresh ? [] : steps), { content: String(input?.subject ?? ''), status: 'pending', id: String(p.n + 1) }], n: p.n + 1 };
  } else if (name === 'TaskUpdate') {
    const t = steps.find((x) => x.id === String(input?.taskId));
    if (!t) return p;
    if (input.status === 'deleted') steps.splice(steps.indexOf(t), 1);
    else Object.assign(t, input.status && { status: input.status }, input.subject && { content: input.subject });
  }
  return JSON.stringify(steps) === JSON.stringify(p.steps) ? p : { steps, n: p.n };
}

/** Whether an assistant message calls a task-list tool (cheap: no DB). */
export const touchesPlan = (data: any) =>
  !data?.parent_tool_use_id && Array.isArray(data?.message?.content) && data.message.content.some((b: any) => b?.type === 'tool_use' && PLAN_TOOLS.test(b.name));

/** The list after an assistant message, or null if the message didn't change it. Subagents' lists stay theirs. */
export function nextPlan(prev: Plan, data: any): Plan | null {
  if (data?.parent_tool_use_id || !Array.isArray(data?.message?.content)) return null;
  let p = prev;
  for (const b of data.message.content) if (b?.type === 'tool_use' && PLAN_TOOLS.test(b.name)) p = apply(p, b.name, b.input);
  return p === prev ? null : p;
}

const EMPTY: Plan = { steps: [], n: 0 };
const q = {
  last: db.prepare(`SELECT seq, json FROM events WHERE session_id = ? AND type = 'relay_plan' ORDER BY seq DESC LIMIT 1`),
  calls: db.prepare(`SELECT json FROM events WHERE session_id = ? AND type = 'assistant' AND (instr(json, '"TodoWrite"') OR instr(json, '"TaskCreate"')
    OR instr(json, '"TaskUpdate"') OR instr(json, '"mcp__ccd_turn__')) ORDER BY seq`),
  promptAfter: db.prepare(`SELECT 1 FROM events WHERE session_id = ? AND type = 'relay_prompt' AND seq > ? LIMIT 1`),
};

/** The session's list as it stands: its last relay_plan, or (a session from before relay_plan) rebuilt from its history. */
export function planOf(sessionId: string): Plan & { seq: number } {
  const r = q.last.get(sessionId) as { seq: number; json: string } | undefined;
  if (r) return { ...(JSON.parse(r.json) as Plan), seq: r.seq };
  let p = EMPTY;
  for (const { json } of q.calls.all(sessionId) as { json: string }[]) p = nextPlan(p, JSON.parse(json)) ?? p;
  return { ...p, seq: 0 };
}

/** For the app: the list to pin, until it's all done and the user has moved on (sent another prompt). */
export function shownPlan(sessionId: string): Step[] | null {
  const p = planOf(sessionId);
  if (!p.steps.length) return null;
  if (p.steps.every((x) => x.status === 'completed') && (!p.seq || q.promptAfter.get(sessionId, p.seq))) return null;
  return p.steps;
}
