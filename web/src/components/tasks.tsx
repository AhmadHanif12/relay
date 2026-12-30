import { useLayoutEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { relay, kTokens, type Task, type Workflow, type WfAgent } from '@/api';
import { Markdown } from '@/components/markdown';
import { addPending } from '@/store';
import { toolLabel } from '@/components/approval';
import { cn } from '@/lib/utils';
import { buzz, press, soft, spring, Sheet, Skeleton } from '@/motion';
import * as Icon from '@/icons';

export const useTasks = (base: string, id: string) =>
  // Polled: work run by a terminal / the desktop app, and a workflow's agents, only leave files (no events to refetch on).
  useQuery({ queryKey: [base, 'tasks', id], queryFn: () => relay(base).tasks(id), refetchInterval: 10_000 }).data ?? [];

const isAgent = (t: Task) => t.type === 'local_agent' || !!t.subagentType;
const live = (t: Task) => t.status === 'running' || t.status === 'pending';
export const secs = (ms: number) => (ms < 60_000 ? `${Math.max(1, Math.round(ms / 1000))}s` : `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`);
const meta = (t: Task) => [
  t.toolUses !== undefined && `${t.toolUses} tool use${t.toolUses === 1 ? '' : 's'}`,
  t.tokens !== undefined && `${kTokens(t.tokens)} tokens`,
  t.durationMs !== undefined && secs(t.durationMs),
].filter(Boolean).join(' · ');

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
/** "1 workflow running", "1 workflow +2" with others running, "2 agents running"; else "N tasks". Mirrors chipLabel in Models.kt. */
const isWorkflow = (t: Task) => t.type === 'local_workflow';
const chipLabel = (all: Task[]) => {
  const tasks = all.filter((t) => !t.parent);
  const run = tasks.filter(live);
  if (!run.length) return plural(tasks.length, 'task');
  const a = run.filter(isAgent).length, w = run.filter(isWorkflow).length;
  // Name the most important thing running (workflow > agent > command): "1 workflow running", or "1 workflow +2" with others.
  const [n, k] = ([[w, 'workflow'], [a, 'agent'], [run.length - a - w, 'command']] as [number, string][]).find(([c]) => c > 0)!;
  return plural(n, k) + (run.length > n ? ` +${run.length - n}` : ' running');
};
export const runningAgents = (tasks: Task[]) => tasks.filter((t) => isAgent(t) && live(t));
const agentMessage = (t: Task, text: string) =>
  `Message for background agent "${t.description}" (id ${t.id}): ${text}\n\nForward this to that agent with SendMessage (to: "${t.id}") and carry on.`;

/** Header chip: pulsing dot + chipLabel while anything runs, else "N tasks". */
export function TasksChip({ tasks, onClick }: { tasks: Task[]; onClick: () => void }) {
  const n = tasks.filter(live).length;
  return (
    <motion.button {...press} onClick={() => { buzz(10); onClick(); }} aria-label="Background tasks"
      initial={{ opacity: 0, scale: 0.8 }} animate={{ opacity: 1, scale: 1 }} exit={{ opacity: 0, scale: 0.8 }}
      className={cn('flex h-8 shrink-0 items-center gap-1.5 rounded-full px-3 text-[12.5px] font-medium', n ? 'bg-rust-tint text-rust-ink' : 'bg-paper text-body')}>
      {n > 0 && <motion.span className="size-1.5 rounded-full bg-clay" animate={{ scale: [1, 1.5, 1], opacity: [1, 0.5, 1] }} transition={{ repeat: Infinity, duration: 1.2 }} />}
      {chipLabel(tasks)}
    </motion.button>
  );
}

/** Above the composer while subagents run: "● Explore: Speed up loading" or "● 2 agents running". */
export function AgentsPill({ agents, onClick }: { agents: Task[]; onClick: () => void }) {
  const one = agents.length === 1 ? agents[0] : undefined;
  return (
    <motion.button {...press} onClick={() => { buzz(10); onClick(); }} aria-label="Running agents"
      initial={{ opacity: 0, y: 12, scale: 0.9 }} animate={{ opacity: 1, y: 0, scale: 1 }} exit={{ opacity: 0, y: 12, scale: 0.9 }}
      className="z-10 mx-auto mb-1 flex h-9 max-w-[90%] items-center gap-2 rounded-full bg-rust-tint px-4 text-[13px] font-medium text-rust-ink">
      <motion.span className="size-2 shrink-0 rounded-full bg-clay" animate={{ scale: [1, 1.4, 1] }} transition={{ repeat: Infinity, duration: 1.2 }} />
      <span className="truncate">{one ? [!one.parent && one.subagentType, one.description].filter(Boolean).join(': ') || '1 agent running' : `${agents.length} agents running`}</span>
    </motion.button>
  );
}

export function StatusPill({ status }: { status: Task['status'] }) {
  const bad = status === 'failed' || status === 'killed';
  return (
    <AnimatePresence mode="popLayout" initial={false}>
      <motion.span key={status} initial={{ scale: 0.6, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} exit={{ scale: 0.6, opacity: 0 }}
        className={cn('flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium',
          status === 'completed' ? 'bg-ok-tint text-ok' : bad ? 'bg-bad-tint text-bad' : 'bg-rust-tint text-rust-ink')}>
        {status === 'running' && <motion.span className="size-2.5 rounded-full border-[1.5px] border-rust border-t-transparent" animate={{ rotate: 360 }} transition={{ repeat: Infinity, ease: 'linear', duration: 0.8 }} />}
        {status === 'completed' && <span className="-my-1 scale-75"><Icon.Check /></span>}
        {status === 'killed' ? 'stopped' : status}
      </motion.span>
    </AnimatePresence>
  );
}

function useStop(base: string, sid: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (tid: string) => relay(base).stopTask(sid, tid),
    onMutate: () => buzz(20),
    onError: (e: Error & { status?: number }) => toast.error(e.status === 409 ? "Session isn't running, so the task can't be stopped" : `Couldn't stop: ${e.message}`),
    onSettled: () => qc.invalidateQueries({ queryKey: [base, 'tasks', sid] }),
  });
}

