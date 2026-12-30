import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { FileRow } from '@/components/files';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { useVirtualizer } from '@tanstack/react-virtual';
import { AnimatePresence, motion } from 'motion/react';
import { relay, fileUrl, useHome, useModels, useCommands, modelLabel, modeLabel, effortLabel, speedLabel, windowLabel, modesOf, agentName, WINDOWS, type Agent, type Loop, type Model, type Session, type Settings, type Task, bridgeWhere } from '@/api';
import { Options, PickerRow, RenameForm, SlashPicker, slashQuery, insertCommand, MentionPicker, useMentions, withChips } from '@/components/pickers';
import { ApprovalCard, ToolInput, toolLabel, summary, type Approval } from '@/components/approval';
import { Markdown, MdImages } from '@/components/markdown';
import { ChecksCard, type Checks } from '@/components/ship';
import { CallFiles, ChangesCard, ChangesSheet, PreviewSheet, useSecondOpinion, type CallChanges, type Changes } from '@/components/changes';
import { ContextView, ContextReportCard, parseContextReport, type ContextReport } from '@/components/context';
import { TasksChip, TasksSheet, AgentsPill, runningAgents, useTasks, taskLine, taskState } from '@/components/tasks';
import { effortOptions, speedOptions } from '@/screens/NewSession';
import { RunningRing } from '@/screens/Home';
import { CodeBox } from '@/screens/Machines';
import { useMachine, type Machine } from '@/machines';
import { useAttachments, AttachButton, Thumbs, ImageGrid, uploadUrl } from '@/components/images';
import { useChat, openSession, closeSession, addPending, arrived, loadOlder, loadAll, type RelayEvent } from '@/store';
import { SearchBar } from '@/components/search';
import { Button } from '@/components/ui/button';
import { cn, tilde } from '@/lib/utils';
import { press, spring, soft, Skeleton, Sheet, buzz } from '@/motion';
import * as Icon from '@/icons';

type Tool = { k: 'tool'; id: string; name: string; input: any; result?: { text: string; error: boolean; images?: string[] }; changes?: CallChanges };
type Child = { k: 'child'; id: string; title: string; status: 'running' | 'idle' | 'error'; summary?: string };
type Step = { content: string; status: string; id?: string };
type Next = { k: 'next'; recap: string; ask: string; actions: string[]; open: boolean };
// open: nothing said since, so it can still be scheduled. set: what became of it (relay_limit_set).
type Limit = { k: 'limit'; seq: number; resetsAt: number; open: boolean; set?: { state: 'scheduled' | 'cancelled' | 'sent'; at?: number; again?: boolean } };
type Sent = { path: string; name: string; size: number };
type Item = { k: 'user'; text: string; images?: string[]; files?: Sent[]; seq?: number; queued?: boolean; cancelled?: boolean; sent?: boolean } | { k: 'text'; text: string } | { k: 'thinking'; text: string } | Tool | { k: 'note'; text: string; bad?: boolean; mono?: boolean } | { k: 'context'; report: ContextReport }
  | Child | { k: 'report'; title: string; text: string } | Approval | { k: 'file'; path: string; name: string; size: number } | Changes | Checks | Next | Limit;

// Task lists: the desktop app's update_plan, the CLI's TaskCreate/TaskUpdate, the SDK's TodoWrite. The server keeps the
// list (relay_plan events); it's pinned above the composer (PlanBar), not drawn as tool rows.
const PLAN_TOOLS = /^(mcp__ccd_turn__update_plan|TodoWrite|TaskCreate|TaskUpdate)$/;
const WRAP_UP = 'mcp__ccd_turn__wrap_up';
// wrap_up buttons that are desktop-app actions carry no label; these read as a reply. archive/new_session have no chat meaning.
const APP_ACTIONS: Record<string, string> = { commit: 'Commit', create_pr: 'Create a PR', merge: 'Merge', fix_ci: 'Fix CI', address_comments: 'Address the comments', resolve_conflicts: 'Resolve the conflicts', verify: 'Verify' };

const blockText = (c: any): string =>
  typeof c === 'string' ? c : Array.isArray(c) ? c.filter((b) => !(b.type === 'image' && b.file)).map((b) => (b.type === 'text' ? b.text : `[${b.type}]`)).join('\n') : JSON.stringify(c);

/** "Switched to Sonnet 5.5 · effort high" */
const settingsNote = (d: Settings, models: Model[]) => {
  const parts = [
    d.model !== undefined && `Switched to ${modelLabel(models, d.model)}`,
    d.effort !== undefined && `effort ${d.effort ?? 'default'}`,
    d.speed !== undefined && `${speedLabel(d.speed).toLowerCase()} speed`,
    d.permission_mode !== undefined && `${modeLabel(d.permission_mode)} mode`,
    d.compact_window !== undefined && `auto-compact ${windowLabel(d.compact_window)}`,
  ].filter(Boolean).join(' · ');
  return parts[0].toUpperCase() + parts.slice(1);
};
// The server's wrapper around a child's final message, delivered to the parent as a from=child prompt.
const REPORT = /^\[Sub-session "(.*)" \([\w-]+\) [^\]]*\]\s*/;
const LOCAL_OUT = /<local-command-(stdout|stderr)>([\s\S]*?)<\/local-command-\1>/;

function toItems(events: RelayEvent[], models: Model[], base: string): Item[] {
  const items: Item[] = [];
  const tools = new Map<string, Tool>();
  const children = new Map<string, Child>();
  const approvals = new Map<string, Approval>();
  const changes = new Map<number, Changes>();
  let limit: Limit | null = null;
  const checks = new Map<number, Checks>();
  let next: Next | null = null; // shown at the end of its turn, like the desktop app's box
  const flush = () => { if (next) items.push(next); next = null; };
  // A prompt waiting on the computer (sent mid-turn, or held by a Stop there: relay_queued) is drawn last, marked, until it
  // runs (relay_unqueued), then where it ran. One the computer turned down, or long since overtaken by another prompt,
  // stays where it was sent; one taken back is marked so.
  const unqueued = new Map(events.filter((e) => e.type === 'relay_unqueued')
    .map((e) => [e.data.seq as number, e.data.cancelled ? 'cancelled' : e.data.dropped ? 'dropped' : 'ran']));
  const requeued = new Set(events.filter((e) => e.type === 'relay_queued').map((e) => e.data.seq as number));
  const delivered = new Set(events.filter((e) => e.type === 'relay_delivered').map((e) => e.data.seq as number)); // out of reach
  const isQueued = (e: RelayEvent) => e.type === 'relay_prompt' && (!!e.data.queued || requeued.has(e.seq));
  const prompts = new Map(events.filter((e) => e.type === 'relay_prompt').map((e) => [e.seq, e]));
  const waiting: Item[] = [];
  const user = (e: RelayEvent, mark?: { queued?: boolean; cancelled?: boolean; sent?: boolean }): Item => ({ k: 'user', seq: e.seq, text: e.data.text, images: e.data.images?.map((i: { id: string; media_type: string }) => uploadUrl(base, i)), files: e.data.files, ...mark });
  for (const [n, e] of events.entries()) {
    const { type, data, seq } = e;
    if (limit && ((type === 'relay_prompt' && data.from !== 'child') || type === 'relay_rewind' || type === 'relay_limit')) limit.open = false;
    const ran = type === 'relay_unqueued' && unqueued.get(data.seq) === 'ran' ? prompts.get(data.seq) : undefined;
    const how = unqueued.get(seq);
    if (isQueued(e) && how !== 'dropped' && how !== 'cancelled') {
      if (how === 'ran') continue; // drawn where it ran
      // Overtaken: the computer has it and something said since ran ahead. One still waiting here stays marked (and
      // cancellable) whatever is typed on the computer meanwhile.
      if (!delivered.has(seq) || !events.slice(n + 1).some((x) => x.type === 'relay_prompt' && !isQueued(x))) { waiting.push(user(e, { queued: true, sent: delivered.has(seq) })); continue; }
    }
    if (type === 'relay_prompt' || ran) { if (next) next.open = false; flush(); }
    if (ran) items.push(user(ran));
    if (type === 'relay_prompt' && data.from === 'child') {
      const m = data.text.match(REPORT);
      items.push({ k: 'report', title: m?.[1] ?? 'sub-session', text: m ? data.text.slice(m[0].length) : data.text });
    } else if (type === 'relay_prompt') items.push(user(e, how === 'cancelled' ? { cancelled: true } : undefined));
    else if (type === 'relay_held') items.push({ k: 'note', text: data.detached ? DETACHED : `Stopped in the ${data.surface === 'desktop' ? 'desktop app' : 'terminal'} on your computer. Claude Code there takes no prompts from your phone until someone types in that session; yours wait here.` });
    else if (type === 'relay_limit') items.push(limit = { k: 'limit', seq, resetsAt: data.resetsAt, open: true });
    else if (type === 'relay_limit_set') { const l = items.find((x): x is Limit => x.k === 'limit' && x.seq === data.seq); if (l) l.set = data; }
    else if (type === 'relay_takeover') items.push({ k: 'note', text: 'Taken over from your computer: Claude runs it here now' });
    else if (type === 'relay_rewind') items.push({ k: 'note', text: `Rewound${data.on === 'computer' ? ' on your computer' : ''}${data.files ? ` · ${data.files.length} file${data.files.length === 1 ? '' : 's'} restored` : ''}` });
    else if (type === 'relay_child') {
      // One card per child, kept where it first appeared; later events update it in place.
      const c = children.get(data.id);
      if (c) Object.assign(c, { title: data.title, status: data.status }, data.summary !== undefined && { summary: data.summary });
      else { const n: Child = { k: 'child', ...data }; children.set(data.id, n); items.push(n); }
    }
    else if (type === 'relay_changes') { const c: Changes = { k: 'changes', seq, ...data }; changes.set(seq, c); items.push(c); }
    else if (type === 'relay_changes_done') { const c = changes.get(data.seq); if (c) c.done = data; }
    else if (type === 'relay_checks') { const c: Checks = { k: 'checks', seq, ...data }; checks.set(seq, c); items.push(c); }
    else if (type === 'relay_checks_sent') { const c = checks.get(data.seq); if (c) c.sent = true; }
    else if (type === 'relay_tool_changes') { const t = tools.get(data.id); if (t) t.changes = data; }
    else if (type === 'relay_file') items.push({ k: 'file', path: data.path, name: data.name, size: data.size ?? 0 });
    else if (type === 'relay_approval') { const a: Approval = { k: 'approval', ...data }; approvals.set(data.id, a); items.push(a); }
    else if (type === 'relay_approval_result') { const a = approvals.get(data.id); if (a) a.result = data; }
    else if (type === 'relay_partial_text') items.push({ k: 'text', text: data.text });
    else if (type === 'assistant' && !data.parent_tool_use_id) {
      for (const b of data.message.content) {
        const report = b.type === 'text' && data.message.model === '<synthetic>' ? parseContextReport(b.text) : null;
        if (report) items.push({ k: 'context', report });
        else if (b.type === 'text' && b.text.trim()) items.push({ k: 'text', text: b.text });
        else if (b.type === 'thinking' && b.thinking?.trim()) items.push({ k: 'thinking', text: b.thinking });
        else if (b.type === 'tool_use' && b.name === 'mcp__relay__send_file') { /* shown by the relay_file card */ }
        else if (b.type === 'tool_use' && /^Task(List|Get)$/.test(b.name)) { /* reads the list; nothing to draw */ }
        else if (b.type === 'tool_use' && PLAN_TOOLS.test(b.name)) { /* pinned PlanBar */ }
        else if (b.type === 'tool_use' && b.name === WRAP_UP) {
          const actions = (b.input?.actions ?? []).map((a: any) => (a.action ? APP_ACTIONS[a.action] : a.label)).filter(Boolean);
          if (b.input?.ask) next = { k: 'next', recap: String(b.input.recap ?? ''), ask: String(b.input.ask), actions, open: true };
        }
        else if (b.type === 'tool_use') { const t: Tool = { k: 'tool', id: b.id, name: b.name, input: b.input }; tools.set(b.id, t); items.push(t); }
      }
    } else if (type === 'user' && typeof data.message?.content === 'string') {
      const m = data.message.content.match(LOCAL_OUT);
      if (m && m[2].trim() && !m[2].trim().startsWith('Compacted')) items.push({ k: 'note', text: m[2].trim(), mono: true, bad: m[1] === 'stderr' });
    } else if (type === 'relay_compact') {
      if (data.state === 'success') items.push({ k: 'note', text: 'Conversation compacted · earlier messages summarized' });
      else if (data.state === 'failed') items.push({ k: 'note', text: `Couldn't compact: ${data.error ?? 'unknown error'}`, bad: true });
    } else if (type === 'relay_settings') {
      if (Object.keys(data).length) items.push({ k: 'note', text: settingsNote(data, models) });
    } else if (type === 'user' && Array.isArray(data.message?.content)) {
      for (const b of data.message.content) {
        const t = b.type === 'tool_result' && tools.get(b.tool_use_id);
        if (t) t.result = { text: blockText(b.content), error: !!b.is_error,
          images: Array.isArray(b.content) ? b.content.filter((c: any) => c.type === 'image' && c.file).map((c: any) => `${base}/api/uploads/${c.file}`) : [] };
      }
    } else if (type === 'result' && data.subtype !== 'success') items.push({ k: 'note', text: data.subtype === 'error_during_execution' ? 'Stopped' : `Ended: ${data.subtype}` });
    else if (type === 'result' && data.is_error) items.push({ k: 'note', text: data.result || 'Error', bad: true });
    else if (type === 'relay_error') items.push({ k: 'note', text: data.message, bad: true });
  }
  flush();
  items.push(...waiting);
  // A question or plan lives in its approval card; its tool card would just repeat it.
  const asked = new Set([...approvals.values()].filter((a) => /^(AskUserQuestion|ExitPlanMode)$/.test(a.tool)).map((a) => a.toolUseId));
  return items.filter((it) => it.k !== 'tool' || !asked.has(it.id));
}

