import { useQuery } from '@tanstack/react-query';

export type Agent = 'claude' | 'codex';
export const AGENTS: { key: Agent; label: string; desc: string }[] = [
  { key: 'claude', label: 'Claude Code', desc: 'Anthropic' },
  { key: 'codex', label: 'Codex', desc: 'OpenAI, uses your ChatGPT plan' },
];
export type Session = {
  id: string; cwd: string; title: string; agent?: Agent; model: string; permission_mode: string;
  status: 'idle' | 'running' | 'error'; created_at: number; updated_at: number; live: boolean;
  effort: string | null; compact_window: string | null; speed?: string | null; parent_id: string | null;
  sdk_session_id?: string | null; // the CLI's own session/thread id, for resuming in a terminal
  resume?: string | null; // GET /sessions/:id: the terminal command that continues it there; null = can't, missing = older server
  open_in?: string | null; // GET /sessions/:id: 'desktop app' | 'terminal' also has it open; that copy won't see messages sent here
  bridge?: Bridge | null; // open on the computer with Relay's mod connected: prompts sent here run there
  snippet?: string | null; // GET /api/search: matching chat text, null when only the title matched
  waiting?: number | string[]; // list rows: count; GET /sessions/:id: pending approval ids
  plan?: { content: string; status: string; id?: string }[] | null; // GET /sessions/:id: the task list to pin, if any
  bg?: number; // list rows: background tasks (workflows, agents, commands) still running after the reply
  wf?: number; // of those, workflows
  loops?: Loop[]; // what goes on by itself; missing = older server
};
/** Work that goes on by itself: a self-paced loop, a scheduled job, or Codex's goal. at: its next run, once known; held: paused by Relay for a moment. */
export type Loop = { id: string; kind: 'wakeup' | 'cron' | 'goal'; text: string; every?: string; at?: number; held?: boolean;
  state: 'waiting' | 'working' | 'paused' | 'blocked' | 'limited' | 'stopping' };
/** A Claude Code or Codex session started outside Relay (terminal, desktop app). agent: missing = Claude, or an older server. */
export type Outside = { id: string; agent?: Agent; title: string; cwd: string; source: string; updated_at: number; snippet?: string | null; open_in?: string | null };
export type Answer = { decision: 'allow' | 'deny'; always?: boolean; message?: string; answers?: Record<string, string>; mode?: string };
export type Settings = Partial<Pick<Session, 'model' | 'permission_mode' | 'effort' | 'compact_window' | 'speed'>>;
export type Command = { name: string; description: string; argumentHint: string; builtin: boolean };
export type Model = { value: string; displayName: string; description: string; efforts: string[]; isDefault?: boolean; tiers?: Tier[] }; // tiers: missing = an older server
/** A faster speed the model offers; description says what it costs. */
export type Tier = { id: string; name: string; description: string };
export type Context = { totalTokens: number; maxTokens: number; percentage: number; model: string; categories: { name: string; tokens: number; kind: 'used' | 'free' | 'buffer' | 'deferred' }[] };
export type Task = {
  id: string; toolUseId?: string; description: string; type?: string; subagentType?: string; backgrounded: boolean;
  status: 'running' | 'completed' | 'failed' | 'killed' | 'pending' | 'paused';
  summary?: string; error?: string; lastTool?: string; tokens?: number; toolUses?: number; durationMs?: number; startSeq: number; endTime?: number;
  external?: boolean; // run by a terminal / the desktop app: watch only
  parent?: string;    // one agent of this workflow run: shown inside the workflow, not in the list
};
export type WfAgent = { id: string; label: string; status: string; model?: string; lastTool?: string; activity?: string; prompt?: string; result?: string };
/** One workflow like Claude Code's /workflows: phases in order with their agents, then result and script. */
export type Workflow = {
  id: string; runId?: string; name: string; description: string; status: string; external: boolean;
  phases: { title: string; agents: WfAgent[] }[]; result?: string; script?: string; scriptPath?: string; durationMs?: number; tokens?: number;
};
export type TaskOutput = { size: number; truncated: boolean } & (
  { kind: 'text'; text: string } | { kind: 'transcript'; entries: { role: 'user' | 'assistant' | 'tool' | 'result'; text: string; tool?: string }[] });