const StopButton = ({ onClick, busy }: { onClick: () => void; busy: boolean }) => (
  <motion.button {...press} onClick={(e) => { e.stopPropagation(); onClick(); }} disabled={busy} aria-label="Stop task"
    className="flex h-8 shrink-0 items-center gap-1.5 rounded-full bg-ink px-3 text-[12.5px] font-medium text-ivory disabled:opacity-50">
    <Icon.Stop />Stop
  </motion.button>
);

/** List of the session's background tasks; tapping one pushes its detail inside the same sheet. */
export function TasksSheet({ base, sid, tasks, open, onOpenChange, taskId, setTaskId }: {
  base: string; sid: string; tasks: Task[]; open: boolean; onOpenChange: (o: boolean) => void; taskId: string | null; setTaskId: (id: string | null) => void;
}) {
  const stop = useStop(base, sid);
  const sorted = tasks.filter((t) => !t.parent).sort((a, b) => +live(b) - +live(a)); // stable: newest first within each group; workflow agents live inside their workflow
  const task = tasks.find((t) => t.id === taskId);
  return (
    <Sheet open={open} onOpenChange={(o) => { onOpenChange(o); if (!o) setTimeout(() => setTaskId(null), 300); }}
      title={task ? (isWorkflow(task) ? 'Workflow' : isAgent(task) ? 'Agent' : 'Shell') : 'Background'} tall={!!task}>
      <AnimatePresence mode="popLayout" initial={false}>
        <motion.div key={task?.id ?? 'list'} initial={{ opacity: 0, x: task ? 40 : -40 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: task ? -40 : 40 }}
          className="flex min-h-0 flex-1 flex-col">
          {task ? (isWorkflow(task) ? <WorkflowDetail base={base} sid={sid} t={task} onBack={() => setTaskId(null)} stop={stop} />
            : <Detail base={base} sid={sid} t={task} onBack={() => setTaskId(null)} stop={stop} />) : (
            <div className="no-scrollbar mx-5 min-h-0 overflow-y-auto rounded-2xl border border-line bg-surface">
              {!sorted.length && <p className="p-4 text-[13px] text-muted">No background tasks.</p>}
              {sorted.map((t, i) => (
                <motion.div key={t.id} role="button" tabIndex={0} {...press} onClick={() => { buzz(10); setTaskId(t.id); }}
                  initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0, transition: { ...spring, delay: 0.05 + Math.min(i, 8) * 0.04 } }}
                  className="flex min-h-16 w-full cursor-pointer items-center gap-3 border-b border-line-soft px-3.5 py-2.5 text-left text-ink last:border-0">
                  <span className={cn('flex size-9 shrink-0 items-center justify-center rounded-[10px] bg-paper', live(t) ? 'text-rust-ink' : 'text-muted')}>
                    {isAgent(t) || t.type === 'local_workflow' ? <Icon.Spark size={17} /> : <Icon.Terminal />}
                  </span>
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="truncate text-[14px] font-semibold">{t.description}</span>
                    <span className="truncate text-[12px] text-muted">{[t.subagentType ?? (t.type === 'local_workflow' ? 'Workflow' : isAgent(t) ? 'Agent' : 'Shell'), meta(t)].filter(Boolean).join(' · ')}</span>
                    {live(t) && t.lastTool && <span className="truncate text-[12px] text-muted">Last: <span className="font-mono">{toolLabel(t.lastTool)}</span></span>}
                  </span>
                  {live(t) && !t.external ? <StopButton onClick={() => stop.mutate(t.id)} busy={stop.isPending && stop.variables === t.id} /> : <StatusPill status={t.status} />}
                </motion.div>
              ))}
            </div>
          )}
        </motion.div>
      </AnimatePresence>
    </Sheet>
  );
}