/** What find-in-chat matches: the words a person reads in the row. */
const findText = (it: Item): string | undefined =>
  it.k === 'user' || it.k === 'text' || it.k === 'note' ? it.text : it.k === 'report' ? `${it.title}\n${it.text}`
    : it.k === 'next' ? `${it.recap}\n${it.ask}`
    : it.k === 'file' ? it.name : it.k === 'child' ? `${it.title}\n${it.summary ?? ''}` : it.k === 'tool' ? `${it.name} ${typeof it.input === 'object' ? Object.values(it.input ?? {}).filter((x) => typeof x === 'string').join(' ') : ''}` : undefined;

// Items already shown once don't replay their entrance when the virtualizer remounts them.
const seen = new Set<string>();

export default function Chat({ mid, id }: { mid?: string; id: string }) {
  const m = useMachine(mid);
  if (!m) return (
    <div className="flex h-full flex-col items-center justify-center gap-3 p-8 text-center">
      <p className="text-[14px] text-muted">This session is on a machine that isn't in your list.</p>
      <a href="#/machines" className="font-medium text-rust-ink">Manage machines</a>
    </div>
  );
  return <ChatView m={m} id={id} />;
}

function ChatView({ m, id }: { m: Machine; id: string }) {
  const base = m.url;
  const home = useHome(base);
  const qc = useQueryClient();
  const { data: session, dataUpdatedAt } = useQuery({ queryKey: [base, 'session', id], queryFn: () => relay(base).session(id), refetchInterval: 10_000 });
  const { data: parent } = useQuery({ queryKey: [base, 'session', session?.parent_id], queryFn: () => relay(base).session(session!.parent_id!), enabled: !!session?.parent_id });
  const { events, streaming, output, pending, connected, connects, caughtUp, sessionId, older, head } = useChat();
  const mine = sessionId === `${base}|${id}`;
  const models = useModels(base, session?.agent);
  const items = useMemo(() => (mine ? toItems(events, models, base) : []), [events, mine, models, base]);
  const [settings, setSettings] = useState(false);
  const [tool, setTool] = useState<'changes' | 'preview' | null>(null);
  const [rewinding, setRewinding] = useState<{ seq: number; text: string } | null>(null);
  const [rewindList, setRewindList] = useState(false); // /rewind: pick the prompt from a list, no scrolling back
  const lastStatus = mine ? [...events].reverse().find((e) => e.type === 'relay_status')?.data.status : undefined;
  const running = (lastStatus ?? session?.status) === 'running';
  const loops = useMemo(() => (mine ? (events.findLast((e) => e.type === 'relay_loops')?.data.loops as Loop[] | undefined) ?? session?.loops ?? [] : []), [events, mine, session?.loops]);
  const plan = useMemo(() => (mine ? livePlan(events, session?.plan) : null), [events, mine, session?.plan]);
  const compacting = running && mine && [...events].reverse().find((e) => e.type === 'relay_compact')?.data.state === 'running';
  // Suggested next prompt: the latest one, until the user sends something.
  const last = mine ? [...events].reverse().find((e) => e.type === 'prompt_suggestion' || e.type === 'relay_prompt') : undefined;
  const suggestion = last?.type === 'prompt_suggestion' ? String(last.data.suggestion ?? '').trim() : '';

  useEffect(() => { openSession(base, id); return closeSession; }, [base, id]);

  // Task lifecycle events refresh the task list (debounced); they never render as rows.
  const tasks = useTasks(base, id);
  const [tasksOpen, setTasksOpen] = useState(false);
  const [taskId, setTaskId] = useState<string | null>(null);
  const openTask = (tid: string) => { buzz(10); setTaskId(tid); setTasksOpen(true); };
  const nTaskEvents = useMemo(() => events.filter((e) => e.type === 'system' && String(e.data?.subtype).startsWith('task_')).length, [events]);
  useEffect(() => {
    if (!mine) return;
    const t = setTimeout(() => qc.invalidateQueries({ queryKey: [base, 'tasks', id] }), 300);
    return () => clearTimeout(t);
  }, [nTaskEvents, connects, mine]);
  const agents = runningAgents(tasks);
  const byToolUse = useMemo(() => new Map(tasks.filter((t) => t.toolUseId).map((t) => [t.toolUseId!, t])), [tasks]);

  // Pending = no result yet and the server still holds it (or it arrived after our last look at `waiting`).
  const waiting = Array.isArray(session?.waiting) ? session.waiting : [];
  const isPending = (aid: string) => !session || waiting.includes(aid) || (arrived.get(aid) ?? 0) > dataUpdatedAt;
  const nApprovals = items.filter((it) => it.k === 'approval').length;
  // The session itself (the Stop-hold banner, running or not) changed: fetched again, not at the next 10 s look.
  const nSessionEvents = events.filter((e) => e.type === 'relay_held' || e.type === 'relay_takeover' || e.type === 'relay_status').length;
  useEffect(() => { if (mine) qc.invalidateQueries({ queryKey: [base, 'session', id] }); }, [nApprovals, connects, nSessionEvents]);
  const firstPending = items.findIndex((it) => it.k === 'approval' && !it.result && isPending(it.id));
  useEffect(() => { if (caughtUp && pinnedRef.current) toBottom(true); }, [items.length, streaming.length, output, pending.length, running, firstPending]);

  const scroller = useRef<HTMLDivElement>(null);
  const [pinned, setPinned] = useState(true);
  const pinnedRef = useRef(true);
  // Older history prepends rows; `shift` counts them so row keys (and `seen`) stay stable and the view holds still.
  const prepend = useRef({ head: 0, len: 0, shift: 0, total: 0 });
  const pp = prepend.current;
  if (head < pp.head) Object.assign(pp, { head: 0, shift: 0 }); // another session opened
  if (head !== pp.head) { pp.shift += items.length - pp.len; pp.head = head; }
  pp.len = items.length;
  const shift = pp.shift;
  const v = useVirtualizer({ count: items.length, getScrollElement: () => scroller.current, estimateSize: () => 72, overscan: 8, gap: 14, getItemKey: (i) => i - shift });
  useLayoutEffect(() => {
    const el = scroller.current, total = v.getTotalSize();
    if (el && pp.total && shift) el.scrollTop += total - pp.total;
    pp.total = total;
  }, [shift]);
  useLayoutEffect(() => { pp.total = v.getTotalSize(); });
  // Near the top (or too short to scroll) with more on the server: fetch the next older page.
  const nearTop = () => { const el = scroller.current; return !!el && caughtUp && mine && older > 0 && el.scrollTop < 600; };
  useEffect(() => { if (nearTop()) loadOlder(); }, [items.length, older, caughtUp]);

  const toBottom = (smooth: boolean) => {
    const el = scroller.current;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: smooth ? 'smooth' : 'instant' });
  };
  // First paint after catch-up: land at the bottom (twice: virtual rows measure after the first pass).
  useLayoutEffect(() => {
    if (!caughtUp || !mine) return;
    toBottom(false);
    requestAnimationFrame(() => requestAnimationFrame(() => toBottom(false)));
  }, [caughtUp, mine]);


  // The waiting card's buttons are on screen already: the pill would only take their room.
  const [waitingSeen, setWaitingSeen] = useState(false);
  const look = () => {
    const el = scroller.current, card = el?.querySelector(`[data-index="${firstPending}"]`);
    setWaitingSeen(!!card && card.getBoundingClientRect().bottom <= el!.getBoundingClientRect().bottom + 1);
  };
  // A bar above the composer came, went or grew: stay at the end.
  const resized = useRef(() => {});
  resized.current = () => { if (pinnedRef.current) toBottom(false); look(); };
  useEffect(() => { const o = new ResizeObserver(() => resized.current()); o.observe(scroller.current!); return () => o.disconnect(); }, []);
  useEffect(look, [firstPending, items.length, caughtUp]);

  // Find in chat: loads the whole history once, then steps through rows whose text contains the query.
  const [finding, setFinding] = useState(false);
  const [findQ, setFindQ] = useState('');
  const [findAt, setFindAt] = useState(0);
  const [findReady, setFindReady] = useState(false);
  // After catch-up: before it `older` isn't known yet, so loadAll would think there's nothing to fetch.
  useEffect(() => { if (finding && !findReady && caughtUp && mine) loadAll().then((ok) => { if (!ok) toast.error("Couldn't load the whole chat"); setFindReady(true); }); }, [finding, caughtUp, mine]);
  const fq = findQ.trim().toLowerCase();
  const found = useMemo(() => (fq ? items.flatMap((it, i) => (findText(it)?.toLowerCase().includes(fq) ? [i] : [])) : []), [items, fq]);
  useEffect(() => setFindAt(Math.max(0, found.length - 1)), [fq, findReady]); // newest match first
  const foundRow = finding ? found[findAt] : undefined;
  useEffect(() => { if (foundRow !== undefined) { pinnedRef.current = false; setPinned(false); v.scrollToIndex(foundRow, { align: 'center' }); } }, [foundRow]);
  // Mark the words themselves in the current row (CSS Custom Highlight API; older browsers keep just the row tint).
  useEffect(() => {
    const hl = (globalThis as any).CSS?.highlights;
    if (!hl) return;
    hl.delete('find');
    if (foundRow === undefined || !fq) return;
    const t = setTimeout(() => {
      const el = scroller.current?.querySelector(`[data-index="${foundRow}"]`);
      if (!el) return;
      const ranges: Range[] = [];
      const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      for (let n = walk.nextNode(); n; n = walk.nextNode()) {
        const low = n.textContent!.toLowerCase();
        for (let i = low.indexOf(fq); i >= 0; i = low.indexOf(fq, i + fq.length)) {
          const r = new Range(); r.setStart(n, i); r.setEnd(n, i + fq.length); ranges.push(r);
        }
      }
      hl.set('find', new (globalThis as any).Highlight(...ranges));
    }, 350); // after the scroll renders the row
    return () => { clearTimeout(t); hl.delete('find'); };
  }, [foundRow, fq, items]);
  const step = (d: number) => found.length && setFindAt((findAt + d + found.length) % found.length);
  const closeFind = () => { setFinding(false); setFindQ(''); };

  const onScroll = () => {
    const el = scroller.current!;
    if (nearTop()) loadOlder();
    const p = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
    pinnedRef.current = p;
    if (p !== pinned) setPinned(p);
    look();
  };

  return (
    <div className="relative flex h-full flex-col">
      <header className="z-10 flex items-center gap-1 border-b border-sand bg-ivory px-2 pt-3 pb-2" style={{ paddingTop: 'max(12px, env(safe-area-inset-top))' }}>
        {finding ? (
          <SearchBar value={findQ} onChange={setFindQ} placeholder="Find in chat" onClose={closeFind} onEnter={(shift) => step(shift ? 1 : -1)}>
            {fq && <span className="px-1.5 text-xs text-muted tabular-nums">{!findReady ? '…' : found.length ? `${findAt + 1}/${found.length}` : '0'}</span>}
            <button onClick={() => step(-1)} disabled={!found.length} aria-label="Older match" className="flex size-8 items-center justify-center rounded-full text-ink disabled:text-line"><Icon.CaretUp /></button>
            <button onClick={() => step(1)} disabled={!found.length} aria-label="Newer match" className="flex size-8 items-center justify-center rounded-full text-ink disabled:text-line"><Icon.CaretDown /></button>
          </SearchBar>
        ) : <>
        <motion.a href="#/" aria-label="Back to sessions" {...press} className="flex size-11 shrink-0 items-center justify-center text-ink"><Icon.Back /></motion.a>
        <div className="flex min-w-0 flex-1 flex-col">
        <AnimatePresence initial={false}>
          {session?.parent_id && (
            <motion.a key="up" href={`#/m/${m.id}/s/${session.parent_id}`} {...press} initial={{ opacity: 0, y: -4 }} animate={{ opacity: 1, y: 0 }}
              className="-mt-1 flex max-w-full items-center gap-1 self-start py-0.5 pr-2 text-[12px] font-medium text-rust-ink">
              <span aria-hidden>↑</span><span className="truncate">{parent?.title ?? 'Parent session'}</span>
            </motion.a>
          )}
        </AnimatePresence>
        <motion.button {...press} onClick={() => { buzz(10); setSettings(true); }} disabled={!session} aria-label="Session settings"
          className="flex min-w-0 flex-col pr-2 text-left">
          <motion.span layoutId={`title-${m.id}-${id}`} className="w-full truncate text-[15px] font-semibold">{session?.title ?? ' '}</motion.span>
          <span className="flex w-full items-center gap-1.5 text-xs text-muted">
            <ConnDot connected={connected} connects={connects} />
            {session?.bridge && <BridgeTag b={session.bridge} who={agentName(session.agent)} />}
            <span className="truncate">{session ? `${tilde(session.cwd, home)} · ${modelLabel(models, session.model)}${session.effort ? ` ${session.effort}` : ''}${session.speed ? ` ${speedLabel(session.speed).toLowerCase()}` : ''} · ${modeLabel(session.permission_mode)}` : ''}</span>
            {session && <span className="shrink-0 rotate-90 scale-75"><Icon.Chevron /></span>}
          </span>
        </motion.button>
        </div>
        <AnimatePresence>{tasks.length > 0 && <TasksChip key="tasks" tasks={tasks} onClick={() => { setTaskId(null); setTasksOpen(true); }} />}</AnimatePresence>
        <motion.button {...press} onClick={() => setFinding(true)} aria-label="Find in chat" className="flex size-10 shrink-0 items-center justify-center text-ink"><Icon.Search /></motion.button>
        </>}
      </header>

      <div ref={scroller} onScroll={onScroll} className="no-scrollbar flex-1 overflow-y-auto overscroll-y-contain px-4 pt-4 pb-6">
        {!caughtUp && !items.length && <ChatSkeleton />}
        <div className="relative w-full" style={{ height: v.getTotalSize() }}>
          {v.getVirtualItems().map((row) => {
            const key = `${base}|${id}:${row.index - shift}`;
            const fresh = caughtUp && !seen.has(key);
            seen.add(key);
            return (
              <div key={row.key} data-index={row.index} ref={v.measureElement} className={cn('absolute inset-x-0 top-0 flex flex-col rounded-[14px] transition-colors duration-300', row.index === foundRow && 'bg-rust-tint')} style={{ transform: `translateY(${row.start}px)` }}>
                <ItemView it={items[row.index]} fresh={fresh} mid={m.id} approval={{ base, sid: id, who: agentName(session?.agent), home, isPending, cwd: session?.cwd, title: session?.title, rewind: (seq, text) => setRewinding({ seq, text }), later: !!session?.bridge?.running && !!session.bridge.lacks?.includes('midturn') }} tasks={byToolUse} openTask={openTask} />
              </div>
            );
          })}
        </div>
        <div className="flex flex-col gap-3.5 pt-3.5 empty:pt-0">
          <AnimatePresence>
            {pending.map((p) => (
              <motion.div key={p.id} layout initial={{ opacity: 0, y: 16, scale: 0.96 }} animate={{ opacity: 0.75, y: 0, scale: 1 }} exit={{ opacity: 0 }}
                className={BUBBLE}><BubbleBody text={p.text} images={p.images} mid={m.id} /></motion.div>
            ))}
          </AnimatePresence>
          {streaming.length > 0 && <Streaming chunks={streaming} />}
          <AnimatePresence>{running && <Working key="w" label={compacting ? 'Compacting conversation' : 'Working'} />}</AnimatePresence>
        </div>
      </div>

      <AnimatePresence>
        {!pinned && firstPending < 0 && !finding && (
          <motion.button key="jump" {...press} style={{ bottom: 96 + (plan ? 88 : 0) + (loops.length && Math.min(loops.length * 51, 178) + 6) }} onClick={() => { pinnedRef.current = true; setPinned(true); toBottom(true); }}
            initial={{ opacity: 0, y: 16, scale: 0.9 }} animate={{ opacity: 1, y: 0, scale: 1 }} exit={{ opacity: 0, y: 16, scale: 0.9 }}
            className={cn('absolute left-1/2 z-10 -ml-[70px] flex h-10 w-[140px] items-center justify-center gap-1.5 rounded-full bg-ink text-[13px] font-medium text-ivory shadow-[0_6px_20px_rgb(var(--shadow-color)/.2)]')}>
            <span className="rotate-180"><Icon.Up /></span>Jump to latest
          </motion.button>
        )}
      </AnimatePresence>

      <AnimatePresence>
        {firstPending >= 0 && !waitingSeen && (
          <motion.button key="needs" {...press} onClick={() => { buzz(10); v.scrollToIndex(firstPending, { align: 'center' }); }}
            initial={{ opacity: 0, y: 12, scale: 0.9 }} animate={{ opacity: 1, y: 0, scale: 1 }} exit={{ opacity: 0, y: 12, scale: 0.9 }}
            className="z-10 mx-auto mb-1 flex h-10 items-center gap-2 rounded-full border border-amber-line bg-amber-tint px-4 text-[13px] font-semibold text-amber shadow-[0_6px_20px_rgba(138,75,18,.15)]">
            <motion.span className="size-2 rounded-full bg-amber-dot" animate={{ scale: [1, 1.4, 1] }} transition={{ repeat: Infinity, duration: 1.2 }} />
            {agentName(session?.agent)} needs your approval
          </motion.button>
        )}
      </AnimatePresence>
      <AnimatePresence>
        {agents.length > 0 && <AgentsPill key="agents" agents={agents} onClick={() => { setTaskId(agents.length === 1 ? agents[0].id : null); setTasksOpen(true); }} />}
      </AnimatePresence>
      {loops.length > 0 && <LoopBar loops={loops} base={base} sid={id} />}
      {plan && <PlanBar steps={plan} />}
      {session?.open_in && <p className="mx-4 mb-1 rounded-2xl border border-line bg-surface px-3.5 py-2.5 text-[13px] text-amber">
        This chat is also open in the {session.open_in} on your computer. It won't see messages sent from here, so close it there first{session.open_in === 'desktop app' ? ' (quit the app, then reopen it to continue there).' : '.'}</p>}
      {session?.bridge?.detached && !session.bridge.running ? <HeldBanner base={base} id={id} where={bridgeWhere(session.bridge)} text={DETACHED} />
        : session?.bridge?.held ? <HeldBanner base={base} id={id} where={bridgeWhere(session.bridge)} />
        : session?.bridge?.offline && !session.bridge.running ? <HeldBanner base={base} id={id} where={bridgeWhere(session.bridge)}
          text={`Open in ${bridgeWhere(session.bridge)} on your computer, which isn't answering right now. What you send waits for it, or take it over here.`} />
        : session?.bridge?.oldMod && <HeldBanner base={base} id={id} where={bridgeWhere(session.bridge)} canTake={!session.bridge.running}
          text="Running an older Relay mod. Restart this session on the computer, or use Take over, to get the new one." />}
      <Composer key={id} base={base} id={id} cwd={session?.cwd} agent={session?.agent} home={home} running={running} suggestion={suggestion} onRewindList={() => setRewindList(true)}>
        {session && <ModeStrip base={base} session={session} onModes={() => setSettings(true)} />}
      </Composer>
      <RewindSheet base={base} id={id} at={rewinding} running={running} codex={session?.agent === 'codex'} onClose={() => setRewinding(null)}
        lacking={session?.bridge?.lacks?.includes('rewind') ? bridgeWhere(session.bridge) : undefined} />
      <PromptsSheet base={base} id={id} open={rewindList} onClose={() => setRewindList(false)} onPick={(p) => { setRewindList(false); setRewinding(p); }} />
      <TasksSheet base={base} sid={id} tasks={tasks} open={tasksOpen} onOpenChange={setTasksOpen} taskId={taskId} setTaskId={setTaskId} />
      {session && <SettingsSheet base={base} open={settings} onOpenChange={setSettings} session={session} onTool={(t) => { setSettings(false); setTool(t); }} />}
      {session && <ChangesSheet base={base} session={session} open={tool === 'changes'} onOpenChange={(o) => !o && setTool(null)} />}
      <PreviewSheet base={base} open={tool === 'preview'} onOpenChange={(o) => !o && setTool(null)} />
    </div>
  );
}

