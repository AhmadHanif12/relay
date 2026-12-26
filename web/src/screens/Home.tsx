import { useEffect, useRef, useState } from 'react';
import { useQueries, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import { AnimatePresence, motion, useAnimate } from 'motion/react';
import { toast } from 'sonner';
import { create } from 'zustand';
import { relay, useHome, useModels, modelLabel, type Loop, type Outside, type Session, bridgeWhere } from '@/api';
import { useMachines, useInfo, machineName, type Machine } from '@/machines';
import { ago, baseName, cn, tilde } from '@/lib/utils';
import { PullToRefresh, Sheet, Skeleton, press, spring, soft, buzz } from '@/motion';
import { RenameForm } from '@/components/pickers';
import { Mark, SearchBar } from '@/components/search';
import * as Icon from '@/icons';

type Q = UseQueryResult<Session[]>;

// Archiving stops running work, so it waits out the Undo. Kept outside the screen: leaving it doesn't lose the call, and
// hiding or closing the page makes it at once (keepalive outlives the page).
const UNDO_MS = 5000;
const archiving = new Map<string, () => void>(); // session id -> make the call now
const flushArchives = () => { for (const go of [...archiving.values()]) go(); };
addEventListener('pagehide', flushArchives);
document.addEventListener('visibilitychange', () => { if (document.hidden) flushArchives(); });
// Archived here (undo open or call under way), with their sub-sessions: a refetch meanwhile still lists them.
const useGone = create<{ ids: string[] }>(() => ({ ids: [] }));
const hide = (id: string, on: boolean) => useGone.setState((g) => ({ ids: on ? [...g.ids, id] : g.ids.filter((x) => x !== id) }));
const kept = (list: Session[], gone: string[]) => {
  if (!gone.length) return list;
  const by = new Map(list.map((s) => [s.id, s]));
  const hidden = (s?: Session): boolean => !!s && (gone.includes(s.id) || hidden(s.parent_id ? by.get(s.parent_id) : undefined));
  return list.filter((s) => !hidden(s));
};

export default function Home() {
  const machines = useMachines((s) => s.machines);
  const [filter, setFilter] = useState<string | null>(null);
  const qs = useQueries({ queries: machines.map((m) => ({ queryKey: [m.url, 'sessions'], queryFn: () => relay(m.url).sessions(), refetchInterval: 4000 })) });
  const multi = machines.length > 1;
  const firstPaint = useRef(true);
  const stagger = firstPaint.current;
  if (qs.some((q) => q.data)) queueMicrotask(() => { firstPaint.current = false; });
  const shown = machines.map((m, i) => [m, qs[i]] as const).filter(([m]) => !multi || !filter || filter === m.id);
  const [searching, setSearching] = useState(false);
  const [newMenu, setNewMenu] = useState(false);
  const [query, setQuery] = useState('');
  const [q, setQ] = useState(''); // debounced
  useEffect(() => { const t = setTimeout(() => setQ(query.trim()), 250); return () => clearTimeout(t); }, [query]);
  const close = () => { setSearching(false); setQuery(''); setQ(''); };

  return (
    <div className="relative flex h-full flex-col">
      <header className="flex items-center gap-2 pt-5 pr-2 pb-3 pl-5" style={{ paddingTop: 'max(20px, env(safe-area-inset-top))' }}>
        {searching ? <SearchBar value={query} onChange={setQuery} placeholder="Search chats" onClose={close} /> : <>
        <motion.span className="text-clay" initial={{ rotate: -90, scale: 0.6 }} animate={{ rotate: 0, scale: 1 }}><Icon.Spark size={24} /></motion.span>
        <h1 className="flex-1 font-serif text-[26px] font-semibold tracking-tight">Relay</h1>
        {machines.length > 0 && <motion.button {...press} onClick={() => setSearching(true)} aria-label="Search" className="flex size-11 items-center justify-center text-body"><Icon.Search /></motion.button>}
        <motion.a href="#/machines" aria-label="Machines" {...press} className="flex size-11 items-center justify-center text-body"><Icon.Server /></motion.a>
        </>}
      </header>

      {multi && (
        <div className="no-scrollbar flex shrink-0 gap-2 overflow-x-auto px-5 pb-3">
          {[null, ...machines].map((m) => {
            const on = (m?.id ?? null) === filter;
            return (
              <motion.button key={m?.id ?? 'all'} {...press} onClick={() => { buzz(10); setFilter(m?.id ?? null); }} aria-pressed={on}
                className={cn('flex h-9 shrink-0 items-center gap-1.5 rounded-full border px-3.5 text-[13px] font-medium transition-colors',
                  on ? 'border-ink bg-ink text-ivory' : 'border-line bg-surface text-body')}>
                {m && <span className="size-2 rounded-[3px]" style={{ background: m.accent }} />}
                {m ? machineName(m) : 'All'}
              </motion.button>
            );
          })}
        </div>
      )}

      {searching && q ? <Results machines={shown.map(([m]) => m)} q={q} multi={multi} /> : <PullToRefresh onRefresh={() => Promise.all(qs.map((q) => q.refetch()))} className="no-scrollbar flex-1">
        <main className="flex flex-col gap-5 px-5 pb-32 [&>*]:shrink-0">
          {shown.map(([m, q]) => <MachineSessions key={m.id} m={m} q={q} multi={multi} stagger={stagger} />)}
        </main>
      </PullToRefresh>}

      {!searching && <motion.button {...press} onClick={() => setNewMenu(true)} initial={{ y: 80, opacity: 0 }} animate={{ y: 0, opacity: 1 }} transition={{ ...spring, delay: 0.15 }}
        className="absolute right-5 flex h-13 items-center gap-2 rounded-full bg-rust pr-5 pl-4 text-[15px] font-semibold text-white shadow-[0_4px_16px_rgba(180,83,47,.32)]"
        style={{ bottom: 'max(28px, calc(env(safe-area-inset-bottom) + 12px))' }}>
        <Icon.Plus />New
      </motion.button>}
      <Sheet open={newMenu} onOpenChange={setNewMenu} title="New">
        <div className="mx-5 mb-6 overflow-hidden rounded-2xl border border-line bg-surface [&>*:not(:last-child)]:border-b [&>*]:border-line-soft">
          {([['#/new', 'New session', 'Start a fresh chat in a folder'], ['#/resume', 'Resume a session', 'Continue one from your terminal or desktop app']] as const).map(([href, t, d]) => (
            <a key={href} href={href} onClick={() => setNewMenu(false)} className="flex flex-col gap-0.5 p-3.5 active:bg-paper">
              <span className="text-[15px] font-medium text-ink">{t}</span><span className="text-[13px] text-muted">{d}</span>
            </a>
          ))}
        </div>
      </Sheet>
    </div>
  );
}

/** Top-level sessions plus a parent -> children map. Orphans (parent not listed) count as top level. */
/** Search hits from each shown machine, newest first. Machines that fail are left out. */
function Results({ machines, q, multi }: { machines: Machine[]; q: string; multi: boolean }) {
  const rs = useQueries({ queries: machines.map((m) => ({ queryKey: [m.url, 'search', q], queryFn: () => relay(m.url).search(q), staleTime: 5000 })) });
  const hits = rs.flatMap((r, i) => (r.data ?? []).map((s) => ({ s, m: machines[i] }))).sort((a, b) => b.s.updated_at - a.s.updated_at);
  const loading = rs.some((r) => r.isPending);
  return (
    <main className="no-scrollbar flex flex-1 flex-col overflow-y-auto px-5 pb-10">
      {loading && !hits.length ? <List><Skeleton className="m-3.5 h-10" /><Skeleton className="m-3.5 h-10" /></List>
        : !hits.length ? <p className="rounded-2xl border border-line bg-surface p-4 text-[13px] text-muted">
          {rs.length && rs.every((r) => r.isError) ? `Couldn't search: ${(rs[0].error as Error)?.message ?? 'error'}` : `No chats match "${q}".`}</p>
        : <List>{hits.map(({ s, m }) => <Hit key={`${m.id}/${s.id}`} s={s} m={m} q={q} multi={multi} />)}</List>}
    </main>
  );
}

function Hit({ s, m, q, multi }: { s: Session; m: Machine; q: string; multi: boolean }) {
  const home = useHome(m.url);
  return (
    <a href={`#/m/${m.id}/s/${s.id}`} className="flex flex-col gap-0.5 bg-surface p-3.5 text-ink active:bg-paper">
      <span className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-[14.5px] font-medium"><Mark text={s.title} q={q} /></span>
        <span className="shrink-0 text-xs text-muted tabular-nums">{ago(s.updated_at)}</span>
      </span>
      <span className="truncate font-mono text-[11.5px] text-muted">{tilde(s.cwd, home)}{multi ? ` · ${machineName(m)}` : ''}</span>
      {s.snippet && <span className="line-clamp-2 text-[13px] text-body"><Mark text={s.snippet} q={q} /></span>}
    </a>
  );
}

function tree(sessions: Session[]) {
  const ids = new Set(sessions.map((s) => s.id));
  const kids = new Map<string, Session[]>();
  for (const s of sessions) if (s.parent_id && ids.has(s.parent_id)) kids.set(s.parent_id, [...(kids.get(s.parent_id) ?? []), s]);
  return { roots: sessions.filter((s) => !s.parent_id || !ids.has(s.parent_id)), kids };
}

type Ctx = { m: Machine; home?: string; stagger: boolean; kids: Map<string, Session[]>; onStop: (s: Session) => void; onArchive: (s: Session) => void; onDelete: (s: Session) => void; onRename: (s: Session) => void; folder?: boolean };

function MachineSessions({ m, q, multi, stagger }: { m: Machine; q: Q; multi: boolean; stagger: boolean }) {
  const home = useHome(m.url);
  const qc = useQueryClient();
  const info = useInfo(m);
  const key = [m.url, 'sessions'];
  const list = kept(q.data ?? [], useGone((g) => g.ids));
  const { roots, kids } = tree(list);
  const name = machineName(m);

  const archive = (s: Session) => {
    const settle = () => { clearTimeout(timer); archiving.delete(s.id); toast.dismiss(id); };
    const go = async () => {
      settle();
      try { await relay(m.url).archive(s.id); await qc.refetchQueries({ queryKey: key }); }
      catch (e) { toast.error(`Couldn't archive: ${(e as Error).message}`); }
      hide(s.id, false);
    };
    hide(s.id, true); buzz();
    const id = toast('Archived', { description: s.title, duration: Infinity, action: { label: 'Undo', onClick: () => { settle(); hide(s.id, false); } } });
    const timer = setTimeout(go, UNDO_MS);
    archiving.set(s.id, go);
  };
  const remove = async (s: Session) => {
    if (!confirm(`Delete "${s.title}"${kids.get(s.id)?.length ? ' and its sub-sessions' : ''}? Its chat and images are removed for good.`)) return;
    qc.setQueryData<Session[]>(key, (old) => old?.filter((x) => x.id !== s.id && x.parent_id !== s.id));
    buzz();
    try { await relay(m.url).remove(s.id); toast('Deleted', { description: s.title, duration: 2000 }); }
    catch (e) { toast.error(`Couldn't delete: ${(e as Error).message}`); qc.invalidateQueries({ queryKey: key }); }
  };
  const [renaming, setRenaming] = useState<Session | null>(null);
  const rename = async (s: Session, title: string) => {
    setRenaming(null);
    if (title === s.title) return;
    const set = (t: string) => qc.setQueryData<Session[]>(key, (old) => old?.map((x) => (x.id === s.id ? { ...x, title: t } : x)));
    set(title); buzz(10);
    try { qc.setQueryData([m.url, 'session', s.id], await relay(m.url).patch(s.id, { title })); }
    catch (e) { set(s.title); toast.error(`Couldn't rename: ${(e as Error).message}`); }
  };
  const renameSheet = (
    <Sheet open={!!renaming} onOpenChange={(o) => { if (!o) setRenaming(null); }} title="Rename session">
      {renaming && <RenameForm key={renaming.id} title={renaming.title} onSave={(t) => rename(renaming, t)} />}
    </Sheet>
  );
  const stop = async (s: Session) => { buzz(); await relay(m.url).interrupt(s.id).catch((e) => toast.error(e.message)); q.refetch(); };
  const ctx: Ctx = { m, home, stagger, kids, onStop: stop, onArchive: archive, onDelete: remove, onRename: setRenaming };

  if (multi) {
    const offline = q.isError || (info.isError && !q.data);
    const nRun = list.filter((s) => s.status === 'running').length;
    return (
      <section className="flex flex-col gap-2">
        <h2 className="flex items-center gap-2 px-1">
          <span className="size-2.5 rounded-[3px]" style={{ background: m.accent }} />
          <span className="text-[14px] font-semibold text-ink">{name}</span>
          <OnlineDot on={offline ? false : info.isSuccess || q.isSuccess ? true : undefined} />
          {nRun > 0 && <span className="ml-auto text-[12px] font-medium text-amber">{nRun} running</span>}
        </h2>
        <List>
          {q.isPending && <RowSkeleton />}
          {offline && !q.data && <div className="flex items-center gap-2 p-4 text-[13px] text-muted">Offline<span className="truncate font-mono text-[11.5px]">{new URL(m.url).host}</span></div>}
          {q.isSuccess && !roots.length && <div className="p-4 text-[13px] text-muted">No sessions yet.</div>}
        </List>
        <div className="mt-2 flex flex-col gap-4"><Folders list={roots} c={ctx} offset={0} /></div>
        {renameSheet}
      </section>
    );
  }

  return (
    <>
      {q.isError && <p className="rounded-2xl border border-bad-line bg-surface p-4 text-[13px] text-bad">Can't reach {name}.</p>}
      {q.isPending && <List><RowSkeleton /><RowSkeleton /><RowSkeleton /></List>}
      {q.isSuccess && !roots.length && <p className="rounded-2xl border border-line bg-surface p-4 text-[13px] text-muted">No sessions on this machine yet.</p>}
      <Folders list={roots} c={ctx} offset={0} />
      {renameSheet}
    </>
  );
}

const PREVIEW = 3;
/** Idle sessions grouped by working directory, newest folder first. Each folder shows PREVIEW rows until expanded. */
function Folders({ list, c, offset }: { list: Session[]; c: Ctx; offset: number }) {
  const groups = new Map<string, Session[]>();
  for (const s of list) groups.set(s.cwd, [...(groups.get(s.cwd) ?? []), s]);
  return <>{[...groups].map(([cwd, ss]) => <Folder key={cwd} cwd={cwd} ss={ss} c={c} offset={offset} />)}</>;
}

function Folder({ cwd, ss: unsorted, c, offset }: { cwd: string; ss: Session[]; c: Ctx; offset: number }) {
  // Waiting and running sessions lead the folder so they're never behind "more".
  const rank = (s: Session) => ((s.waiting as number) > 0 ? 2 : s.status === 'running' || (s.bg ?? 0) > 0 ? 1 : 0);
  const ss = [...unsorted].sort((a, b) => rank(b) - rank(a));
  const nRun = ss.filter((s) => s.status === 'running' || (s.bg ?? 0) > 0).length;
  const [open, setOpen] = useState(true);
  const [all, setAll] = useState(false);
  const shown = all ? ss : ss.slice(0, PREVIEW);
  const name = baseName(cwd);
  return (
    <section className="flex flex-col gap-2">
      <div className="flex items-center gap-1">
      <button onClick={() => setOpen(!open)} aria-expanded={open} className="flex min-w-0 flex-1 items-center gap-2.5 rounded-xl px-1 py-1 text-left text-muted">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round"><path d="M3 6h6l2 2h10v11H3z" /></svg>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-[15px] font-semibold text-ink">{name}</span>
          <span className="truncate font-mono text-[11.5px] text-muted">{tilde(cwd, c.home)}</span>
        </span>
        {nRun > 0 && <span className="text-[12px] font-medium text-amber">{nRun} running</span>}
        <span className="rounded-full bg-sand px-2 py-0.5 text-[12px] font-medium text-body">{ss.length}</span>
        <motion.svg animate={{ rotate: open ? 90 : 0 }} transition={spring} width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M9 6l6 6-6 6" /></motion.svg>
      </button>
      <a href={`#/new?${new URLSearchParams({ m: c.m.id, cwd })}`} aria-label={`New session in ${name}`}
        className="grid size-9 shrink-0 place-items-center rounded-full text-rust-ink active:bg-sand"><Icon.Plus size={18} /></a>
      </div>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div key="body" initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={spring} className="overflow-hidden">
            <List>
              <AnimatePresence initial={false}>{shown.map((s, i) => <SessionTree key={s.id} s={s} i={i + offset} c={{ ...c, folder: true }} />)}</AnimatePresence>
              {ss.length > PREVIEW && (
                <button onClick={() => setAll(!all)} className="p-3.5 text-left text-[13px] font-medium text-rust-ink">
                  {all ? 'Show less' : `Show ${ss.length - PREVIEW} more`}
                </button>
              )}
            </List>
          </motion.div>
        )}
      </AnimatePresence>
    </section>
  );
}

