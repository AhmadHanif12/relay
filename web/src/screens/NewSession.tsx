import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AnimatePresence, motion } from 'motion/react';
import { api, useHome, MODELS, MODES } from '@/api';
import { Button } from '@/components/ui/button';
import { cn, tilde } from '@/lib/utils';
import { PullToRefresh, Sheet, Skeleton, press, spring } from '@/motion';
import * as Icon from '@/icons';

const MODEL_DESC: Record<string, string> = {
  opus: 'Most capable, for hard multi-step work', sonnet: 'Fast and strong for everyday coding', haiku: 'Quickest, for small tasks',
};

export default function NewSession() {
  const home = useHome();
  const qc = useQueryClient();
  const recentQ = useQuery({ queryKey: ['recent-folders'], queryFn: api.recentFolders });
  const recent = recentQ.data ?? [];
  const [cwd, setCwd] = useState<string | null>(null);
  const [sheet, setSheet] = useState<'folder' | 'model' | 'mode' | null>(null);
  const [model, setModel] = useState('opus');
  const [mode, setMode] = useState('acceptEdits');
  const [prompt, setPrompt] = useState('');
  const folder = cwd ?? recent[0] ?? home ?? null;
  const folders = [...new Set([...(cwd ? [cwd] : []), ...recent, ...(home ? [home] : [])])];
  const close = (o: boolean) => { if (!o) setSheet(null); };

  const start = useMutation({
    mutationFn: () => api.create({ cwd: folder!, model, permission_mode: mode, prompt }),
    onSuccess: (s) => { qc.invalidateQueries({ queryKey: ['sessions'] }); location.hash = `#/s/${s.id}`; },
  });

  return (
    <div className="relative flex h-full flex-col">
      <header className="flex items-center gap-1 px-2 pt-3 pb-1">
        <motion.a href="#/" aria-label="Close" {...press} className="flex size-11 items-center justify-center text-ink"><Icon.Close /></motion.a>
        <h1 className="flex-1 font-serif text-[22px] font-semibold">New session</h1>
      </header>

      <main className="no-scrollbar flex flex-1 flex-col gap-5 overflow-y-auto px-5 pt-2 pb-32 [&>*]:shrink-0">
        <section className="flex flex-col gap-2">
          <h2 className="section-label">Project folder</h2>
          <motion.div layout className="overflow-hidden rounded-2xl border border-line bg-white">
            {recentQ.isPending && <><FolderSkeleton /><FolderSkeleton /></>}
            <AnimatePresence initial={false}>
              {!recentQ.isPending && folders.map((f, i) => (
                <motion.button key={f} layout {...press} onClick={() => setCwd(f)}
                  initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0, transition: { ...spring, delay: i * 0.04 } }}
                  className="flex min-h-14 w-full items-center gap-3 border-b border-line-soft px-3.5 py-2 text-left text-ink">
                  <span className="text-muted"><Icon.Folder /></span>
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="text-[14.5px] font-medium">{f === home ? 'Home folder' : f.split('/').pop()}</span>
                    <span className="truncate font-mono text-[11.5px] text-muted">{tilde(f, home)}</span>
                  </span>
                  <Radio on={f === folder} />
                </motion.button>
              ))}
            </AnimatePresence>
            <motion.button {...press} onClick={() => setSheet('folder')} className="flex min-h-12 w-full items-center gap-3 px-3.5 py-2 text-left font-medium text-rust">
              <Icon.Plus size={18} />Browse folders on Alienware
            </motion.button>
          </motion.div>
        </section>

        <section className="flex flex-col gap-2">
          <h2 className="section-label">Setup</h2>
          <div className="overflow-hidden rounded-2xl border border-line bg-white">
            <PickerRow label="Model" value={MODELS.find((m) => m.key === model)!.label} onClick={() => setSheet('model')} />
            <PickerRow label="Permissions" value={MODES.find((m) => m.key === mode)!.label} hint={MODES.find((m) => m.key === mode)!.desc} onClick={() => setSheet('mode')} />
          </div>
        </section>

        <section className="flex flex-col gap-2">
          <label htmlFor="first" className="section-label">First message</label>
          <textarea id="first" rows={4} value={prompt} onChange={(e) => setPrompt(e.target.value)} placeholder="What should Claude work on?"
            className="w-full resize-none rounded-2xl border border-[#E0DDD2] bg-white px-3.5 py-3 text-[15px] leading-[1.45] text-ink transition-shadow outline-none focus:shadow-[0_0_0_2px_#D97757]" />
        </section>
        <AnimatePresence>{start.isError && <motion.p initial={{ opacity: 0, y: -4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} className="text-[13px] text-bad">{start.error.message}</motion.p>}</AnimatePresence>
      </main>

      <div className="absolute inset-x-0 bottom-0 bg-gradient-to-b from-ivory/0 to-ivory to-30% px-5 pt-3" style={{ paddingBottom: 'max(28px, env(safe-area-inset-bottom))' }}>
        <Button size="lg" className="w-full" disabled={!folder || !prompt.trim() || start.isPending} onClick={() => start.mutate()}>
          <AnimatePresence mode="popLayout" initial={false}>
            <motion.span key={start.isPending ? 'p' : 'i'} initial={{ y: 14, opacity: 0 }} animate={{ y: 0, opacity: 1 }} exit={{ y: -14, opacity: 0 }} className="flex items-center gap-2">
              {start.isPending ? 'Starting…' : <>Start on Alienware<Icon.Arrow /></>}
            </motion.span>
          </AnimatePresence>
        </Button>
      </div>

      <Sheet open={sheet === 'model'} onOpenChange={close} title="Model">
        <Options options={MODELS.map((m) => ({ ...m, desc: MODEL_DESC[m.key] }))} value={model} onPick={(k) => { setModel(k); setSheet(null); }} />
      </Sheet>
      <Sheet open={sheet === 'mode'} onOpenChange={close} title="Permissions">
        <Options options={MODES} value={mode} onPick={(k) => { setMode(k); setSheet(null); }} />
      </Sheet>
      {/* handleOnly: the list's own pull-to-refresh owns downward drags; the handle dismisses. */}
      <Sheet open={sheet === 'folder'} onOpenChange={close} title="Choose folder" tall handleOnly>
        <Browser start={folder ?? undefined} onPick={(p) => { setCwd(p); setSheet(null); }} />
      </Sheet>
    </div>
  );
}