/** Open on the computer: what you send runs there. Amber while its Claude Code isn't answering (asleep): it waits. */
function BridgeTag({ b, who }: { b: NonNullable<Session['bridge']>; who: string }) {
  const where = b.surface === 'desktop' ? 'Desktop' : b.surface === 'vscode' ? 'VS Code' : 'Terminal';
  return (
    <span title={b.offline ? `Open in ${bridgeWhere(b)}, which isn't answering right now. What you send waits and runs there when it's back.`
      : b.by === 'computer' ? `${who} in ${bridgeWhere(b)} is working on a prompt typed on your computer. What you send now waits for it, or joins it.`
      : `Live in ${bridgeWhere(b)} on your computer: what you send runs there.${b.away ? ' Away: its approvals come here.' : ''}`}
      className={cn('shrink-0 rounded-full px-1.5 py-px text-[10.5px] font-semibold', b.offline ? 'bg-amber-tint text-amber' : 'bg-ok-tint text-ok')}>
      {b.offline ? 'Waiting' : b.by === 'computer' ? 'Busy' : 'Live'} · {where}
    </span>
  );
}

function ConnDot({ connected, connects }: { connected: boolean; connects: number }) {
  return (
    <span className="relative flex size-[7px] shrink-0" title={connected ? 'Live' : 'Reconnecting'}>
      {connected && (
        <motion.span key={connects} className="absolute inset-0 rounded-full bg-live"
          initial={{ scale: 1, opacity: 0.7 }} animate={{ scale: 3, opacity: 0 }} transition={{ duration: 0.9, ease: 'easeOut' }} />
      )}
      <motion.span className="relative size-[7px] rounded-full" animate={{ backgroundColor: connected ? 'var(--color-live)' : 'var(--color-offline)', scale: connected ? 1 : [1, 0.7, 1] }}
        transition={connected ? soft : { repeat: Infinity, duration: 1 }} />
    </span>
  );
}