/** Green when reachable, muted when not, pulsing while the first probe is out. */
export const OnlineDot = ({ on }: { on?: boolean }) => (
  <motion.span aria-label={on ? 'Online' : on === false ? 'Offline' : 'Checking'} className="size-[7px] shrink-0 rounded-full"
    animate={{ backgroundColor: on ? 'var(--color-live)' : 'var(--color-offline)', opacity: on === undefined ? [1, 0.4, 1] : 1 }}
    transition={on === undefined ? { repeat: Infinity, duration: 1 } : soft} />
);

/** A session row with its sub-sessions folded under it ("N sub-sessions"), expandable. */
function SessionTree({ s, i, c, child }: { s: Session; i: number; c: Ctx; child?: boolean }) {
  const kids = c.kids.get(s.id) ?? [];
  const [open, setOpen] = useState(false);
  const nRun = kids.filter((k) => k.status === 'running').length;
  return (
    <motion.div layout="position" className="flex flex-col"
      initial={c.stagger ? { opacity: 0, y: 12 } : { opacity: 0, height: 0 }}
      animate={{ opacity: 1, y: 0, height: 'auto', transition: { ...spring, delay: c.stagger ? i * 0.045 : 0 } }}
      exit={{ opacity: 0, height: 0, x: -40 }}>
      <Row s={s} c={c} child={child} />
      {kids.length > 0 && (
        <>
          <motion.button {...press} onClick={() => { buzz(10); setOpen(!open); }} aria-expanded={open}
            className={cn('-mt-1 flex h-9 items-center gap-1.5 bg-surface pr-3.5 text-left text-[12.5px] text-muted', child ? 'pl-[54px]' : 'pl-[62px]')}>
            <motion.span animate={{ rotate: open ? 90 : 0 }}><Icon.Chevron /></motion.span>
            {kids.length} sub-session{kids.length > 1 ? 's' : ''}
            {nRun > 0 && <span className="font-medium text-amber">· {nRun} running</span>}
          </motion.button>
          <AnimatePresence initial={false}>
            {open && (
              <motion.div key="kids" initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={soft}
                className="overflow-hidden">
                {/* Thin tree line down the indent, aligned under the parent's icon. */}
                <div className="ml-8 border-l border-line [&>*]:border-t [&>*]:border-line-soft">
                  {kids.map((k, j) => <SessionTree key={k.id} s={k} i={j} c={{ ...c, stagger: false }} child />)}
                </div>
              </motion.div>
            )}
          </AnimatePresence>
        </>
      )}
    </motion.div>
  );
}