function PickerRow({ label, value, hint, onClick }: { label: string; value: string; hint?: string; onClick: () => void }) {
  return (
    <motion.button {...press} onClick={onClick} className="flex min-h-14 w-full items-center gap-3 border-b border-line-soft px-3.5 py-2.5 text-left last:border-0">
      <span className="flex flex-1 flex-col gap-0.5">
        <span className="text-[14.5px] font-medium">{label}</span>
        {hint && <span className="text-[12.5px] text-muted">{hint}</span>}
      </span>
      <AnimatePresence mode="popLayout" initial={false}>
        <motion.span key={value} initial={{ opacity: 0, x: 8 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: -8 }} className="text-[14px] font-medium text-rust">{value}</motion.span>
      </AnimatePresence>
      <span className="text-muted"><Icon.Chevron /></span>
    </motion.button>
  );
}

function Options({ options, value, onPick }: { options: { key: string; label: string; desc: string }[]; value: string; onPick: (k: string) => void }) {
  return (
    <div className="mx-5 overflow-hidden rounded-2xl border border-line bg-white">
      {options.map((o, i) => (
        <motion.button key={o.key} {...press} onClick={() => onPick(o.key)}
          initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0, transition: { ...spring, delay: 0.05 + i * 0.04 } }}
          className="flex min-h-14 w-full items-center gap-3 border-b border-line-soft px-3.5 py-2 text-left text-ink last:border-0">
          <span className="flex flex-1 flex-col gap-0.5">
            <span className="text-[14.5px] font-semibold">{o.label}</span>
            <span className="text-[12.5px] text-muted">{o.desc}</span>
          </span>
          <Radio on={o.key === value} />
        </motion.button>
      ))}
    </div>
  );
}