const ChatSkeleton = () => (
  <div className="flex flex-col gap-4">
    <Skeleton className="ml-auto h-12 w-3/5 rounded-[18px]" />
    <Skeleton className="h-11 w-full rounded-[14px]" />
    <div className="flex flex-col gap-2"><Skeleton className="h-4 w-11/12" /><Skeleton className="h-4 w-4/5" /><Skeleton className="h-4 w-2/3" /></div>
  </div>
);

function Working({ label }: { label: string }) {
  return (
    <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -4 }} className="flex items-center gap-2 text-[13px] text-muted">
      <motion.span className="text-clay" animate={{ rotate: 360, scale: [1, 0.8, 1] }}
        transition={{ rotate: { repeat: Infinity, ease: 'linear', duration: 2.4 }, scale: { repeat: Infinity, duration: 1.2 } }}>
        <Icon.Spark size={18} />
      </motion.span>
      {label}
      <span className="flex gap-0.5">
        {[0, 1, 2].map((i) => (
          <motion.span key={i} className="size-1 rounded-full bg-muted" animate={{ opacity: [0.25, 1, 0.25], y: [0, -2, 0] }} transition={{ repeat: Infinity, duration: 1, delay: i * 0.15 }} />
        ))}
      </span>
    </motion.div>
  );
}

/** Live assistant text: the block rises in once, then each streamed chunk fades in. */
function Streaming({ chunks }: { chunks: string[] }) {
  return (
    <motion.div initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} className="font-serif text-base leading-[1.55] break-words whitespace-pre-wrap text-ink">
      {chunks.map((c, i) => <motion.span key={i} initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ duration: 0.35, ease: 'easeOut' }}>{c}</motion.span>)}
    </motion.div>
  );
}


const BUBBLE = 'flex max-w-[82%] origin-bottom-right flex-col gap-2 self-end rounded-[18px_18px_4px_18px] bg-bubble px-3.5 py-2.5 text-[14.5px] leading-[1.45] break-words whitespace-pre-wrap';
const BubbleBody = ({ text, images, files, base, mid }: { text: string; images?: string[]; files?: Sent[]; base?: string; mid: string }) => (
  <>{images?.length ? <div className="-mx-1.5 -mt-1"><ImageGrid urls={images} /></div> : null}
    {files?.map((f) => <div key={f.path} onClick={(e) => e.stopPropagation()}>{/* a tap downloads, not rewind */}
      <FileRow url={fileUrl(base ?? '', f.path)} name={f.name} size={f.size} className="-mx-1 rounded-xl bg-surface/60 px-2 py-1.5 whitespace-normal" /></div>)}
    {text && <div>{withChips(text, mid)}</div>}</>
);

// later: a turn runs on a computer whose Claude Code can't take a prompt mid-turn: what's queued goes when it ends.
type ApprovalCtx = { base: string; sid: string; who: string; home?: string; isPending: (id: string) => boolean; cwd?: string; title?: string; rewind?: (seq: number, text: string) => void; later?: boolean };

function ItemView({ it, fresh, mid, approval: ac, tasks, openTask }: { it: Item; fresh: boolean; mid: string; approval: ApprovalCtx; tasks: Map<string, Task>; openTask: (id: string) => void }) {
  // Text replaces the streamed copy and user bubbles replace the optimistic one, so neither re-animates.
  const enter = fresh && it.k !== 'text' && it.k !== 'user' ? { initial: { opacity: 0, y: 12, scale: 0.98 }, animate: { opacity: 1, y: 0, scale: 1 }, transition: spring } : {};
  if (it.k === 'user')
    return <motion.div {...enter} className={cn(BUBBLE, ac.rewind && it.seq && !it.queued && !it.cancelled && 'cursor-pointer')} onClick={() => it.seq && !it.queued && !it.cancelled && !window.getSelection()?.toString() && ac.rewind?.(it.seq, it.text)}><BubbleBody text={it.text} images={it.images} files={it.files} base={ac.base} mid={mid} />{(it.queued || it.cancelled) && <div className="mt-1 text-right text-[12px] text-muted">
      {it.cancelled ? 'Cancelled' : it.sent ? 'Queued' : <>{ac.later ? 'Will send when this turn ends' : 'Queued'} · <button className="font-medium text-ink" onClick={(e) => { e.stopPropagation(); relay(ac.base).cancelQueued(ac.sid, it.seq!).catch((x) => alert(x.message)); }}>Cancel</button></>}</div>}</motion.div>;
  if (it.k === 'text') return <MdImages value={{ base: ac.base, cwd: ac.cwd }}><Markdown text={it.text} /></MdImages>;
  if (it.k === 'child') return <motion.div {...enter}><ChildCard c={it} mid={mid} /></motion.div>;
  if (it.k === 'file') return <motion.div {...enter}><FileRow url={fileUrl(ac.base, it.path)} name={it.name} size={it.size} className="rounded-[14px] border border-line bg-surface px-3 py-2.5" /></motion.div>;
  if (it.k === 'report') return <motion.div {...enter}><ReportNote title={it.title} text={it.text} /></motion.div>;
  if (it.k === 'thinking') return <motion.div {...enter}><Thinking text={it.text} /></motion.div>;
  if (it.k === 'approval') return <motion.div {...enter}><ApprovalCard a={it} pending={ac.isPending(it.id)} base={ac.base} sid={ac.sid} home={ac.home} who={ac.who} /></motion.div>;
  if (it.k === 'changes') return <motion.div {...enter}><ChangesCard c={it} base={ac.base} sid={ac.sid} cwd={ac.cwd} title={ac.title} /></motion.div>;
  if (it.k === 'checks') return <motion.div {...enter}><ChecksCard c={it} base={ac.base} sid={ac.sid} /></motion.div>;
  if (it.k === 'context') return <motion.div {...enter}><ContextReportCard report={it.report} /></motion.div>;
  if (it.k === 'next') return <motion.div {...enter}><NextCard n={it} base={ac.base} sid={ac.sid} /></motion.div>;
  if (it.k === 'limit') return <motion.div {...enter}><LimitCard l={it} base={ac.base} sid={ac.sid} /></motion.div>;
  if (it.k === 'note' && it.mono)
    return <motion.pre {...enter} className={cn('m-0 max-h-80 overflow-auto rounded-[14px] bg-paper px-3 py-2.5 font-mono text-[11.5px] leading-normal break-words whitespace-pre-wrap', it.bad ? 'text-bad' : 'text-body')}>{it.text}</motion.pre>;
  if (it.k === 'note') return <motion.div {...enter} className={cn('text-center text-[12.5px]', it.bad ? 'text-bad' : 'text-muted')}>{it.text}</motion.div>;
  return <motion.div {...enter}><ToolCard t={it} task={tasks.get(it.id)} openTask={openTask} base={ac.base} home={ac.home} /></motion.div>;
}