const List = ({ children }: { children: React.ReactNode }) => (
  <motion.div layout className="overflow-hidden rounded-2xl border border-line bg-surface [&>*:not(:last-child)]:border-b [&>*]:border-line-soft">{children}</motion.div>
);

const RowSkeleton = () => (
  <div className="flex items-center gap-3 p-3.5">
    <Skeleton className="size-9 rounded-[10px]" />
    <div className="flex flex-1 flex-col gap-2"><Skeleton className="h-3.5 w-3/4" /><Skeleton className="h-3 w-1/2" /></div>
    <Skeleton className="h-5 w-12 rounded-full" />
  </div>
);

const ACTIONS_W = 304;

/** It goes on by itself (or its goal waits for the user), though nothing runs right now. */
const loopMark = (l: Loop) => (l.kind !== 'goal' ? (l.kind === 'wakeup' ? 'Loop, runs again by itself' : 'Runs on a schedule') : l.state === 'working' ? 'Working on a goal…' : l.state === 'paused' ? 'Goal paused' : 'Goal stopped');

function Row({ s, c: { m, home, onStop, onArchive, onDelete, onRename, folder }, child }: { s: Session; c: Ctx; child?: boolean }) {
  const models = useModels(m.url);
  const run = s.status === 'running' || (s.bg ?? 0) > 0;
  const [scope, animate] = useAnimate();
  const [open, setOpen] = useState(false);
  const dragged = useRef(false);
  const snap = (o: boolean) => { setOpen(o); animate(scope.current, { x: o ? -ACTIONS_W : 0 }, spring); };

  return (
    <div className="relative overflow-hidden">
      <div className="absolute inset-y-0 right-0 flex" style={{ width: ACTIONS_W }}>
        <button onClick={() => { snap(false); onRename(s); }}
          className="flex flex-1 flex-col items-center justify-center gap-1 bg-sand text-xs font-medium text-ink">
          <Icon.Pencil />Rename
        </button>
        <button onClick={() => { snap(false); onStop(s); }} disabled={!run}
          className="flex flex-1 flex-col items-center justify-center gap-1 bg-ink text-xs font-medium text-ivory disabled:opacity-40">
          <Icon.Stop />Stop
        </button>
        <button onClick={() => onArchive(s)} className="flex flex-1 flex-col items-center justify-center gap-1 bg-rust text-xs font-semibold text-white">
          <Icon.Archive />Archive
        </button>
        <button onClick={() => { snap(false); onDelete(s); }} className="flex flex-1 flex-col items-center justify-center gap-1 bg-bad text-xs font-semibold text-white">
          <Icon.Trash />Delete
        </button>
      </div>
      <motion.a ref={scope} href={`#/m/${m.id}/s/${s.id}`} draggable={false}
        drag="x" dragDirectionLock dragConstraints={{ left: -ACTIONS_W, right: 0 }} dragElastic={{ left: 0.15, right: 0 }} dragMomentum={false}
        onDragStart={() => { dragged.current = true; }}
        onDragEnd={(_, info) => { snap(info.offset.x < -50 || info.velocity.x < -300 ? true : info.offset.x > 30 ? false : open); setTimeout(() => (dragged.current = false)); }}
        onClick={(e) => { if (dragged.current || open) { e.preventDefault(); if (open) snap(false); } }}
        // Long-press (touch) and right-click both raise contextmenu: reveal the row actions.
        onContextMenu={(e) => { e.preventDefault(); buzz(15); snap(!open); }}
        whileTap={{ scale: 0.985 }}
        className={cn('relative flex touch-pan-y items-center gap-3 bg-surface p-3.5 text-ink select-none', child ? 'min-h-14 py-2.5' : 'min-h-[64px]')}>
        <span className={`relative flex size-9 shrink-0 items-center justify-center rounded-[10px] ${run ? 'text-rust-ink' : 'bg-paper text-muted'}`}>
          {run ? <RunningRing /> : <Icon.Chat />}
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <motion.span layoutId={`title-${m.id}-${s.id}`} className={`truncate text-[14.5px] ${run ? 'font-semibold' : 'font-medium'}`}>{s.title}</motion.span>
          {!folder && <span className="truncate font-mono text-[11.5px] text-muted">{tilde(s.cwd, home)}</span>}
          {(s.waiting as number) > 0
            ? <span className="flex items-center gap-1.5 self-start rounded-full bg-amber-tint px-2 py-0.5 text-[12px] font-semibold text-amber"><span className="size-1.5 rounded-full bg-amber-dot" />Needs approval</span>
            : s.wf ? <span className="text-[12.5px] text-amber">{s.wf === 1 ? 'Workflow running…' : `${s.wf} workflows running…`}</span>
            : s.status === 'running' ? <span className="text-[12.5px] text-amber">Working…</span>
            : run && <span className="text-[12.5px] text-amber">{s.bg === 1 ? 'Background task running…' : `${s.bg} background tasks running…`}</span>}
          {!run && !!s.loops?.length && <span className="text-[12.5px] text-muted">{loopMark(s.loops[0])}</span>}
          {s.status === 'error' && <span className="text-[12.5px] text-bad">Stopped with an error</span>}
          {s.bridge && <span className="text-[12px] text-muted">{s.bridge.offline ? 'Waiting for' : 'Live in'} {bridgeWhere(s.bridge)}{s.bridge.oldMod && <span className="text-amber"> · old mod</span>}</span>}
        </div>
        <div className="flex shrink-0 flex-col items-end gap-1">
          <span className="rounded-full bg-paper px-2 py-0.5 text-[11.5px] font-medium text-body">{s.agent === 'codex' ? `Codex · ${s.model}` : modelLabel(models, s.model)}</span>
          <span className="text-xs text-muted tabular-nums">{ago(s.updated_at)}</span>
        </div>
      </motion.a>
    </div>
  );
}