export type InImage = { media_type: string; data: string }; // base64, no data: prefix
/** roots: home + each drive, only from Windows machines. */
export type Dir = { path: string; parent: string | null; dirs: string[]; roots?: string[]; files?: { name: string; size: number }[] };
export type GitFile = { path: string; status: 'A' | 'M' | 'D' | 'R'; add: number | null; del: number | null; old?: string }; // add/del null = binary
export type Git = { root: string | null; branch: string | null; head: string | null; worktrees: { path: string; branch: string | null; current: boolean }[]; files: GitFile[]; truncated?: boolean };
/** What a push would do: exactly what's shown to confirm, and sent back. */
export type Push = { remote: string; url: string; branch: string; head: string; ahead: number; behind: number; isNew: boolean; isDefault: boolean };
export type PR = { number: number; title: string; url: string; draft: boolean; base: string; checks: { total: number; pending: number; failed: string[] } };
/** pr: the branch's open one, else null with what a new one starts from. isBase: it's the branch others merge into. */
export type PRInfo = { pr: PR | null; repo: string; bases: string[]; title: string; body: string; isBase: boolean };
export type Port = { port: number; name: string };
/** Thrown by every call: `conflicts` on a 409 revert, `fix` on a refused preview. */
export type ApiError = Error & { status?: number; conflicts?: string[]; fix?: string };
/** Download link for one file on a machine. */
export const fileUrl = (base: string, path: string) => `${base}/api/file?path=${encodeURIComponent(path)}`;

async function req<T>(path: string, body?: unknown, method = 'POST', keepalive = false): Promise<T> {
  // No body: GET, unless a method is named (DELETE).
  const r = await fetch(path, body === undefined ? (method === 'POST' ? undefined : { method }) : {
    method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), keepalive, // keepalive: finishes even if the page closes
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j.error ?? r.statusText), { status: r.status, conflicts: j.conflicts, fix: j.fix });
  return j as T;
}
const q = (o: Record<string, string | undefined>) => Object.entries(o).filter(([, v]) => v).map(([k, v]) => `${k}=${encodeURIComponent(v!)}`).join('&');

/** surface: where Claude Code draws it (terminal | desktop | vscode); away: its approvals come to the phone. */
export type Bridge = { surface: string; running: boolean; away: boolean; offline?: boolean; detached?: boolean; held?: number; oldMod?: boolean; by?: 'phone' | 'computer'; lacks?: string[] }; // lacks: what its Claude Code can't take from the phone ("plan", "rewind", "midturn") // by: whose prompt the running turn is // oldMod: runs an older Relay mod than the installed one // held: since when a Stop there holds the phone's prompts // offline: open there, its mod not answering right now // detached: the desktop app isn't connected (laptop offline)
export const bridgeWhere = (b: Bridge) => (b.surface === 'desktop' ? 'the desktop app' : b.surface === 'vscode' ? 'VS Code' : 'a terminal');

/** staged: downloaded, switches over once nothing is running. */
export type ServerUpdate = { version: string; managed: boolean; auto: boolean; keepAwake?: boolean; latest: string | null; available: boolean; staged: string | null; checkedAt: number | null; error: string | null; installing: boolean };