// A command that looks like it writes files: a redirect to a file, sed/perl -i, tee, a script's open(…, 'w'), a patch.
// ponytail: a fallback label only (no repo, an older event log); it names no files. Relay's per-call snapshot is the evidence.
const WRITES = /(^|[^\d&>])>>?\s*(?!&|\/dev\/null)[\w.~/"'$]|\b(sed|perl)\s+(-\w+\s+)*-\w*i|\btee\s|\bopen\([^)]*,\s*['"][wax]|\.write_(text|bytes)\(|\b(git\s+apply|patch\s+-|apply_patch)\b/;
const filesLine = (files: { path: string }[]) => {
  const names = files.map((f) => f.path.split('/').pop());
  return names.length > 3 ? `${names.slice(0, 3).join(', ')} +${names.length - 3}` : names.join(', ');
};

function ToolCard({ t, task, openTask, base, home }: { t: Tool; task?: Task; openTask: (id: string) => void; base: string; home?: string }) {
  const [open, setOpen] = useState(false);
  // A background Bash or Agent/Task call: the card mirrors its task and opens the task's detail.
  const shell = t.name === 'Bash';
  const live = useChat((s) => (t.result ? undefined : s.output[t.id]))?.trimEnd(); // a running command's output so far
  const linked = task && (shell ? !!t.input?.run_in_background : /^(Task|Agent)$/.test(t.name)) ? task : undefined;
  const state = linked ? taskState(linked) : !t.result ? 'running' : t.result.error ? 'error' : 'done';
  // A command that changed files reads as the edit it was (relay_tool_changes), else by the look of it.
  const ch = shell ? t.changes : undefined;
  const isEdit = /^(Edit|Write|MultiEdit|NotebookEdit)$/.test(t.name) || !!ch || (shell && WRITES.test(t.input?.command ?? ''));
  return (
    <div className="overflow-hidden rounded-[14px] border border-line bg-surface">
      <motion.button whileTap={{ scale: 0.985 }} onClick={() => (linked ? openTask(linked.id) : setOpen(!open))} aria-expanded={linked ? undefined : open} className="flex min-h-11 w-full items-center gap-2.5 px-3 py-2 text-left text-ink">
        <span className="flex size-[26px] shrink-0 items-center justify-center rounded-lg bg-paper text-muted">{isEdit ? <Icon.File /> : linked && !shell ? <Icon.Spark size={15} /> : <Icon.Terminal />}</span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="flex min-w-0 items-baseline gap-2.5">
            <span className="shrink-0 text-[13px] font-semibold">{ch ? `Changed ${ch.files.length}${ch.truncated ? '+' : ''} file${ch.files.length === 1 ? '' : 's'}` : shell && isEdit ? 'Edit' : toolLabel(t.name)}</span>
            <span className={cn('min-w-0 flex-1 truncate text-muted', !ch && t.name === 'Bash' && t.input?.description ? 'text-[13px]' : 'font-mono text-xs')}>{ch ? filesLine(ch.files) : summary(t.input, t.name)}</span>
          </span>
          {live && !open && <span className="truncate font-mono text-[11.5px] text-muted">{live.slice(live.lastIndexOf('\n') + 1)}</span>}
          {linked && (
            <AnimatePresence mode="popLayout" initial={false}>
              <motion.span key={taskLine(linked, shell)} initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -4 }}
                className={cn('truncate text-[12px]', state === 'error' ? 'text-bad' : 'text-muted')}>{taskLine(linked, shell)}</motion.span>
            </AnimatePresence>
          )}
        </span>
        <AnimatePresence mode="popLayout" initial={false}>
          <motion.span key={state} initial={{ scale: 0.6, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} exit={{ scale: 0.6, opacity: 0 }}
            className={cn('shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium',
              state === 'running' ? 'bg-rust-tint text-rust-ink' : state === 'error' ? 'bg-bad-tint text-bad' : 'bg-ok-tint text-ok')}>
            {state === 'running' ? <motion.span animate={{ opacity: [1, 0.4, 1] }} transition={{ repeat: Infinity, duration: 1.2 }}>running</motion.span> : linked?.status === 'killed' ? 'stopped' : state}
          </motion.span>
        </AnimatePresence>
        <motion.span animate={{ rotate: open ? 90 : 0 }} className="text-muted"><Icon.Chevron /></motion.span>
      </motion.button>
      {/* Images the tool returned (screenshots, image reads) stay visible without expanding. */}
      {t.result?.images?.length ? <div className="px-3 pb-2.5"><ImageGrid urls={t.result.images} /></div> : null}
      <AnimatePresence initial={false}>
        {open && (
          // Height spring is the one non-transform animation here; it's a single short card at a time.
          <motion.div key="body" initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={soft}
            className="overflow-hidden border-t border-sand">
            {ch && <div className="max-h-72 overflow-y-auto border-b border-sand"><CallFiles c={ch} base={base} /></div>}
            <div className="flex flex-col gap-2 px-3 py-2.5"><ToolInput tool={t.name} input={t.input} home={home} /></div>
            {/* Reversed: stays at the newest line, unless scrolled up. */}
            {live && <div className="flex max-h-96 flex-col-reverse overflow-auto bg-code shadow-[inset_0_0_0_1px_var(--color-code-line)]"><pre className="m-0 px-3 py-2.5 font-mono text-[11.5px] leading-normal break-words whitespace-pre-wrap text-code-ink">{live}</pre></div>}
            {t.result && <pre className="m-0 max-h-96 overflow-auto bg-code shadow-[inset_0_0_0_1px_var(--color-code-line)] px-3 py-2.5 font-mono text-[11.5px] leading-normal break-words whitespace-pre-wrap text-code-ink">{t.result.text || '(no output)'}</pre>}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

// Browser speech-to-text (Chrome/Edge/Safari). Final phrases are appended as they come; tap again to stop.
type Rec = { lang: string; continuous: boolean; interimResults: boolean; start(): void; stop(): void;
  onresult: ((e: { resultIndex: number; results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }> }) => void) | null;
  onend: (() => void) | null; onerror: ((e: { error: string }) => void) | null };
const SR = (window as unknown as Record<string, (new () => Rec) | undefined>).SpeechRecognition
  ?? (window as unknown as Record<string, (new () => Rec) | undefined>).webkitSpeechRecognition;
function useDictation(onText: (s: string) => void) {
  const [on, setOn] = useState(false);
  const rec = useRef<Rec | null>(null);
  const cb = useRef(onText); cb.current = onText;
  const stop = () => rec.current?.stop();
  useEffect(() => stop, []);
  const toggle = () => {
    if (rec.current) return stop();
    const r = new SR!();
    r.lang = navigator.language; r.continuous = true; r.interimResults = false;
    r.onresult = (e) => {
      for (let i = e.resultIndex; i < e.results.length; i++) if (e.results[i].isFinal) cb.current(e.results[i][0].transcript.trim());
    };
    r.onerror = (e) => { if (e.error !== 'no-speech' && e.error !== 'aborted') toast.error(e.error === 'not-allowed' ? 'Microphone access was blocked' : `Voice input failed: ${e.error}`); };
    r.onend = () => { rec.current = null; setOn(false); };
    rec.current = r; r.start(); setOn(true);
  };
  return { ok: !!SR, on, toggle, stop };
}

/** /rewind: the prompts still in the chat, newest first, so an old one doesn't take scrolling back to. Picking one opens
 *  RewindSheet. The opening prompt can't be rewound to (nothing before it). */
function PromptsSheet({ base, id, open, onClose, onPick }: { base: string; id: string; open: boolean; onClose: () => void; onPick: (p: { seq: number; text: string }) => void }) {
  const list = useQuery({ queryKey: [base, 'prompts', id], queryFn: () => relay(base).prompts(id), enabled: open, staleTime: 0 });
  return (
    <Sheet open={open} onOpenChange={(o) => { if (!o) onClose(); }} title="Rewind to…">
      {list.isPending ? <div className="mx-5 mb-6 flex flex-col gap-2.5">{[0, 1, 2].map((i) => <Skeleton key={i} className="h-9 w-full" />)}</div>
        : !list.data?.length ? <p className="mx-5 mb-6 text-[14px] text-muted">No prompts to go back to</p>
        : (
          <div className="mx-5 mb-6 max-h-[60dvh] overflow-y-auto rounded-2xl border border-line bg-surface [&>*:not(:last-child)]:border-b [&>*]:border-line-soft">
            {list.data.map((p) => (
              <button key={p.seq} disabled={p.first} onClick={() => onPick(p)} className="flex w-full flex-col gap-0.5 p-3.5 text-left active:bg-paper disabled:opacity-60">
                <span className={cn('line-clamp-2 text-[15px] whitespace-pre-wrap', p.first ? 'text-muted' : 'text-ink')}>{p.text || '(image)'}</span>
                {p.first && <span className="text-[13px] text-muted">The first prompt: start a new session instead</span>}
              </button>
            ))}
          </div>
        )}
    </Sheet>
  );
}

/** Tapped a prompt: take the conversation (and optionally the files Claude edited) back to just before it, as /rewind
 *  does on the computer. The prompt's text comes back in the composer to edit and resend. lacking: where the session is
 *  open, when its Claude Code there is too old to rewind from the phone. */
function RewindSheet({ base, id, at, running, codex, onClose, lacking }: { base: string; id: string; at: { seq: number; text: string } | null; running: boolean; codex?: boolean; onClose: () => void; lacking?: string }) {
  const go = useMutation({
    mutationFn: (code: boolean) => relay(base).rewind(id, at!.seq, code),
    onSuccess: (r) => {
      onClose(); buzz(15);
      window.dispatchEvent(new CustomEvent('relay-prefill', { detail: r.text }));
      toast.success(r.files ? `Rewound · ${r.files.length} file${r.files.length === 1 ? '' : 's'} restored` : 'Rewound');
    },
    onError: (e) => toast.error((e as Error).message),
  });
  const who = agentName(codex ? 'codex' : 'claude');
  // Codex keeps no copies of the files it edits: the conversation only.
  const opts = ([[false, 'Rewind conversation', `${who} forgets this prompt and everything after it. Files stay as they are.`],
    [true, 'Rewind conversation and code', 'Also puts back the files Claude edited since (not changes made by commands).']] as const).filter(([code]) => !codex || !code);
  return (
    <Sheet open={!!at} onOpenChange={(o) => { if (!o) onClose(); }} title="Rewind to here">
      {at && <p className="mx-5 mb-3 line-clamp-3 text-[13.5px] whitespace-pre-wrap text-muted">{at.text}</p>}
      {running ? <p className="mx-5 mb-6 text-[14px] text-body">{who} is working. Stop it first, then rewind.</p>
        : lacking ? <div className="mb-4"><HeldBanner base={base} id={id} where={lacking} text={`Claude Code in ${lacking} is too old to rewind from the phone. Rewind there (Relay follows), or take this session over.`} /></div> : (
        <div className="mx-5 mb-6 overflow-hidden rounded-2xl border border-line bg-surface [&>*:not(:last-child)]:border-b [&>*]:border-line-soft">
          {opts.map(([code, t, d]) => (
            <button key={t} disabled={go.isPending} onClick={() => go.mutate(code)} className="flex w-full flex-col gap-0.5 p-3.5 text-left active:bg-paper disabled:opacity-50">
              <span className="text-[15px] font-medium text-ink">{t}</span><span className="text-[13px] text-muted">{d}</span>
            </button>
          ))}
        </div>
      )}
    </Sheet>
  );
}

/** The desktop app isn't connected to this computer: the session can't run there (see bridge.ts sendToBridge). */
const DETACHED = "The desktop app isn't connected (your laptop is offline or the app is closed), so this session can't run there. What you send waits for it, or tap Take over to continue it here.";

/** A Stop on the computer holds the phone's prompts until someone types there; nobody there: take it over.
 *  Also an older mod there (text): taken over while idle, it loads the new one when opened there again. */
function HeldBanner({ base, id, where, text, canTake = true }: { base: string; id: string; where: string; text?: string; canTake?: boolean }) {
  const [busy, setBusy] = useState(false);
  const qc = useQueryClient();
  const take = () => {
    if (!confirm(`Take over from your computer? This closes Claude Code for this session in ${where} and runs your waiting prompts here. Opening it there again picks up the conversation, these turns included.`)) return;
    setBusy(true);
    relay(base).takeOver(id).then(() => qc.invalidateQueries({ queryKey: [base, 'session', id] })).catch((e) => alert(`Couldn't take over: ${e.message}`)).finally(() => setBusy(false));
  };
  return (
    <div className="mx-4 mb-2 flex flex-col gap-2 rounded-[14px] border border-line bg-surface px-3.5 py-2.5 text-[13px] leading-[18px] text-amber">
      {text ?? `Stopped in ${where} on your computer. It takes no prompts from your phone until someone types there; yours wait.`}
      {canTake && <button disabled={busy} onClick={take} className="self-start rounded-full bg-amber-tint px-3 py-1.5 font-semibold text-ink">{busy ? 'Taking over…' : 'Take over here'}</button>}
    </div>
  );
}

function Composer({ base, id, cwd, agent, home, running, suggestion, onRewindList, children }: { base: string; id: string; cwd?: string; agent?: Agent; home?: string; running: boolean; suggestion: string; onRewindList?: () => void; children?: React.ReactNode }) {
  const api = relay(base);
  // Unsent text survives leaving the chat (and reloads); one entry per session, cleared when sent or emptied.
  // ponytail: drafts of deleted sessions stay behind (a few bytes each); prune on delete if it ever matters.
  const draftKey = `relay.draft.${id}`;
  const [text, setText] = useState(() => { try { return localStorage.getItem(draftKey) ?? ''; } catch { return ''; } });
  useEffect(() => {
    try { if (text.trim()) localStorage.setItem(draftKey, text); else localStorage.removeItem(draftKey); } catch { /* private mode */ }
  }, [draftKey, text]);
  const [err, setErr] = useState('');
  const field = useRef<HTMLTextAreaElement>(null);
  const listed = useCommands(base, cwd, agent);
  // /rewind opens a list of the prompts (the app's own), even where Claude Code doesn't list it.
  const commands = onRewindList && listed && !listed.some((c) => c.name === 'rewind') ? [...listed, { name: 'rewind', description: 'Go back to an earlier prompt', argumentHint: '', builtin: true }] : listed;
  const at = useMentions(text, setText, field);
  // "/" at the start or after a space opens the picker for that word; picking replaces only that word,
  // so several skills fit in one message.
  const q = at.query === null ? slashQuery(text, at.caret) : null;
  const pick = (name: string) => {
    buzz(10);
    if (name === 'rewind' && onRewindList && q !== null) { const start = at.caret - q.length - 1; at.place((text.slice(0, start) + text.slice(at.caret)).trim(), start); onRewindList(); return; }
    const r = insertCommand(text, at.caret, name); at.place(r.text, r.caret);
  };
  const toggleSlash = () => {
    if (q !== null) { const start = at.caret - q.length - 1; at.place(text.slice(0, start) + text.slice(at.caret), start); return; }
    const pre = text.slice(0, at.caret), ins = !pre || /\s$/.test(pre) ? '/' : ' /';
    at.place(pre + ins + text.slice(at.caret), at.caret + ins.length);
  };
  const att = useAttachments();
  useEffect(() => {
    const fill = (e: Event) => { setText((e as CustomEvent<string>).detail); field.current?.focus(); };
    window.addEventListener('relay-prefill', fill);
    return () => window.removeEventListener('relay-prefill', fill);
  }, []);
  const voice = useDictation((said) => setText((t) => (t && !/\s$/.test(t) ? t + ' ' : t) + said));
  const [sending, setSending] = useState(false);
  const canSend = (!!text.trim() || att.items.length > 0) && !sending;
  const send = async () => {
    const t = text.trim();
    if (!canSend) return;
    if (t === '/rewind' && onRewindList && !att.items.length) { setText(''); onRewindList(); return; }
    voice.stop();
    const wire = at.encode(t);
    const files = att.items;
    setSending(true); setErr('');
    let undo = () => {};
    try {
      const images = await att.encode(files); // send stays disabled while encoding and uploading
      const paths = await att.upload(base, files);
      setText(''); att.clear(false);
      undo = addPending(wire, files.filter((a) => a.url).map((a) => a.url)); // bubble shows instantly; the server echo replaces it
      await api.prompt(id, wire, images, paths).catch((e) => {
        if (e.fix !== 'clear') throw e;
        if (confirm(`${e.message}\n\nStop and clear? ${agent === 'codex' ? 'Codex' : 'Claude'} forgets this conversation; the messages stay here.`)) return api.prompt(id, wire, [], [], true);
        undo();
      });
      at.clear();
    } catch (e) {
      undo(); setText(t); att.restore(files); setErr((e as Error).message);
      if (files.length) toast.error(`Couldn't send: ${(e as Error).message}`);
    } finally { setSending(false); }
  };
  return (
    <div className="relative z-10 bg-ivory px-3 pt-2" style={{ paddingBottom: 'max(16px, env(safe-area-inset-bottom))' }}>
      <AnimatePresence>
        {q !== null && (
          <motion.div key="slash" initial={{ opacity: 0, y: 12, scale: 0.98 }} animate={{ opacity: 1, y: 0, scale: 1 }} exit={{ opacity: 0, y: 12, scale: 0.98 }}
            className="absolute inset-x-3 bottom-full mb-1 origin-bottom">
            <SlashPicker commands={commands} query={q} onPick={pick} className="max-h-[45dvh] shadow-[0_8px_24px_rgb(var(--shadow-color)/.1)]" />
          </motion.div>
        )}
        {at.query !== null && (
          <motion.div key="at" initial={{ opacity: 0, y: 12, scale: 0.98 }} animate={{ opacity: 1, y: 0, scale: 1 }} exit={{ opacity: 0, y: 12, scale: 0.98 }}
            className="absolute inset-x-3 bottom-full mb-1 origin-bottom">
            <MentionPicker base={base} exclude={id} query={at.query} home={home} onPick={(s) => { buzz(10); at.pick(s); }} className="max-h-[45dvh] shadow-[0_8px_24px_rgb(var(--shadow-color)/.1)]" />
          </motion.div>
        )}
      </AnimatePresence>
      <AnimatePresence>{err && <motion.p initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }} className="px-2 pb-1 text-[12.5px] text-bad">{err}</motion.p>}</AnimatePresence>
      {att.input}
      <AnimatePresence>
        {suggestion && !text && !running && (
          <motion.button key="sugg" {...press} initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }}
            onClick={() => { buzz(10); setText(suggestion); field.current?.focus(); }} aria-label={`Suggested prompt: ${suggestion}`}
            className="mx-1 mb-2 line-clamp-3 rounded-[14px] border border-field px-3 py-2 text-left text-[13.5px] text-body">{suggestion}</motion.button>
        )}
      </AnimatePresence>
      <motion.div layout {...att.drop} className={cn('flex flex-wrap items-end gap-x-2 rounded-[22px] border border-field bg-surface py-2 pr-2 pl-3.5 shadow-[0_1px_3px_rgb(var(--shadow-color)/.05)] transition-shadow focus-within:shadow-[0_0_0_2px_var(--color-clay)]',
        att.over && 'border-clay bg-rust-tint shadow-[0_0_0_2px_var(--color-clay)]')}>
        <div className="basis-full"><Thumbs items={att.items} onRemove={att.remove} className="pb-1.5" /></div>
        <motion.button {...press} onMouseDown={(e) => e.preventDefault()} onClick={toggleSlash} aria-label="Skills and commands" aria-pressed={q !== null}
          className={cn('-ml-1.5 flex size-10 shrink-0 items-center justify-center rounded-full font-mono text-[17px] transition-colors', q !== null ? 'bg-rust-tint text-rust-ink' : 'text-muted')}>/</motion.button>
        <AttachButton onClick={att.pick} />
        <label htmlFor="composer" className="sr-only">Message {agentName(agent)}</label>
        <textarea id="composer" ref={field} rows={1} value={text} onChange={(e) => { setText(e.target.value); at.track(e); }} onSelect={at.track} onPaste={att.onPaste}
          onKeyDown={(e) => { at.onKeyDown(e); if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) send(); if (e.key === 'Escape' && q !== null) setText(''); }}
          placeholder={running ? 'Queue a follow-up…' : 'Reply…'}
          className="field-sizing-content max-h-40 min-h-10 min-w-0 flex-1 resize-none bg-transparent py-2 text-[15px] leading-[1.4] text-ink outline-none" />
        <AnimatePresence initial={false}>
          {running && (
            <motion.div key="stop" initial={{ scale: 0, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} exit={{ scale: 0, opacity: 0 }}>
              <Button variant="dark" size="round" aria-label={`Stop ${agentName(agent)}`} onClick={() => api.interrupt(id)}><Icon.Stop /></Button>
            </motion.div>
          )}
        </AnimatePresence>
        {voice.ok && (voice.on || (!canSend && !sending)) ? (
          <Button size="round" aria-label={voice.on ? 'Stop dictating' : 'Voice input'} aria-pressed={voice.on} onClick={() => { buzz(10); voice.toggle(); }}
            className={cn(voice.on && 'animate-pulse')}><Icon.Mic /></Button>
        ) : (
          <Button size="round" aria-label="Send" disabled={!canSend} onClick={send}
            animate={{ scale: canSend ? 1 : 0.92 }}><Icon.Up /></Button>
        )}
      </motion.div>
      {children}
    </div>
  );
}