function Detail({ base, sid, t, onBack, stop }: { base: string; sid: string; t: Task; onBack: () => void; stop: ReturnType<typeof useStop> }) {
  const running = live(t);
  const { data, error } = useQuery({
    queryKey: [base, 'taskOutput', sid, t.id], queryFn: () => relay(base).taskOutput(sid, t.id), retry: false,
    refetchInterval: running ? (isAgent(t) ? 3000 : 2000) : false,
  });
  const none = (error as { status?: number } | null)?.status === 404;
  return (
    <>
      <div className="-mt-2 flex items-center gap-2 px-4 pb-2">
        <button onClick={onBack} className="flex h-9 shrink-0 items-center gap-1 text-[13.5px] font-medium text-rust-ink"><Icon.Back />Tasks</button>
        <span className="flex-1" />
        {running && !t.external ? <StopButton onClick={() => stop.mutate(t.id)} busy={stop.isPending} /> : <StatusPill status={t.status} />}
      </div>
      <div className="flex flex-col gap-0.5 px-5 pb-3">
        <span className="text-[15px] font-semibold">{t.description}</span>
        <span className="text-[12px] text-muted">{[t.subagentType, meta(t), running && t.lastTool && `Last: ${toolLabel(t.lastTool)}`].filter(Boolean).join(' · ')}</span>
        {t.error && <span className="text-[12.5px] text-bad">{t.error}</span>}
      </div>
      {data?.kind === 'text' ? <ShellOutput text={data.text} truncated={data.truncated} />
        : (
          <div className="no-scrollbar flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-5 pb-4 [&>*]:shrink-0">
            {t.summary && !running && <div className="rounded-[14px] border border-line bg-surface px-3.5 py-2.5"><Markdown text={t.summary} /></div>}
            {data?.kind === 'transcript' ? <>
              {data.truncated && <p className="text-[12px] text-muted">Showing the latest 200KB</p>}
              {data.entries.map((e, i) => <Entry key={i} e={e} first={i === 0 && !data.truncated} />)}
            </>
              : none ? <p className="text-[13px] text-muted">{running ? 'No output yet…' : 'No output.'}</p>
              : error ? <p className="text-[13px] text-bad">Couldn't load output: {error.message}</p>
              : <div className="flex flex-col gap-2"><Skeleton className="h-4 w-2/3" /><Skeleton className="h-4 w-11/12" /><Skeleton className="h-4 w-1/2" /></div>}
            {running && data?.kind === 'transcript' && <motion.p animate={{ opacity: [0.4, 1, 0.4] }} transition={{ repeat: Infinity, duration: 1.4 }} className="text-[12.5px] text-muted">Working…</motion.p>}
          </div>
        )}
      {running && isAgent(t) && !t.external && <MessageAgent base={base} sid={sid} t={t} />}
    </>
  );
}