/** Spinning clay arc around a breathing spark: live session. */
export const RunningRing = () => (
  <>
    <motion.span aria-hidden className="absolute inset-0 rounded-full"
      style={{ background: 'conic-gradient(var(--color-clay) 0 28%, var(--color-ring-tint) 28% 100%)', mask: 'radial-gradient(circle, transparent 14px, #000 15px)', WebkitMask: 'radial-gradient(circle, transparent 14px, #000 15px)' }}
      animate={{ rotate: 360 }} transition={{ repeat: Infinity, ease: 'linear', duration: 1.4 }} />
    <motion.span animate={{ scale: [1, 0.82, 1], opacity: [1, 0.6, 1] }} transition={{ repeat: Infinity, duration: 1.4, ease: 'easeInOut' }}>
      <Icon.Spark size={16} />
    </motion.span>
  </>
);

/** Claude Code and Codex sessions started outside Relay on every machine, searchable; picking one brings it into Relay. */
export function Resume() {
  const machines = useMachines((s) => s.machines);
  const multi = machines.length > 1;
  const [query, setQuery] = useState('');
  const [q, setQ] = useState('');
  useEffect(() => { const t = setTimeout(() => setQ(query.trim()), 250); return () => clearTimeout(t); }, [query]);
  const [busy, setBusy] = useState<string | null>(null);
  const rs = useQueries({ queries: machines.map((m) => ({ queryKey: [m.url, 'outside', q], queryFn: () => relay(m.url).outsideSessions(q), staleTime: 5000 })) });
  const hits = rs.flatMap((r, i) => (r.data ?? []).map((o) => ({ o, m: machines[i] }))).sort((a, b) => b.o.updated_at - a.o.updated_at);
  const open = async (m: Machine, { id, agent, open_in }: Outside) => {
    // Codex lets one program at a time have a conversation open; a copy works right away.
    const copy = agent === 'codex' && !!open_in;
    if (copy && !confirm(`This is still open in the ${open_in}. Continue in a copy? The original stays as it is there.\n\nTo continue the original, close it there and wait about two minutes.`)) return;
    setBusy(id);
    try { const s = await relay(m.url).resumeOutside(id, copy); location.hash = `#/m/${m.id}/s/${s.id}`; }
    catch (e) { toast.error((e as Error).message); setBusy(null); }
  };
  return (
    <div className="flex h-full flex-col">
      <header className="flex items-center pt-5 pr-2 pb-1 pl-4" style={{ paddingTop: 'max(20px, env(safe-area-inset-top))' }}>
        <SearchBar value={query} onChange={setQuery} placeholder="Search terminal sessions" onClose={() => history.back()} />
      </header>
      <p className="px-5 py-2 text-[13px] text-muted">Claude Code and Codex sessions from your terminal or desktop app. Close it there before continuing here.</p>
      <main className="no-scrollbar flex flex-1 flex-col overflow-y-auto px-5 pb-10">
        {rs.some((r) => r.isPending) && !hits.length ? <List><Skeleton className="m-3.5 h-10" /><Skeleton className="m-3.5 h-10" /></List>
          : !hits.length ? <p className="rounded-2xl border border-line bg-surface p-4 text-[13px] text-muted">
            {rs.length && rs.every((r) => r.isError) ? `Couldn't load: ${(rs[0].error as Error)?.message ?? 'error'}` : q ? `Nothing matches "${q}".` : 'No sessions outside Relay yet.'}</p>
          : <List>{hits.map(({ o, m }) => (
            <button key={`${m.id}/${o.id}`} disabled={!!busy} onClick={() => open(m, o)}
              className={cn('flex flex-col gap-0.5 bg-surface p-3.5 text-left text-ink active:bg-paper', busy && busy !== o.id && 'opacity-50')}>
              <span className="flex w-full items-center gap-2">
                <span className="min-w-0 flex-1 truncate text-[14.5px] font-medium"><Mark text={o.title} q={q} /></span>
                <span className="shrink-0 text-xs text-muted tabular-nums">{busy === o.id ? 'Opening…' : ago(o.updated_at)}</span>
              </span>
              <span className="w-full truncate font-mono text-[11.5px] text-muted">{o.source}{multi ? ` · ${machineName(m)}` : ''} · {o.cwd}</span>
              {o.snippet && <span className="line-clamp-2 text-[13px] text-body"><Mark text={o.snippet} q={q} /></span>}
              {o.open_in && <span className="text-[12.5px] text-amber">Open in the {o.open_in}. {o.agent === 'codex' ? 'Close it there, or continue in a copy.' : 'Close it there before continuing here.'}</span>}
            </button>
          ))}</List>}
      </main>
    </div>
  );
}
