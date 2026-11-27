import { useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AnimatePresence, motion, useAnimate } from 'motion/react';
import { toast } from 'sonner';
import { api, useHome, useModels, modelLabel, type Session } from '@/api';
import { ago, tilde } from '@/lib/utils';
import { PullToRefresh, Skeleton, press, spring, buzz } from '@/motion';
import * as Icon from '@/icons';

export default function Home() {
  const home = useHome();
  const qc = useQueryClient();
  const { data: sessions, isError, isPending, refetch } = useQuery({ queryKey: ['sessions'], queryFn: api.sessions, refetchInterval: 4000 });
  const running = (sessions ?? []).filter((s) => s.status === 'running');
  const recent = (sessions ?? []).filter((s) => s.status !== 'running');
  const firstPaint = useRef(true);
  const stagger = firstPaint.current;
  if (sessions) queueMicrotask(() => { firstPaint.current = false; });

  const archive = async (s: Session) => {
    qc.setQueryData<Session[]>(['sessions'], (old) => old?.filter((x) => x.id !== s.id));
    buzz();
    try { await api.archive(s.id); toast('Archived', { description: s.title, duration: 2000 }); }
    catch (e) { toast.error((e as Error).message); qc.invalidateQueries({ queryKey: ['sessions'] }); }
  };
  const stop = async (s: Session) => { buzz(); await api.interrupt(s.id).catch((e) => toast.error(e.message)); refetch(); };

  return (
    <div className="relative flex h-full flex-col">
      <header className="flex items-center gap-2 px-5 pt-5 pb-3" style={{ paddingTop: 'max(20px, env(safe-area-inset-top))' }}>
        <motion.span className="text-clay" initial={{ rotate: -90, scale: 0.6 }} animate={{ rotate: 0, scale: 1 }}><Icon.Spark size={24} /></motion.span>
        <h1 className="font-serif text-[26px] font-semibold tracking-tight">Relay</h1>
      </header>

      <PullToRefresh onRefresh={() => refetch()} className="no-scrollbar flex-1">
        <main className="flex flex-col gap-5 px-5 pb-32 [&>*]:shrink-0">
          {isError && <p className="rounded-2xl border border-[#F0C9B4] bg-white p-4 text-[13px] text-bad">Can't reach the Alienware.</p>}
          <section className="flex flex-col gap-2">
            <h2 className="section-label">Running</h2>
            <List>
              {isPending && <RowSkeleton />}
              <AnimatePresence initial={false}>
                {running.map((s, i) => <Row key={s.id} s={s} i={i} stagger={stagger} home={home} onStop={stop} onArchive={archive} />)}
              </AnimatePresence>
              {!isPending && !running.length && (
                <motion.div layout className="p-4 text-[13px] text-muted" initial={{ opacity: 0 }} animate={{ opacity: 1 }}>Nothing running on this machine.</motion.div>
              )}
            </List>
          </section>
          {(isPending || !!recent.length) && (
            <section className="flex flex-col gap-2">
              <h2 className="section-label">Recent</h2>
              <List>
                {isPending && <><RowSkeleton /><RowSkeleton /><RowSkeleton /></>}
                <AnimatePresence initial={false}>
                  {recent.map((s, i) => <Row key={s.id} s={s} i={i + running.length} stagger={stagger} home={home} onStop={stop} onArchive={archive} />)}
                </AnimatePresence>
              </List>
            </section>
          )}
        </main>
      </PullToRefresh>

      <motion.a href="#/new" {...press} initial={{ y: 80, opacity: 0 }} animate={{ y: 0, opacity: 1 }} transition={{ ...spring, delay: 0.15 }}
        className="absolute right-5 flex h-13 items-center gap-2 rounded-full bg-rust pr-5 pl-4 text-[15px] font-semibold text-white shadow-[0_6px_20px_rgba(180,83,47,.35)]"
        style={{ bottom: 'max(28px, calc(env(safe-area-inset-bottom) + 12px))' }}>
        <Icon.Plus />New session
      </motion.a>
    </div>
  );
}

const List = ({ children }: { children: React.ReactNode }) => (
  <motion.div layout className="overflow-hidden rounded-2xl border border-line bg-white [&>*:not(:last-child)]:border-b [&>*]:border-line-soft">{children}</motion.div>
);

const RowSkeleton = () => (
  <div className="flex items-center gap-3 p-3.5">
    <Skeleton className="size-9 rounded-[10px]" />
    <div className="flex flex-1 flex-col gap-2"><Skeleton className="h-3.5 w-3/4" /><Skeleton className="h-3 w-1/2" /></div>
    <Skeleton className="h-5 w-12 rounded-full" />
  </div>
);

const ACTIONS_W = 152;

function Row({ s, i, stagger, home, onStop, onArchive }: {
  s: Session; i: number; stagger: boolean; home?: string; onStop: (s: Session) => void; onArchive: (s: Session) => void;
}) {
  const models = useModels();
  const run = s.status === 'running';
  const [scope, animate] = useAnimate();
  const [open, setOpen] = useState(false);
  const dragged = useRef(false);
  const snap = (o: boolean) => { setOpen(o); animate(scope.current, { x: o ? -ACTIONS_W : 0 }, spring); };

  return (
    <motion.div layout="position" layoutId={`row-${s.id}`} className="relative overflow-hidden"
      initial={stagger ? { opacity: 0, y: 12 } : { opacity: 0, height: 0 }}
      animate={{ opacity: 1, y: 0, height: 'auto', transition: { ...spring, delay: stagger ? i * 0.045 : 0 } }}
      exit={{ opacity: 0, height: 0, x: -40 }}>
      <div className="absolute inset-y-0 right-0 flex" style={{ width: ACTIONS_W }}>
        <button onClick={() => { snap(false); onStop(s); }} disabled={!run}
          className="flex flex-1 flex-col items-center justify-center gap-1 bg-ink text-xs font-medium text-ivory disabled:opacity-40">
          <Icon.Stop />Stop
        </button>
        <button onClick={() => onArchive(s)} className="flex flex-1 flex-col items-center justify-center gap-1 bg-rust text-xs font-semibold text-white">
          <Icon.Archive />Archive
        </button>
      </div>
      <motion.a ref={scope} href={`#/s/${s.id}`} draggable={false}
        drag="x" dragDirectionLock dragConstraints={{ left: -ACTIONS_W, right: 0 }} dragElastic={{ left: 0.15, right: 0 }} dragMomentum={false}
        onDragStart={() => { dragged.current = true; }}
        onDragEnd={(_, info) => { snap(info.offset.x < -50 || info.velocity.x < -300 ? true : info.offset.x > 30 ? false : open); setTimeout(() => (dragged.current = false)); }}
        onClick={(e) => { if (dragged.current || open) { e.preventDefault(); if (open) snap(false); } }}
        whileTap={{ scale: 0.985 }}
        className="relative flex min-h-[64px] touch-pan-y items-center gap-3 bg-white p-3.5 text-ink select-none">
        <span className={`relative flex size-9 shrink-0 items-center justify-center rounded-[10px] ${run ? 'text-rust' : 'bg-paper text-muted'}`}>
          {run ? <RunningRing /> : <Icon.Chat />}
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <motion.span layoutId={`title-${s.id}`} className={`truncate text-[14.5px] ${run ? 'font-semibold' : 'font-medium'}`}>{s.title}</motion.span>
          <span className="truncate font-mono text-[11.5px] text-muted">{tilde(s.cwd, home)}</span>
          {run && <span className="text-[12.5px] text-amber">Working…</span>}
          {s.status === 'error' && <span className="text-[12.5px] text-bad">Stopped with an error</span>}
        </div>
        <div className="flex shrink-0 flex-col items-end gap-1">
          <span className="rounded-full bg-paper px-2 py-0.5 text-[11.5px] font-medium text-body">{modelLabel(models, s.model)}</span>
          <span className="text-xs text-muted tabular-nums">{ago(s.updated_at)}</span>
        </div>
      </motion.a>
    </motion.div>
  );
}

/** Spinning clay arc around a breathing spark: live session. */
export const RunningRing = () => (
  <>
    <motion.span aria-hidden className="absolute inset-0 rounded-full"
      style={{ background: 'conic-gradient(#D97757 0 28%, #F3DCCF 28% 100%)', mask: 'radial-gradient(circle, transparent 14px, #000 15px)', WebkitMask: 'radial-gradient(circle, transparent 14px, #000 15px)' }}
      animate={{ rotate: 360 }} transition={{ repeat: Infinity, ease: 'linear', duration: 1.4 }} />
    <motion.span animate={{ scale: [1, 0.82, 1], opacity: [1, 0.6, 1] }} transition={{ repeat: Infinity, duration: 1.4, ease: 'easeInOut' }}>
      <Icon.Spark size={16} />
    </motion.span>
  </>
);