/** No direct line to a subagent: the text goes to the main session as a prompt asking it to SendMessage. */
function MessageAgent({ base, sid, t }: { base: string; sid: string; t: Task }) {
  const [text, setText] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const send = async () => {
    const v = text.trim();
    if (!v || busy) return;
    const wire = agentMessage(t, v);
    setBusy(true); setNote('');
    const undo = addPending(wire);
    try { await relay(base).prompt(sid, wire); setText(''); setNote('Sent. It shows in the chat as your message.'); }
    catch (e) { undo(); setNote(`Couldn't send: ${(e as Error).message}`); }
    finally { setBusy(false); }
  };
  return (
    <div className="shrink-0 px-4 pt-2 pb-3">
      <div className="flex items-end gap-2">
        <textarea rows={1} value={text} onChange={(e) => setText(e.target.value)} placeholder="Message this agent…"
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); } }}
          className="max-h-28 min-h-10 flex-1 resize-none rounded-[20px] border border-line bg-surface px-3.5 py-2 text-[14px] text-ink outline-none placeholder:text-muted" />
        <motion.button {...press} onClick={send} disabled={!text.trim() || busy} aria-label="Send to agent"
          className="flex size-10 shrink-0 items-center justify-center rounded-full bg-rust text-white disabled:bg-sand disabled:text-muted"><Icon.Up /></motion.button>
      </div>
      <p className="mt-1.5 px-1 text-[12px] text-muted">{note || 'Delivered via the main session; queued if the session is busy.'}</p>
    </div>
  );
}

/** Monospace log that stays pinned to the bottom while you're there. */
function ShellOutput({ text, truncated }: { text: string; truncated: boolean }) {
  const ref = useRef<HTMLPreElement>(null);
  const stick = useRef(true);
  useLayoutEffect(() => { const el = ref.current; if (el && stick.current) el.scrollTop = el.scrollHeight; }, [text]);
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-1.5 px-4 pb-2">
      {truncated && <p className="px-1 text-[12px] text-muted">Showing last 200KB</p>}
      <pre ref={ref} onScroll={(e) => { const el = e.currentTarget; stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40; }}
        className="m-0 min-h-0 flex-1 overflow-auto rounded-[14px] bg-code shadow-[inset_0_0_0_1px_var(--color-code-line)] px-3 py-2.5 font-mono text-[11.5px] leading-normal break-words whitespace-pre-wrap text-code-ink">
        {text || '(no output yet)'}
      </pre>
    </div>
  );
}

type E = { role: 'user' | 'assistant' | 'tool' | 'result'; text: string; tool?: string };
function Entry({ e, first }: { e: E; first: boolean }) {
  const [open, setOpen] = useState(false);
  if (e.role === 'assistant') return <Markdown text={e.text} />;
  if (e.role === 'tool')
    return (
      <div className="flex min-w-0 items-baseline gap-2 rounded-[10px] bg-paper px-3 py-1.5 font-mono text-[11.5px]">
        <span className="shrink-0 font-semibold text-ink">{toolLabel(e.tool ?? 'Tool')}</span>
        <span className="min-w-0 truncate text-muted">{e.text}</span>
      </div>
    );
  // Results and later user turns fold away; the first user turn is the task prompt.
  const label = e.role === 'result' ? `Result · ${e.text.split('\n').length} lines` : first ? 'Task' : 'Note';
  return (
    <div className={cn('overflow-hidden rounded-[10px]', e.role === 'result' ? 'ml-3 border border-line-soft' : 'bg-sand/70')}>
      <button onClick={() => setOpen(!open)} aria-expanded={open} className="flex w-full items-center gap-1 px-3 py-1.5 text-left text-[11.5px] font-medium tracking-wide text-muted uppercase">
        {label}<motion.span animate={{ rotate: open ? 90 : 0 }} className="ml-auto scale-75"><Icon.Chevron /></motion.span>
      </button>
      {(open || (first && e.role === 'user')) && (
        <motion.pre initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={soft}
          className={cn('m-0 overflow-auto px-3 pb-2 font-mono text-[11.5px] leading-normal break-words whitespace-pre-wrap text-body', open ? 'max-h-80' : 'line-clamp-4')}>
          {e.text}
        </motion.pre>
      )}
    </div>
  );
}