type View = 'main' | 'rename' | 'model' | 'effort' | 'speed' | 'mode' | 'window';
const TITLES: Record<View, string> = { main: 'Session settings', rename: 'Rename session', model: 'Model', effort: 'Effort', speed: 'Speed', mode: 'Permissions', window: 'Auto-compact at' };

// Optimistic: the UI reflects the pick at once; a failed PATCH rolls back with a toast.
function useSessionPatch(base: string, session: Session) {
  const qc = useQueryClient();
  const api = relay(base);
  const key = [base, 'session', session.id];
  return useMutation({
    mutationFn: (b: Settings & { title?: string }) => api.patch(session.id, b),
    onMutate: (b) => {
      const prev = qc.getQueryData<Session>(key);
      qc.setQueryData<Session>(key, (s) => s && { ...s, ...b });
      return prev;
    },
    onError: (e, b, prev) => { qc.setQueryData(key, prev); toast.error(`Couldn't ${b.title !== undefined ? 'rename' : 'change setting'}: ${e.message}`); },
    onSuccess: (s) => qc.setQueryData(key, s),
    onSettled: () => { qc.invalidateQueries({ queryKey: [base, 'sessions'] }); qc.invalidateQueries({ queryKey: [base, 'context', session.id] }); },
  });
}

/** Under the composer: permission mode (tap to open settings) and a one-tap bypass switch. */
function ModeStrip({ base, session, onModes }: { base: string; session: Session; onModes: () => void }) {
  const patch = useSessionPatch(base, session);
  const bypass = session.permission_mode === 'bypassPermissions';
  const lastSafe = useRef('acceptEdits');
  if (!bypass) lastSafe.current = session.permission_mode;
  const toggle = () => {
    buzz(15);
    patch.mutate({ permission_mode: bypass ? lastSafe.current : 'bypassPermissions' });
    if (!bypass) toast(`Bypass on: ${agentName(session.agent)} won't ask before running anything`);
  };
  return (
    <div className="flex items-center justify-between px-1.5 pt-1.5 text-[12.5px]">
      <button onClick={onModes} aria-label="Permission mode" className={cn('flex items-center gap-1 rounded-lg px-1.5 py-1 font-medium', bypass ? 'text-bad' : 'text-muted')}>
        {modeLabel(session.permission_mode)}<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2"><path d="M7 10l5 5 5-5" /></svg>
      </button>
      <label className={cn('flex cursor-pointer items-center gap-2 rounded-lg px-1.5 py-1', bypass ? 'text-bad' : 'text-muted')}>
        Bypass permissions
        <input type="checkbox" role="switch" className="peer sr-only" checked={bypass} onChange={toggle} />
        <span className={cn('relative h-[22px] w-[38px] rounded-full transition-colors peer-focus-visible:ring-2 peer-focus-visible:ring-clay', bypass ? 'bg-bad' : 'bg-line')}>
          <motion.span layout transition={{ type: 'spring', stiffness: 700, damping: 35 }}
            className={cn('absolute top-[3px] size-4 rounded-full shadow-sm', bypass ? 'right-[3px] bg-white' : 'left-[3px] bg-knob')} />
        </span>
      </label>
    </div>
  );
}

