import { readdir, readFile, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { transcriptFile } from './terminal.js';
import { outputOf, type Task } from './tasks.js';

// Subagents and workflows that Claude Code runs in a terminal or the desktop app never reach Relay's event
// stream; Claude Code writes them next to the session's transcript instead:
//   <session>/subagents/agent-<id>.jsonl + .meta.json                     plain subagents (meta.finished when done)
//   <session>/subagents/workflows/<run>/journal.jsonl                     started / result line per workflow agent
//   <session>/subagents/workflows/<run>/agent-<id>.jsonl + .meta.json     each workflow agent's transcript
//   <session>/workflows/<run>.json                                         written when the run ends
//   <session>/workflows/scripts/<name>-<run>.js                            the script (meta.description)
export type FileTask = Task & { external: true; at: number; taskId?: string; parent?: string };

const STALE_MS = 15 * 60_000; // unfinished, nothing written for this long and no process holds the session: it was stopped

const readJson = async (p: string): Promise<any> => { try { return JSON.parse(await readFile(p, 'utf8')); } catch { return null; } };
const readLines = async (p: string): Promise<any[]> =>
  (await readFile(p, 'utf8').catch(() => '')).split('\n').flatMap((l) => { try { return l ? [JSON.parse(l)] : []; } catch { return []; } });
const mtime = (p: string) => stat(p).then((s) => s.mtimeMs, () => 0);
const ls = (p: string) => readdir(p).catch(() => [] as string[]);

const dirs = new Map<string, string>(); // ponytail: transcript location never moves, cache forever
export async function sessionDir(sdkId: string): Promise<string | null> {
  if (dirs.has(sdkId)) return dirs.get(sdkId)!;
  const f = await transcriptFile(sdkId);
  if (f) dirs.set(sdkId, join(dirname(f), sdkId));
  return f ? join(dirname(f), sdkId) : null;
}

/** Event-stream tasks plus file tasks the stream never saw (run outside Relay). */
// live: Relay's own CLI runs the session, so its events already cover agents and workflows; only the workflows' agents
// (which never get events of their own) come from files.
export async function withFileTasks(evTasks: Task[], sdkId: string | null | undefined, held: boolean, live = false): Promise<(Task | FileTask)[]> {
  if (!sdkId) return evTasks;
  const seen = new Set(evTasks.flatMap((t) => [t.id, t.toolUseId].filter(Boolean) as string[]));
  const ft = await fileTasks(sdkId, held || live);
  if (live) return [...evTasks, ...ft.filter((t) => t.parent)];
  const dropped = new Set(ft.filter((t) => t.type === 'local_workflow' && t.taskId && seen.has(t.taskId)).map((t) => t.id));
  const extra = ft.filter((t) => !seen.has(t.id) && !(t.toolUseId && seen.has(t.toolUseId)) && !dropped.has(t.id) && !(t.parent && dropped.has(t.parent)));
  return byTime(evTasks, extra);
}

/**
 * Newest first, both lists interleaved. Relay's tasks (newest first) mostly carry no time (shell commands have none),
 * so each gets the latest time known at or below it in the list: the newest older task that has an end time.
 */
export function byTime(ev: Task[], files: FileTask[]): (Task | FileTask)[] {
  const est = new Array<number>(ev.length);
  let known = 0;
  for (let i = ev.length - 1; i >= 0; i--) { known = Math.max(known, ev[i].endTime ?? 0); est[i] = known; }
  const out: (Task | FileTask)[] = [];
  let i = 0;
  for (const f of [...files].sort((a, b) => b.at - a.at)) {
    while (i < ev.length && est[i] >= f.at) out.push(ev[i++]);
    out.push(f);
  }
  return out.concat(ev.slice(i));
}

/** Subagents and workflows of a session, from its files. held: a process outside Relay has the session open. */
export async function fileTasks(sdkId: string, held: boolean): Promise<FileTask[]> {
  const dir = await sessionDir(sdkId);
  if (!dir) return [];
  const now = Date.now();
  const alive = (t: number) => held || now - t < STALE_MS;
  const out: FileTask[] = [];
  const sub = join(dir, 'subagents');

  for (const n of await ls(sub)) {
    if (!n.startsWith('agent-') || !n.endsWith('.meta.json')) continue;
    const id = n.slice(6, -10);
    const m = await readJson(join(sub, n));
    if (!m) continue;
    const at = await mtime(join(sub, `agent-${id}.jsonl`));
    out.push({ id, toolUseId: m.toolUseId, description: m.description || 'Agent', type: 'local_agent', subagentType: m.agentType ?? 'agent',
      backgrounded: m.requestShape === 'background', status: m.finished ? 'completed' : alive(at) ? 'running' : 'killed',
      startSeq: 0, endTime: m.finished ? at : undefined, external: true, at });
  }

  const wf = join(sub, 'workflows');
  for (const run of await ls(wf)) {
    const rd = join(wf, run);
    const journal = await readLines(join(rd, 'journal.jsonl'));
    const snap = await readJson(join(dir, 'workflows', `${run}.json`));
    const ended = new Map(journal.filter((j) => j.agentId && j.type !== 'started').map((j) => [j.agentId, j]));
    const started = journal.filter((j) => j.type === 'started' && j.agentId);
    let at = await mtime(join(rd, 'journal.jsonl'));
    const stamps = await Promise.all(started.map((s) => mtime(join(rd, `agent-${s.agentId}.jsonl`))));
    for (const t of stamps) at = Math.max(at, t);
    const status: string = snap?.status ?? (alive(at) ? 'running' : 'killed');
    const done = started.filter((s) => ended.has(s.agentId)).length;
    let description: string = snap?.summary ?? '';
    if (!description) {
      const script = (await ls(join(dir, 'workflows', 'scripts'))).find((f) => f.endsWith(`-${run}.js`));
      const src = script ? await readFile(join(dir, 'workflows', 'scripts', script), 'utf8').catch(() => '') : '';
      description = src.match(/description:\s*(['"`])(.*?)\1/)?.[2] ?? src.match(/name:\s*(['"`])(.*?)\1/)?.[2] ?? 'Workflow';
    }
    out.push({ id: run, taskId: snap?.taskId, description, type: 'local_workflow', backgrounded: true, status, external: true, at, startSeq: 0,
      summary: `${done} of ${started.length} agent${started.length === 1 ? '' : 's'} done`,
      tokens: snap?.totalTokens, toolUses: snap?.totalToolCalls, durationMs: snap?.durationMs });
    started.forEach((s, i) => {
      const e = ended.get(s.agentId);
      out.push({ id: s.agentId, description: [s.phase, s.label].filter(Boolean).join(': ') || 'Agent', type: 'local_agent',
        subagentType: 'workflow agent', backgrounded: true, external: true, parent: run, at: stamps[i], startSeq: 0,
        status: e ? (e.type === 'result' ? 'completed' : 'failed') : status === 'running' ? 'running' : 'killed',
        summary: typeof e?.result === 'string' ? e.result.slice(0, 300) : undefined });
    });
  }
  return out.sort((a, b) => b.at - a.at);
}

/** What one of those tasks did: an agent's transcript, or a workflow's agents and their results. */
export async function fileTaskOutput(sdkId: string, taskId: string) {
  if (!/^[\w-]+$/.test(taskId)) return null;
  const dir = await sessionDir(sdkId);
  if (!dir) return null;
  const sub = join(dir, 'subagents');
  const direct = join(sub, `agent-${taskId}.jsonl`);
  if (await mtime(direct)) return outputOf(direct);
  for (const run of await ls(join(sub, 'workflows'))) {
    const p = join(sub, 'workflows', run, `agent-${taskId}.jsonl`);
    if (await mtime(p)) return outputOf(p);
    if (run === taskId) {
      const journal = await readLines(join(sub, 'workflows', run, 'journal.jsonl'));
      const ended = new Map(journal.filter((j) => j.agentId && j.type !== 'started').map((j) => [j.agentId, j]));
      const entries = journal.filter((j) => j.type === 'started').flatMap((s) => {
        const e = ended.get(s.agentId);
        const label = [s.phase, s.label].filter(Boolean).join(': ');
        return [{ role: 'tool' as const, tool: e ? (e.type === 'result' ? 'Done' : 'Failed') : 'Running', text: label },
          ...(e?.result !== undefined ? [{ role: 'result' as const, text: (typeof e.result === 'string' ? e.result : JSON.stringify(e.result)).slice(0, 600) }] : [])];
      });
      return { kind: 'transcript' as const, entries, size: 0, truncated: false };
    }
  }
  return null;
}

/** Running work outside Relay, for the session list. Skips sessions untouched for a day (nothing can still run there). */
export async function runningOutside(sdkId: string, held: boolean): Promise<number> {
  const dir = await sessionDir(sdkId);
  if (!dir || (!held && Date.now() - (await mtime(`${dir}.jsonl`)) > 86_400_000)) return 0;
  return (await fileTasks(sdkId, held)).filter((t) => t.status === 'running' && !t.parent).length;
}

// ---- One workflow, laid out like Claude Code's /workflows: phases, their agents, result, script. ----

export type WfAgent = { id: string; label: string; status: string; model?: string; lastTool?: string; activity?: string; prompt?: string; result?: string };
export type Workflow = {
  id: string; runId?: string; name: string; description: string; status: string; external: boolean;
  phases: { title: string; agents: WfAgent[] }[]; result?: string; script?: string; scriptPath?: string;
  durationMs?: number; tokens?: number; startedAt?: number;
};

const str = (v: unknown) => (v === undefined ? undefined : typeof v === 'string' ? v : JSON.stringify(v, null, 2));
const agentState = (s: string | undefined, runStatus: string) =>
  s === 'done' ? 'completed' : s === 'error' || s === 'failed' ? 'failed' : s === 'skipped' ? 'skipped' : s === 'queued' ? (runStatus === 'running' ? 'pending' : 'killed')
    : runStatus === 'running' ? 'running' : 'killed';

/** The run's files: journal (who started/finished, results), snapshot (written at the end), script. */
async function runFiles(dir: string, runId: string) {
  const journal = await readLines(join(dir, 'subagents', 'workflows', runId, 'journal.jsonl'));
  const snap = await readJson(join(dir, 'workflows', `${runId}.json`));
  const name = (await ls(join(dir, 'workflows', 'scripts'))).find((f) => f.endsWith(`-${runId}.js`));
  const scriptPath = name ? join(dir, 'workflows', 'scripts', name) : snap?.scriptPath;
  const script: string | undefined = snap?.script ?? (scriptPath ? await readFile(scriptPath, 'utf8').catch(() => undefined) : undefined);
  return { journal, snap, script, scriptPath };
}

async function runOfAgent(dir: string, agentId: string) {
  for (const run of await ls(join(dir, 'subagents', 'workflows'))) if (await mtime(join(dir, 'subagents', 'workflows', run, `agent-${agentId}.jsonl`))) return run;
  return undefined;
}

const metaPhases = (script = '') => [...(script.match(/phases\s*:\s*\[([\s\S]*?)\]\s*[,}]/)?.[1] ?? '').matchAll(/title\s*:\s*(['"`])(.*?)\1/g)].map((m) => m[2]);

/**
 * id: Relay's task id for a workflow started here (its events carry phases and agents live),
 * or a run id (wf_…) read from files for one started in a terminal or the desktop app.
 */
export async function workflowDetail(sdkId: string | null | undefined, id: string, ev: { status: string; description: string; durationMs?: number; tokens?: number } | null,
  evProgress: any[], evStart: any, held: boolean): Promise<Workflow | null> {
  const dir = sdkId ? await sessionDir(sdkId) : null;
  if (ev) {
    // Progress entries are keyed by index; later events update earlier ones.
    const phases = new Map<number, string>(), agents = new Map<number, any>();
    for (const p of evProgress) for (const w of p) {
      if (w.type === 'workflow_phase') phases.set(w.index, w.title);
      else if (w.type === 'workflow_agent') agents.set(w.index, { ...agents.get(w.index), ...w });
    }
    const first = [...agents.values()].find((a) => a.agentId)?.agentId;
    const runId = dir && first ? await runOfAgent(dir, first) : undefined;
    const f = dir && runId ? await runFiles(dir, runId) : null;
    const results = new Map((f?.journal ?? []).filter((j) => j.type === 'result').map((j) => [j.agentId, str(j.result)]));
    const order = [...phases.entries()].sort((a, b) => a[0] - b[0]);
    const list = [...agents.values()].sort((a, b) => a.index - b.index);
    const group = (title: string, idx?: number) => ({ title, agents: list.filter((a) => (idx === undefined ? !phases.has(a.phaseIndex) : a.phaseIndex === idx)).map((a): WfAgent => ({
      id: a.agentId ?? `#${a.index}`, label: a.label ?? `Agent ${a.index}`, status: agentState(a.state, ev.status), model: a.model,
      lastTool: a.lastToolName, activity: a.lastToolSummary, prompt: a.promptPreview, result: a.agentId ? results.get(a.agentId)?.slice(0, 4000) : undefined })) });
    const grouped = [...order.map(([i, t]) => group(t, i)), group('Other')].filter((g, i, all) => g.agents.length || (i < all.length - 1));
    return { id, runId, name: evStart?.workflow_name ?? f?.snap?.workflowName ?? 'Workflow', description: ev.description, status: ev.status, external: false,
      phases: grouped, result: str(f?.snap?.result)?.slice(0, 20_000), script: evStart?.prompt ?? f?.script, scriptPath: f?.scriptPath,
      durationMs: ev.durationMs, tokens: ev.tokens, startedAt: list[0]?.startedAt };
  }
  if (!dir || !/^wf_[\w-]+$/.test(id)) return null;
  const t = (await fileTasks(sdkId!, held)).find((x) => x.id === id);
  if (!t) return null;
  const f = await runFiles(dir, id);
  const ended = new Map(f.journal.filter((j) => j.agentId && j.type !== 'started').map((j) => [j.agentId, j]));
  const started = f.journal.filter((j) => j.type === 'started' && j.agentId);
  const titles = [...new Set([...metaPhases(f.script), ...started.map((s) => s.phase ?? 'Other')])];
  const phases = titles.map((title) => ({ title, agents: started.filter((s) => (s.phase ?? 'Other') === title).map((s): WfAgent => {
    const e = ended.get(s.agentId);
    return { id: s.agentId, label: s.label ?? 'Agent', status: e ? (e.type === 'result' ? 'completed' : 'failed') : t.status === 'running' ? 'running' : 'killed',
      result: str(e?.result)?.slice(0, 4000) };
  }) }));
  return { id, runId: id, name: f.snap?.workflowName ?? f.script?.match(/name:\s*(['"`])(.*?)\1/)?.[2] ?? 'Workflow', description: t.description, status: t.status,
    external: true, phases, result: str(f.snap?.result)?.slice(0, 20_000), script: f.script, scriptPath: f.scriptPath,
    durationMs: f.snap?.durationMs, tokens: f.snap?.totalTokens, startedAt: f.snap?.startTime };
}