/** Progress line under an Agent/Task or background Bash tool card. */
export function taskLine(t: Task, shell: boolean) {
  // Not in the background: it holds the turn, and what's sent meanwhile is read only once it ends.
  if (shell && !t.backgrounded && live(t)) return 'Claude is waiting for this to finish';
  if (shell) return `${t.backgrounded ? 'Background' : 'Command'} · ${live(t) ? 'running' : t.status === 'killed' ? 'stopped' : t.status === 'completed' ? 'done' : t.status}`;
  if (live(t)) return ['Running', t.toolUses !== undefined && `${t.toolUses} tool use${t.toolUses === 1 ? '' : 's'}`, t.lastTool && toolLabel(t.lastTool)].filter(Boolean).join(' · ');
  if (t.status === 'completed') return `Done${t.durationMs ? ` · ${secs(t.durationMs)}` : ''}`;
  return t.status === 'killed' ? 'Stopped' : 'Failed';
}
export const taskState = (t: Task) => (live(t) ? 'running' : t.status === 'completed' ? 'done' : 'error');

const asTask = (a: WfAgent): Task => ({ id: a.id, description: a.label, type: 'local_agent', subagentType: 'Workflow agent', backgrounded: true,
  status: a.status as Task['status'], summary: a.result, startSeq: 0, external: true });

/** Like Claude Code's /workflows: phases in order with their agents (live), then the result and the script. */
function WorkflowDetail({ base, sid, t, onBack, stop }: { base: string; sid: string; t: Task; onBack: () => void; stop: ReturnType<typeof useStop> }) {
  const [agentId, setAgentId] = useState<string | null>(null);
  const { data: w, error } = useQuery({
    queryKey: [base, 'workflow', sid, t.id], queryFn: () => relay(base).workflow(sid, t.id), retry: false,
    refetchInterval: (q) => (q.state.data ? live(q.state.data as unknown as Task) : live(t)) ? 2500 : false,
  });
  const running = w ? w.status === 'running' || w.status === 'pending' : live(t);
  const agent = agentId ? w?.phases.flatMap((p) => p.agents).find((a) => a.id === agentId) : undefined;
  if (agent) return <Detail base={base} sid={sid} t={asTask(agent)} onBack={() => setAgentId(null)} stop={stop} />;
  const all = w?.phases.flatMap((p) => p.agents) ?? [];
  const metaLine = w && [`${all.filter((a) => a.status === 'completed').length} of ${all.length} agents done`,
    w.durationMs !== undefined && secs(w.durationMs), w.tokens !== undefined && `${kTokens(w.tokens)} tokens`].filter(Boolean).join(' · ');
  return (
    <>
      <div className="-mt-2 flex items-center gap-2 px-4 pb-2">
        <button onClick={onBack} className="flex h-9 shrink-0 items-center gap-1 text-[13.5px] font-medium text-rust-ink"><Icon.Back />Tasks</button>
        <span className="flex-1" />
        {running && !t.external ? <StopButton onClick={() => stop.mutate(t.id)} busy={stop.isPending} /> : <StatusPill status={(w?.status ?? t.status) as Task['status']} />}
      </div>
      <div className="flex flex-col gap-0.5 px-5 pb-3">
        <span className="text-[15px] font-semibold">{w?.description || t.description}</span>
        <span className="text-[12px] text-muted">{[w?.name ?? 'Workflow', metaLine].filter(Boolean).join(' · ')}</span>
      </div>
      <div className="no-scrollbar flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-5 pb-4 [&>*]:shrink-0">
        {!w ? (error ? <p className="text-[13px] text-bad">Couldn't load this workflow: {error.message}</p>
          : <div className="flex flex-col gap-2"><Skeleton className="h-4 w-2/3" /><Skeleton className="h-4 w-11/12" /><Skeleton className="h-4 w-1/2" /></div>) : <>
          {w.external && running && <p className="text-[12.5px] text-muted">Running on the computer (terminal or desktop app). You can watch it here; stop it there.</p>}
          {w.phases.map((p, i) => (
            <div key={i} className="flex flex-col gap-1.5">
              <span className="text-[11px] font-semibold tracking-wider text-muted uppercase">
                Phase {i + 1} · {p.title}{p.agents.length > 0 && ` · ${p.agents.filter((a) => a.status === 'completed').length}/${p.agents.length}`}
              </span>
              <div className="rounded-2xl border border-line bg-surface">
                {!p.agents.length && <p className="p-3.5 text-[13px] text-muted">{running ? 'Not started yet' : 'No agents ran'}</p>}
                {p.agents.map((a) => (
                  <button key={a.id} onClick={() => { buzz(10); setAgentId(a.id); }}
                    className="flex min-h-13 w-full items-center gap-3 border-b border-line-soft px-3.5 py-2 text-left last:border-0">
                    <AgentDot status={a.status} />
                    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <span className="truncate text-[14px] font-medium text-ink">{a.label}</span>
                      <span className="truncate text-[12px] text-muted">{agentLine(a)}</span>
                    </span>
                  </button>
                ))}
              </div>
            </div>
          ))}
          {w.result && <div className="flex flex-col gap-1.5">
            <span className="text-[11px] font-semibold tracking-wider text-muted uppercase">Result</span>
            <pre className="max-h-90 overflow-auto rounded-[12px] bg-code px-3 py-2.5 font-mono text-[12px] whitespace-pre-wrap text-code-ink">{w.result}</pre>
          </div>}
          {w.script && <details>
            <summary className="cursor-pointer text-[13px] font-medium text-body">Script</summary>
            <pre className="mt-1.5 max-h-100 overflow-auto rounded-[12px] bg-code px-3 py-2.5 font-mono text-[11.5px] whitespace-pre text-code-ink">{w.script}</pre>
          </details>}
          {!running && w.status !== 'completed' && w.runId && w.scriptPath && <ResumeWorkflow base={base} sid={sid} w={w} />}
        </>}
      </div>
    </>
  );
}