/** API client for one machine; base is its origin ("" or location.origin = same origin). */
export const relay = (base: string) => {
  const r = <T>(path: string, body?: unknown, method?: string, keepalive?: boolean) => req<T>(base + path, body, method, keepalive);
  return {
    sessions: () => r<Session[]>('/api/sessions'),
    search: (q: string) => r<Session[]>(`/api/search?q=${encodeURIComponent(q)}`),
    outsideSessions: (q: string) => r<Outside[]>(`/api/outside-sessions?q=${encodeURIComponent(q)}`),
    /** Brings an outside session into Relay (or returns the one already brought in). copy (Codex): a fork, for one still open elsewhere. */
    resumeOutside: (id: string, copy = false) => r<Session>(`/api/outside-sessions/${id}/resume`, { copy }),
    session: (id: string) => r<Session>(`/api/sessions/${id}`),
    fs: (path?: string, files = false) => r<Dir>(`/api/fs?${[path && `path=${encodeURIComponent(path)}`, files && 'files=1'].filter(Boolean).join('&')}`),
    recentFolders: () => r<string[]>('/api/recent-folders'),
    create: (b: { cwd: string; agent: Agent; model: string; permission_mode: string; prompt: string; images?: InImage[]; files?: string[] } & Settings) => r<Session>('/api/sessions', b),
    patch: (id: string, b: Settings & { title?: string }) => r<Session>(`/api/sessions/${id}`, b, 'PATCH'),
    context: (id: string) => r<Context>(`/api/sessions/${id}/context`),
    commands: (cwd: string, agent: Agent = 'claude') => r<Command[]>(`/api/commands?cwd=${encodeURIComponent(cwd)}&agent=${agent}`),
    models: (agent: Agent = 'claude') => r<Model[]>(`/api/models?agent=${agent}`),
    /** Plan limits (Claude, or ChatGPT for Codex); empty windows = unknown. */
    usage: (agent: Agent = 'claude') => r<{ plan: string | null; windows: { label: string; used: number; resetsAt: string | null }[] }>(`/api/usage?agent=${agent}`),
    /** stop: what still runs may be stopped for a /clear (else that's a 409 with fix 'clear'). */
    prompt: (id: string, text: string, images?: InImage[], files?: string[], stop?: boolean) => r(`/api/sessions/${id}/prompt`, { text, ...(stop && { stop }), ...(images?.length && { images }), ...(files?.length && { files }) }),
    /** Stores a file on the machine (any type, <= 2 GB, the File streamed as the body); its path there goes in a prompt's files. */
    upload: async (f: File) => {
      const res = await fetch(`${base}/api/uploads?name=${encodeURIComponent(f.name)}`, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: f });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(res.status === 413 ? `${f.name} is over 2 GB` : j.error ?? res.statusText);
      return j as { path: string; name: string; size: number };
    },
    interrupt: (id: string) => r(`/api/sessions/${id}/interrupt`, {}),
    /** Held by a Stop on the computer: close Claude Code there and run the waiting prompts here. */
    takeOver: (id: string) => r(`/api/sessions/${id}/takeover`, {}),
    /** A prompt still waiting for the computer, taken back (409 once it's there). */
    cancelQueued: (id: string, seq: number) => r(`/api/sessions/${id}/queued/${seq}`, undefined, 'DELETE'),
    /** Carry on by itself once the plan limit (the relay_limit event at seq) resets, or not after all. */
    continueAtReset: (id: string, seq: number) => r(`/api/sessions/${id}/limit/${seq}`, {}),
    cancelContinue: (id: string) => r(`/api/sessions/${id}/limit`, undefined, 'DELETE'),
    copyResume: (id: string) => r(`/api/sessions/${id}/copy-resume`, {}),
    prompts: (id: string) => r<{ seq: number; text: string; first: boolean }[]>(`/api/sessions/${id}/prompts`),
    rewind: (id: string, seq: number, code: boolean) => r<{ text: string; files?: string[] }>(`/api/sessions/${id}/rewind`, { seq, code }),
    archive: (id: string) => r(`/api/sessions/${id}/archive`, {}, 'POST', true),
    /** Deletes the session and its sub-sessions for good, with their images. */
    remove: (id: string) => r(`/api/sessions/${id}`, undefined, 'DELETE'),
    tasks: (id: string) => r<Task[]>(`/api/sessions/${id}/tasks`),
    /** Ends one of the session's loops, scheduled jobs or its goal; only a goal can be paused. */
    loop: (id: string, loop: string, what: 'stop' | 'pause' | 'resume') => r(`/api/sessions/${id}/loops/${loop}/${what}`, {}),
    /** Older history: drawable events before seq; `before` is the next cursor, 0 = start reached. */
    events: (id: string, before: number, limit = 150) => r<{ events: any[]; before: number }>(`/api/sessions/${id}/events?before=${before}&limit=${limit}`),
    taskOutput: (id: string, tid: string) => r<TaskOutput>(`/api/sessions/${id}/tasks/${tid}/output`),
    stopTask: (id: string, tid: string) => r(`/api/sessions/${id}/tasks/${tid}/stop`, {}),
    workflow: (id: string, wid: string) => r<Workflow>(`/api/sessions/${id}/workflows/${wid}`),
    resumeWorkflow: (id: string, wid: string) => r(`/api/sessions/${id}/workflows/${wid}/resume`, {}),
    /** Relay's own updates (installed releases update themselves; a source checkout has managed=false). */
    update: () => r<ServerUpdate>('/api/update'),
    checkUpdate: () => r<ServerUpdate>('/api/update/check', {}),
    applyUpdate: () => r<ServerUpdate>('/api/update/apply', {}),
    setAutoUpdate: (auto: boolean) => r<ServerUpdate>('/api/update', { auto }, 'PUT'),
    setKeepAwake: (keepAwake: boolean) => r<ServerUpdate>('/api/update', { keepAwake }, 'PUT'),
    approve: (id: string, aid: string, a: Answer) => r(`/api/sessions/${id}/approvals/${aid}`, a),
    /** Uncommitted changes of the repo holding dir, plus its worktrees. */
    git: (dir: string) => r<Git>(`/api/git?${q({ dir })}`),
    /** Unified diff of one file (text/plain): between two turn trees, or working tree vs HEAD. */
    diff: async (dir: string, path: string, from?: string, to?: string) => {
      const res = await fetch(`${base}/api/git/diff?${q({ dir, path, from, to })}`);
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? res.statusText);
      return res.text();
    },
    revert: (id: string, seq: number) => r<{ reverted: string[] }>(`/api/sessions/${id}/changes/${seq}/revert`, {}),
    commitTurn: (id: string, seq: number, message: string) => r<{ commit: string }>(`/api/sessions/${id}/changes/${seq}/commit`, { message }),
    commitAll: (dir: string, message: string) => r<{ commit: string }>('/api/git/commit', { dir, message }),
    pushInfo: (dir: string) => r<Push>(`/api/git/push?${q({ dir })}`),
    push: (dir: string, session: string, { remote, url, branch, head }: Push) => r('/api/git/push', { dir, session, remote, url, branch, head }),
    prInfo: (dir: string) => r<PRInfo>(`/api/git/pr?${q({ dir })}`),
    createPr: (dir: string, session: string, { branch, head }: Push, b: { base: string; title: string; body: string; draft: boolean }) => r<{ pr: PR; existing: boolean }>('/api/git/pr', { dir, session, branch, head, ...b }),
    /** Everything on the branch since its base, uncommitted work included. */
    branchChanges: (dir: string, base?: string) => r<{ base: string; commits: number; from: string; to: string; files: GitFile[]; truncated?: boolean }>(`/api/git/branch?${q({ dir, base })}`),
    /** Sends the failing checks and their logs to the session as a prompt. */
    fixChecks: (id: string, seq: number) => r(`/api/sessions/${id}/checks/${seq}/fix`, {}),
    secondOpinion: (id: string, seq?: number) => r<{ id: string; agent: Agent }>(`/api/sessions/${id}/second-opinion`, seq ? { seq } : {}),
    /** Listening dev servers; `fix` = the one-time setup command, when it's missing. */
    previews: () => r<{ ports: Port[]; url?: string; error?: string; fix?: string }>('/api/previews'),
    /** Preview URL for a port (https://<host>:<previewPort>/__relay/<port>); 409 + fix until set up. */
    sharePreview: (port: number) => r<{ url: string }>('/api/previews', { port }),
  };
};
export type Api = ReturnType<typeof relay>;