const Radio = ({ on }: { on: boolean }) => (
  <span className="relative size-[22px] shrink-0 rounded-full border-[1.5px] border-[#C9C6BB]">
    <AnimatePresence>
      {on && <motion.span initial={{ scale: 0 }} animate={{ scale: 1 }} exit={{ scale: 0 }} className="absolute -inset-[1.5px] rounded-full border-[7px] border-rust" />}
    </AnimatePresence>
  </span>
);

const FolderSkeleton = () => (
  <div className="flex min-h-14 items-center gap-3 border-b border-line-soft px-3.5">
    <Skeleton className="size-[18px] rounded" />
    <div className="flex flex-1 flex-col gap-1.5"><Skeleton className="h-3.5 w-1/3" /><Skeleton className="h-3 w-1/2" /></div>
  </div>
);

function Browser({ start, onPick }: { start?: string; onPick: (p: string) => void }) {
  const home = useHome();
  const [path, setPath] = useState(start);
  const [hidden, setHidden] = useState(false);
  const [dir, setDir] = useState(1);
  const { data, isError, isPending, refetch } = useQuery({ queryKey: ['fs', path ?? ''], queryFn: () => api.fs(path) });
  const dirs = (data?.dirs ?? []).filter((d) => hidden || !d.startsWith('.'));
  const go = (p: string, d: number) => { setDir(d); setPath(p); };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center gap-2 px-5 pb-2">
        <Button variant="outline" disabled={!data?.parent} onClick={() => go(data!.parent!, -1)}><Icon.Up />Up</Button>
        <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-muted">{data ? tilde(data.path, home) : '…'}</span>
        <label className="flex h-11 shrink-0 items-center gap-2 text-[13px] text-body">
          <input type="checkbox" checked={hidden} onChange={(e) => setHidden(e.target.checked)} className="size-5 accent-rust" />
          Hidden
        </label>
      </div>
      <PullToRefresh onRefresh={() => refetch()} className="no-scrollbar min-h-0 flex-1 px-5">
        {isError && <p className="pb-2 text-[13px] text-bad">Can't open that folder.</p>}
        <div className="overflow-hidden rounded-2xl border border-line bg-white">
          <AnimatePresence mode="popLayout" initial={false} custom={dir}>
            <motion.div key={data?.path ?? 'loading'} custom={dir}
              variants={{ enter: (d: number) => ({ x: d * 60, opacity: 0 }), center: { x: 0, opacity: 1 }, exit: (d: number) => ({ x: d * -60, opacity: 0 }) }}
              initial="enter" animate="center" exit="exit">
              {isPending && Array.from({ length: 6 }, (_, i) => <FolderSkeleton key={i} />)}
              {dirs.map((d, i) => (
                <motion.button key={d} {...press} onClick={() => go(`${data!.path}/${d}`, 1)}
                  initial={{ opacity: 0 }} animate={{ opacity: 1, transition: { delay: Math.min(i, 12) * 0.02 } }}
                  className="flex min-h-12 w-full items-center gap-3 border-b border-line-soft px-3.5 text-left text-ink last:border-0">
                  <span className="text-muted"><Icon.Folder /></span>
                  <span className="flex-1 truncate text-[14.5px]">{d}</span>
                  <span className="text-muted"><Icon.Chevron /></span>
                </motion.button>
              ))}
              {data && !dirs.length && <div className="p-4 text-[13px] text-muted">No subfolders.</div>}
            </motion.div>
          </AnimatePresence>
        </div>
        <div className="h-4" />
      </PullToRefresh>
      <div className="px-5 pt-3">
        <Button size="lg" className="w-full" disabled={!data} onClick={() => onPick(data!.path)}>
          Use {data ? (data.path === home ? 'home folder' : data.path.split('/').pop()) : 'folder'}
        </Button>
      </div>
    </div>
  );
}