const agentLine = (a: WfAgent) => a.status === 'running' ? [a.lastTool, a.activity].filter(Boolean).join(' · ') || 'Working…'
  : a.status === 'completed' ? a.result?.split('\n').find((l) => l.trim()) ?? 'Done'
  : ({ pending: 'Queued', skipped: 'Skipped', killed: 'Stopped' } as Record<string, string>)[a.status] ?? 'Failed';

function AgentDot({ status }: { status: string }) {
  return (
    <span className="flex size-5 shrink-0 items-center justify-center">
      {status === 'running' ? <motion.span className="size-3.5 rounded-full border-2 border-rust border-t-transparent" animate={{ rotate: 360 }} transition={{ repeat: Infinity, duration: 0.9, ease: 'linear' }} />
        : status === 'completed' ? <span className="text-ok"><Icon.Check /></span>
        : status === 'pending' ? <span className="size-2 rounded-full bg-line" />
        : <span className="size-2 rounded-full bg-bad" />}
    </span>
  );
}

function ResumeWorkflow({ base, sid, w }: { base: string; sid: string; w: Workflow }) {
  const [note, setNote] = useState('');
  const m = useMutation({
    mutationFn: () => relay(base).resumeWorkflow(sid, w.id),
    onSuccess: () => setNote('Resuming. Finished agents are reused; the rest run again.'),
    onError: (e: Error) => setNote(`Couldn't resume: ${e.message}`),
  });
  return (
    <div className="flex flex-col items-start gap-1.5">
      <motion.button {...press} onClick={() => m.mutate()} disabled={m.isPending}
        className="h-10 rounded-full bg-rust px-4 text-[13.5px] font-medium text-white disabled:opacity-60">{m.isPending ? 'Resuming…' : 'Resume workflow'}</motion.button>
      <p className="px-1 text-[12px] text-muted">{note || 'Runs it again from where it stopped, in this session.'}</p>
    </div>
  );
}