function SettingsSheet({ base, open, onOpenChange, session, onTool }: { base: string; open: boolean; onOpenChange: (o: boolean) => void; session: Session; onTool: (t: 'changes' | 'preview') => void }) {
  const second = useSecondOpinion(base, session.id);
  const models = useModels(base, session.agent);
  const [view, setView] = useState<View>('main');
  const efforts = models.find((m) => m.value === session.model)?.efforts ?? [];
  const tiers = session.bridge ? [] : models.find((m) => m.value === session.model)?.tiers ?? []; // open on the computer: set there
  const patch = useSessionPatch(base, session);
  // An older server doesn't send the command, and Codex refuses the plain one while Relay has the chat open.
  const resume = session.resume !== undefined ? session.resume : session.sdk_session_id && session.agent !== 'codex' ? `cd "${session.cwd}"; claude --resume ${session.sdk_session_id}` : null;
  const set = (b: Settings & { title?: string }) => { buzz(10); patch.mutate(b); setView('main'); };
  const pickModel = (m: string) => {
    if (m === session.model) return setView('main');
    const ok = models.find((x) => x.value === m)?.efforts ?? [];
    set(session.effort && !ok.includes(session.effort) ? { model: m, effort: null } : { model: m });
  };

  return (
    <Sheet open={open} onOpenChange={(o) => { onOpenChange(o); if (!o) setTimeout(() => setView('main'), 300); }} title={TITLES[view]}>
      <AnimatePresence mode="popLayout" initial={false}>
        <motion.div key={view} initial={{ opacity: 0, x: view === 'main' ? -40 : 40 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: view === 'main' ? 40 : -40 }}
          className="flex min-h-0 flex-1 flex-col gap-4">
          {view === 'main' ? (
            <div className="no-scrollbar flex min-h-0 flex-col gap-4 overflow-y-auto px-5 [&>*]:shrink-0">
              <div className="overflow-hidden rounded-2xl border border-line bg-surface">
                <PickerRow label="Name" value={session.title.length > 22 ? `${session.title.slice(0, 21)}…` : session.title} onClick={() => setView('rename')} />
                <PickerRow label="Model" value={modelLabel(models, session.model)} onClick={() => setView('model')} />
                <PickerRow label="Effort" value={effortLabel(session.effort)} onClick={() => setView('effort')} />
                {tiers.length > 0 && <PickerRow label="Speed" value={speedLabel(session.speed)} hint={tiers.find((t) => t.id === session.speed)?.description} onClick={() => setView('speed')} />}
                <PickerRow label="Permissions" value={modeLabel(session.permission_mode)} onClick={() => setView('mode')} />
                {session.agent !== 'codex' && <PickerRow label="Auto-compact at" value={windowLabel(session.compact_window)} onClick={() => setView('window')} />}
              </div>
              <div className="overflow-hidden rounded-2xl border border-line bg-surface">
                <PickerRow label="Changes" value="" hint="Review, commit, push, open a pull request" onClick={() => onTool('changes')} />
                <PickerRow label="Second opinion" value="" hint="Another agent reviews the latest turn" onClick={() => { second.mutate(undefined); onOpenChange(false); }} />
                <PickerRow label="Preview" value="" hint="Open dev servers running on this computer" onClick={() => onTool('preview')} />
              </div>
              <ContextCard base={base} id={session.id} open={open} />
              <div className="overflow-hidden rounded-2xl border border-line bg-surface">
                <PickerRow label="Compact conversation" value="" hint="Summarize earlier messages to free up context"
                  onClick={async () => { await relay(base).prompt(session.id, '/compact').catch((e) => toast.error((e as Error).message)); onOpenChange(false); }} />
              </div>
              {resume && <section className="flex flex-col gap-2">
                <h2 className="section-label">Continue on your computer</h2>
                <p className="px-1 text-[13px] text-muted">Run this in a terminal on the computer to pick up this conversation there. Copy puts it on the computer's clipboard too. {session.agent === 'codex' ? 'It joins the same live chat: what you say there shows here, and the other way round.' : "Use one place at a time so the two don't drift apart."}</p>
                <CodeBox cmd={resume}
                  alsoComputer={() => relay(base).copyResume(session.id)} />
              </section>}
              <UsageCard base={base} open={open} agent={session.agent ?? 'claude'} />
            </div>
          ) : (
            <>
              <button onClick={() => setView('main')} className="-mt-2 flex h-9 items-center gap-1 self-start px-4 text-[13.5px] font-medium text-rust-ink"><Icon.Back />Settings</button>
              {view === 'rename' && <RenameForm title={session.title} onSave={(t) => (t === session.title ? setView('main') : set({ title: t }))} />}
              {view === 'model' && <Options options={models.map((m) => ({ key: m.value, label: m.displayName, desc: m.description }))} value={session.model} onPick={pickModel} />}
              {view === 'effort' && <Options options={effortOptions(efforts)} value={session.effort ?? ''} onPick={(k) => set({ effort: k || null })} />}
              {view === 'speed' && <Options options={speedOptions(tiers)} value={session.speed ?? ''} onPick={(k) => set({ speed: k || null })} />}
              {view === 'mode' && <Options options={modesOf(session.agent).map((m) => ({ ...m, off: session.bridge?.lacks?.includes(m.key) ? `Not from the phone in ${bridgeWhere(session.bridge)}` : undefined }))} value={session.permission_mode} onPick={(k) => set({ permission_mode: k })} />}
              {view === 'mode' && session.bridge?.lacks?.includes('plan') && <div className="mt-3"><HeldBanner base={base} id={session.id} where={bridgeWhere(session.bridge)} canTake={!session.bridge.running}
                text={`Plan mode can't be set from the phone in ${bridgeWhere(session.bridge)}. Pick it there, or take this session over to use it here.`} /></div>}
              {view === 'window' && <Options options={WINDOWS} value={session.compact_window ?? 'auto'} onPick={(k) => set({ compact_window: k })} />}
            </>
          )}
        </motion.div>
      </AnimatePresence>
    </Sheet>
  );
}

/** "3:40 PM", or "Tue 3:40 PM" when that isn't within the day. */
const clock = (t: string | number) => {
  const d = new Date(t), near = Math.abs(d.getTime() - Date.now()) < 20 * 3600_000;
  return d.toLocaleString(undefined, near ? { hour: 'numeric', minute: '2-digit' } : { weekday: 'short', hour: 'numeric', minute: '2-digit' });
};

function UsageCard({ base, open, agent }: { base: string; open: boolean; agent: Agent }) {
  const { data, error, isPending } = useQuery({ queryKey: [base, 'usage', agent], queryFn: () => relay(base).usage(agent), enabled: open, staleTime: 30_000 });
  const reset = (iso: string | null) => iso && `resets ${clock(iso)}`;
  return (
    <section className="flex flex-col gap-2">
      <h2 className="section-label">Plan usage</h2>
      <div className="flex flex-col gap-3.5 rounded-2xl border border-line bg-surface p-3.5">
        {data?.windows.length ? data.windows.map((w) => (
          <div key={w.label} className="flex flex-col gap-1.5">
            <div className="flex items-baseline gap-2"><span className="flex-1 truncate text-[14px] font-medium text-ink">{w.label}</span><span className="text-[13px] font-medium text-ink">{w.used}% used</span></div>
            <div className="h-2 overflow-hidden rounded-full bg-sand">
              <motion.div className={cn('h-full', w.used >= 90 ? 'bg-bad' : w.used >= 75 ? 'bg-amber' : 'bg-clay')} initial={{ width: 0 }} animate={{ width: `${Math.min(100, w.used)}%` }} />
            </div>
            {reset(w.resetsAt) && <span className="text-[12.5px] text-muted">{reset(w.resetsAt)}</span>}
          </div>
        )) : data ? <p className="text-[13px] text-muted">Not available for this login (plan limits apply to Claude and ChatGPT subscriptions).</p>
          : error ? <p className="text-[13px] text-muted">Couldn't load usage: {error.message}</p>
          : isPending && <div className="flex flex-col gap-2"><Skeleton className="h-4 w-1/2" /><Skeleton className="h-2 w-full rounded-full" /></div>}
      </div>
    </section>
  );
}

function ContextCard({ base, id, open }: { base: string; id: string; open: boolean }) {
  const { data, error, isPending } = useQuery({ queryKey: [base, 'context', id], queryFn: () => relay(base).context(id), enabled: open, retry: false, staleTime: 0 });
  const notRunning = (error as { status?: number } | null)?.status === 409;
  return (
    <section className="flex flex-col gap-2">
      <h2 className="section-label">Context</h2>
      <div className="rounded-2xl border border-line bg-surface p-3.5">
        {data ? <ContextView data={data} />
          : error ? <p className="text-[13px] text-muted">{notRunning ? 'Send a message to load context' : `Couldn't load context: ${error.message}`}</p>
          : isPending && <div className="flex flex-col gap-2"><Skeleton className="h-4 w-1/3" /><Skeleton className="h-2.5 w-full rounded-full" /></div>}
      </div>
    </section>
  );
}