/** $HOME, for showing paths as ~/… */
export const useHome = (base: string) => useQuery({ queryKey: [base, 'fs', ''], queryFn: () => relay(base).fs(), staleTime: Infinity }).data?.path;

const FALLBACK_MODELS: Model[] = [
  { value: 'opus', displayName: 'Opus', description: 'Most capable, for hard multi-step work', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { value: 'sonnet', displayName: 'Sonnet', description: 'Fast and strong for everyday coding', efforts: ['low', 'medium', 'high', 'xhigh', 'max'] },
  { value: 'haiku', displayName: 'Haiku', description: 'Quickest, for small tasks', efforts: [] },
];
/** Models for `agent`, plus the error that stopped them loading (e.g. Codex not installed on that computer). */
export const useModelList = (base: string, agent: Agent = 'claude') => {
  const { data, error } = useQuery({ queryKey: [base, 'models', agent], queryFn: () => relay(base).models(agent), staleTime: Infinity, retry: agent === 'claude' ? 3 : 1 });
  // ponytail: fallback doubles as the loading placeholder
  return { models: data?.length ? data : agent === 'claude' ? FALLBACK_MODELS : [], error: error as Error | null };
};
export const useModels = (base: string, agent: Agent = 'claude') => useModelList(base, agent).models;
/** The model a new session gets when none is picked. */
export const defaultModel = (agent: Agent, models: Model[]) => (agent === 'claude' ? 'opus' : models.find((m) => m.isDefault)?.value ?? models[0]?.value ?? '');
export const modelLabel = (models: Model[], k: string) => {
  const n = models.find((m) => m.value === k)?.displayName ?? k;
  return n.replace(/ \(.*\)$/, ''); // "Default (recommended)" -> "Default"
};
export const useCommands = (base: string, cwd?: string | null, agent: Agent = 'claude') =>
  useQuery({ queryKey: [base, 'commands', cwd, agent], queryFn: () => relay(base).commands(cwd!, agent), enabled: !!cwd, staleTime: 5 * 60_000 }).data ?? [];

export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
export const effortLabel = (e: string | null) => (e ? e[0].toUpperCase() + e.slice(1) : 'Model default');
/** null = standard. Codex's id for Fast is priority. */
export const speedLabel = (v?: string | null) => (!v ? 'Standard' : v === 'priority' ? 'Fast' : v[0].toUpperCase() + v.slice(1));
export const WINDOWS = [
  { key: 'auto', label: 'Auto', desc: 'Compact near the model\'s limit' },
  { key: '200000', label: '200K', desc: 'Compact at 200K tokens' },
  { key: '500000', label: '500K', desc: 'Compact at 500K tokens' },
  { key: '1000000', label: '1M', desc: 'Compact at 1M tokens' },
];
export const windowLabel = (w: string | null) => WINDOWS.find((o) => o.key === (w ?? 'auto'))?.label ?? `${Math.round(+w! / 1000)}K`;
/** 30412 -> "30.4k", 200000 -> "200k", 1e6 -> "1m" (the CLI's own style). */
export const kTokens = (n: number) =>
  n >= 1e6 ? `${+(n / 1e6).toFixed(1)}m` : n >= 1e5 ? `${Math.round(n / 1e3)}k` : n >= 1e3 ? `${+(n / 1e3).toFixed(1)}k` : `${n}`;
export const MODES = [
  { key: 'acceptEdits', label: 'Auto edits', desc: 'Edits apply without asking' },
  { key: 'plan', label: 'Plan', desc: 'Read-only, proposes a plan' },
  { key: 'default', label: 'Ask', desc: 'Asks before running unapproved tools' },
  { key: 'auto', label: 'Auto', desc: 'A classifier approves safe actions, blocks risky ones' },
  { key: 'bypassPermissions', label: 'Bypass', desc: 'Runs every tool without asking' },
];
// Its own sandbox and reviewer, so the modes mean something else there.
const CODEX_MODES: Record<string, string> = {
  default: "Asks before most commands. No network, even for commands you allow",
  acceptEdits: "Edits the project freely, asks before going outside it. No network unless you allow it",
  auto: "Like Auto edits, but Codex's reviewer decides instead of you",
  plan: "Read-only. Proposes a plan for you to approve",
};
export const modesOf = (agent?: Agent) => (agent === 'codex' ? MODES.map((m) => ({ ...m, desc: CODEX_MODES[m.key] ?? m.desc })) : MODES);
/** What to call the agent in a sentence. */
export const agentName = (agent?: Agent) => (agent === 'codex' ? 'Codex' : 'Claude');
export const modeLabel = (k: string) => MODES.find((m) => m.key === k)?.label ?? k;