/** Sub-session started from this chat: live status, latest summary, tap to open it. */
function ChildCard({ c, mid }: { c: Child; mid: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="overflow-hidden rounded-[14px] border border-line bg-surface">
      <motion.a href={`#/m/${mid}/s/${c.id}`} whileTap={{ scale: 0.985 }} className="flex min-h-14 items-center gap-3 px-3 py-2.5 text-ink">
        <span className={cn('relative flex size-9 shrink-0 items-center justify-center rounded-[10px]',
          c.status === 'running' ? 'text-rust-ink' : c.status === 'error' ? 'bg-bad-tint text-bad' : 'bg-ok-tint text-ok')}>
          <AnimatePresence mode="popLayout" initial={false}>
            <motion.span key={c.status} initial={{ scale: 0.6, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} exit={{ scale: 0.6, opacity: 0 }} className="flex items-center justify-center">
              {c.status === 'running' ? <RunningRing /> : c.status === 'error' ? <span className="text-[17px] font-bold">!</span> : <Icon.Check />}
            </motion.span>
          </AnimatePresence>
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="text-[11.5px] font-medium tracking-wide text-muted uppercase">Sub-session</span>
          <span className="truncate text-[14px] font-semibold">{c.title}</span>
        </span>
        <span className="text-[12px] font-medium text-muted">{c.status === 'running' ? 'Working…' : c.status === 'error' ? 'Error' : 'Done'}</span>
        <span className="text-muted"><Icon.Chevron /></span>
      </motion.a>
      {c.summary && (
        <button onClick={() => setOpen(!open)} aria-expanded={open}
          className={cn('block w-full border-t border-sand px-3 py-2 text-left text-[13px] leading-[1.45] whitespace-pre-wrap text-body', !open && 'line-clamp-2')}>
          {c.summary}
        </button>
      )}
    </div>
  );
}

/** A child's report delivered to this session: the card already shows it, so it stays folded. */
function ReportNote({ title, text }: { title: string; text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="flex flex-col items-center gap-2">
      <button onClick={() => setOpen(!open)} aria-expanded={open} className="flex min-h-8 items-center gap-1 px-2 text-[12.5px] text-muted">
        Report from sub-session <span className="max-w-[45vw] truncate font-medium text-body">{title}</span>
        <motion.span animate={{ rotate: open ? 90 : 0 }}><Icon.Chevron /></motion.span>
      </button>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div key="body" initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={soft}
            className="w-full overflow-hidden">
            <div className="rounded-[14px] bg-paper px-3.5 py-2.5"><Markdown text={text} /></div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

/** Claude's thinking, one muted line until tapped, as in the desktop app. */
function Thinking({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="flex flex-col gap-2">
      <button onClick={() => setOpen(!open)} aria-expanded={open} className="flex min-h-8 items-center gap-1 self-start text-[12.5px] text-muted">
        Thinking <motion.span animate={{ rotate: open ? 90 : 0 }}><Icon.Chevron /></motion.span>
      </button>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div key="body" initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={soft}
            className="overflow-hidden">
            <div className="rounded-[14px] bg-paper px-3.5 py-2.5"><Markdown text={text} /></div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

/** The session's latest task list: the newest relay_plan loaded, else the one the server sent with the session (older
 *  than the loaded page). A finished list goes once the user has sent another prompt. */
function livePlan(events: RelayEvent[], fallback?: Step[] | null): Step[] | null {
  for (let i = events.length - 1, prompted = false; i >= 0; i--) {
    const e = events[i];
    if (e.type === 'relay_prompt') prompted = true;
    if (e.type !== 'relay_plan') continue;
    const steps: Step[] = e.data.steps ?? [];
    return steps.length && !(prompted && steps.every((x) => x.status === 'completed')) ? steps : null;
  }
  return fallback?.length ? fallback : null;
}

/** The task list, pinned above the composer and live: one line (progress + the step under way), tap for every step. */
function PlanBar({ steps }: { steps: Step[] }) {
  const [open, setOpen] = useState(false);
  const done = steps.filter((x) => x.status === 'completed').length;
  const now = steps.find((x) => x.status === 'in_progress') ?? (done < steps.length ? steps.find((x) => x.status !== 'completed') : undefined);
  return (
    <div className="mx-4 mb-1 rounded-2xl border border-line bg-surface px-3.5 py-1.5">
      <button onClick={() => { buzz(10); setOpen(!open); }} aria-expanded={open} className="flex min-h-9 w-full items-center gap-2 text-left text-[13px]">
        <span className="font-semibold text-ink">Tasks</span>
        <span className="shrink-0 text-muted">{done}/{steps.length}{done === steps.length && ' done'}</span>
        {now && !open && <span className="min-w-0 flex-1 truncate text-body">{now.content}</span>}
        <motion.span className="ml-auto shrink-0 text-muted" animate={{ rotate: open ? 90 : 0 }}><Icon.Chevron /></motion.span>
      </button>
      <div className="h-[3px] overflow-hidden rounded-full bg-line"><motion.div className="h-full bg-ok" animate={{ width: `${(done / steps.length) * 100}%` }} /></div>
      {open && (
        <ol className="flex max-h-[40vh] flex-col gap-1 overflow-y-auto pb-1 pt-2">
          {steps.map((x, i) => (
            <li key={i} className="flex items-start gap-2 text-[13.5px] leading-[1.4]">
              <span className="flex h-[19px] w-4 shrink-0 items-center justify-center">
                {x.status === 'completed' ? <span className="text-ok"><Icon.Check /></span>
                  : x.status === 'in_progress' ? <span className="size-2 rounded-full bg-rust" />
                  : <span className="size-2.5 rounded-full border-[1.5px] border-dim" />}
              </span>
              <span className={cn(x.status === 'completed' ? 'text-muted line-through' : x.status === 'in_progress' ? 'font-medium text-ink' : 'text-body')}>{x.content}</span>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

const LOOP = { wakeup: 'Loop', cron: 'Scheduled', goal: 'Goal' };
/** What it's doing, or when it runs next. */
function loopNow(l: Loop, now = Date.now()) {
  if (l.state === 'working') return 'Working now';
  if (l.state === 'stopping') return 'Stopping…';
  if (l.state === 'paused') return l.held ? 'Paused for a moment' : 'Paused';
  if (l.state === 'blocked') return "Can't get further by itself";
  if (l.state === 'limited') return l.at ? `Waits for the usage limit, until ${clock(l.at)}` : 'Stopped at a limit';
  return [l.every, l.at && l.at > now && `next run ${clock(l.at)}`].filter(Boolean).join(' · ') || 'Runs again soon';
}
/** What goes on by itself, pinned above the composer: each with its own Stop, a goal with Pause too. */
function LoopBar({ loops, base, sid }: { loops: Loop[]; base: string; sid: string }) {
  const [busy, setBusy] = useState(false);
  const act = async (l: Loop, what: 'stop' | 'pause' | 'resume') => {
    buzz(10); setBusy(true);
    try { await relay(base).loop(sid, l.id, what); } catch (e) { toast.error((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <ul className="mx-4 mb-1 flex max-h-[178px] flex-col divide-y divide-line overflow-y-auto rounded-2xl border border-line bg-surface px-3.5">
      {loops.map((l) => (
        <li key={l.id} className="flex min-h-[50px] shrink-0 items-center gap-1 text-[13px]">
          <div className="min-w-0 flex-1 py-1.5 leading-[1.4]">
            <p className="truncate text-body"><span className="mr-2 font-semibold text-ink">{LOOP[l.kind]}</span>{l.text}</p>
            <p className={cn('truncate text-[12px]', l.state === 'working' || l.state === 'blocked' || l.state === 'limited' ? 'text-amber' : 'text-muted')}>{loopNow(l)}</p>
          </div>
          {l.kind === 'goal' && <button disabled={busy} onClick={() => act(l, l.state === 'working' ? 'pause' : 'resume')} className="h-11 shrink-0 px-2.5 font-medium text-ink disabled:opacity-40">{l.state === 'working' ? 'Pause' : 'Resume'}</button>}
          <button disabled={busy || l.state === 'stopping'} aria-label={`Stop ${LOOP[l.kind].toLowerCase()}: ${l.text}`} onClick={() => act(l, 'stop')} className="-mr-2 h-11 shrink-0 px-2.5 font-medium text-bad disabled:opacity-40">Stop</button>
        </li>
      ))}
    </ul>
  );
}

/** The desktop app's next-step box: what's done, one question, and reply buttons while it's still the latest turn. */
function NextCard({ n, base, sid }: { n: Next; base: string; sid: string }) {
  const [sent, setSent] = useState(false);
  const reply = async (text: string) => {
    buzz(10); setSent(true);
    const undo = addPending(text);
    try { await relay(base).prompt(sid, text); } catch (e) { undo(); setSent(false); toast.error(`Couldn't send: ${(e as Error).message}`); }
  };
  return (
    <div className="flex flex-col gap-2 rounded-[14px] border border-line bg-surface px-3.5 py-3">
      {n.recap && <p className="text-[13px] leading-[1.45] text-muted">{n.recap}</p>}
      <p className="text-[14.5px] font-medium text-ink">{n.ask}</p>
      {n.open && !sent && n.actions.length > 0 && (
        <div className="flex flex-wrap gap-2 pt-0.5">
          {n.actions.map((a, i) => <Button key={a} size="default" variant={i ? 'outline' : 'dark'} className="h-9 rounded-full px-3.5 text-[13px]" onClick={() => reply(a)}>{a}</Button>)}
        </div>
      )}
    </div>
  );
}

/** A plan limit stopped the turn: Relay can carry on by itself once it resets, if the user says so. */
function LimitCard({ l, base, sid }: { l: Limit; base: string; sid: string }) {
  const [busy, setBusy] = useState(false);
  const over = l.resetsAt <= Date.now(), on = l.set?.state === 'scheduled';
  const act = async (f: () => Promise<unknown>) => {
    buzz(10); setBusy(true);
    try { await f(); } catch (e) { toast.error((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <div className="flex flex-col gap-2 rounded-[14px] border border-line bg-surface px-3.5 py-3">
      <p className="text-[14.5px] font-medium text-ink">Limit reached, {over ? 'reset' : 'resets'} {clock(l.resetsAt)}</p>
      {on && <p className="text-[13px] leading-[1.45] text-muted">{l.set!.again ? 'The limit still held. ' : ''}Scheduled: Relay carries on at {clock(l.set!.at!)}{l.set!.again ? ', one last try,' : ''} and notifies you. Sending a message cancels it.</p>}
      {l.set?.state === 'sent' && <p className="text-[13px] leading-[1.45] text-muted">Relay carried on after the reset</p>}
      {(on || l.open) && (
        <div className="pt-0.5">
          <Button size="default" disabled={busy} variant={on ? 'outline' : 'dark'} className="h-9 rounded-full px-3.5 text-[13px]"
            onClick={() => act(() => (on ? relay(base).cancelContinue(sid) : relay(base).continueAtReset(sid, l.seq)))}>{on ? 'Cancel' : over ? 'Continue now' : 'Continue then'}</Button>
        </div>
      )}
    </div>
  );
}
