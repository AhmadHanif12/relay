import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, useHome, MODELS, MODES } from '@/api';
import { Button } from '@/components/ui/button';
import { cn, tilde } from '@/lib/utils';
import * as Icon from '@/icons';

export default function NewSession() {
  const home = useHome();
  const qc = useQueryClient();
  const recent = useQuery({ queryKey: ['recent-folders'], queryFn: api.recentFolders }).data ?? [];
  const [cwd, setCwd] = useState<string | null>(null);
  const [browsing, setBrowsing] = useState(false);
  const [model, setModel] = useState('opus');
  const [mode, setMode] = useState('acceptEdits');
  const [prompt, setPrompt] = useState('');
  const folder = cwd ?? recent[0] ?? home ?? null;
  const folders = [...new Set([...(cwd ? [cwd] : []), ...recent, ...(home ? [home] : [])])];

  const start = useMutation({
    mutationFn: () => api.create({ cwd: folder!, model, permission_mode: mode, prompt }),
    onSuccess: (s) => { qc.invalidateQueries({ queryKey: ['sessions'] }); location.hash = `#/s/${s.id}`; },
  });

  if (browsing) return <Browser start={folder ?? undefined} onPick={(p) => { setCwd(p); setBrowsing(false); }} onClose={() => setBrowsing(false)} />;

  return (
    <div className="relative flex h-full flex-col">
      <header className="flex items-center gap-1 px-2 pt-3 pb-1">
        <a href="#/" aria-label="Close" className="flex size-11 items-center justify-center text-ink"><Icon.Close /></a>
        <h1 className="flex-1 font-serif text-[22px] font-semibold">New session</h1>
      </header>

      <main className="no-scrollbar flex flex-1 flex-col gap-5 overflow-y-auto px-5 pt-2 pb-32 [&>*]:shrink-0">
        <section className="flex flex-col gap-2">
          <h2 className="section-label">Project folder</h2>
          <div className="overflow-hidden rounded-2xl border border-line bg-white">
            {folders.map((f) => (
              <button key={f} onClick={() => setCwd(f)} className="flex min-h-14 w-full items-center gap-3 border-b border-line-soft px-3.5 py-2 text-left text-ink">
                <span className="text-muted"><Icon.Folder /></span>
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="text-[14.5px] font-medium">{f === home ? 'Home folder' : f.split('/').pop()}</span>
                  <span className="truncate font-mono text-[11.5px] text-muted">{tilde(f, home)}</span>
                </span>
                <Radio on={f === folder} />
              </button>
            ))}
            <button onClick={() => setBrowsing(true)} className="flex min-h-12 w-full items-center gap-3 px-3.5 py-2 text-left font-medium text-rust">
              <Icon.Plus size={18} />Browse folders on Alienware
            </button>
          </div>
        </section>

        <section className="flex flex-col gap-2">
          <h2 className="section-label">Setup</h2>
          <div className="overflow-hidden rounded-2xl border border-line bg-white">
            <div className="flex flex-col gap-2 border-b border-line-soft px-3.5 py-3">
              <span className="text-[14.5px] font-medium">Model</span>
              <Segmented options={MODELS} value={model} onChange={setModel} />
            </div>
            <div className="flex flex-col gap-2 px-3.5 py-3">
              <span className="text-[14.5px] font-medium">Permissions</span>
              <Segmented options={MODES} value={mode} onChange={setMode} />
              <span className="text-[12.5px] text-muted">{MODES.find((m) => m.key === mode)?.desc}</span>
            </div>
          </div>
        </section>

        <section className="flex flex-col gap-2">
          <label htmlFor="first" className="section-label">First message</label>
          <textarea id="first" rows={4} value={prompt} onChange={(e) => setPrompt(e.target.value)} placeholder="What should Claude work on?"
            className="w-full resize-none rounded-2xl border border-[#E0DDD2] bg-white px-3.5 py-3 text-[15px] leading-[1.45] text-ink outline-clay focus:outline-2" />
        </section>
        {start.isError && <p className="text-[13px] text-bad">{start.error.message}</p>}
      </main>

      <div className="absolute inset-x-0 bottom-0 bg-gradient-to-b from-ivory/0 to-ivory to-30% px-5 pt-3" style={{ paddingBottom: 'max(28px, env(safe-area-inset-bottom))' }}>
        <Button size="lg" className="w-full" disabled={!folder || !prompt.trim() || start.isPending} onClick={() => start.mutate()}>
          {start.isPending ? 'Starting…' : 'Start on Alienware'}<Icon.Arrow />
        </Button>
      </div>
    </div>
  );
}

function Segmented({ options, value, onChange }: { options: { key: string; label: string }[]; value: string; onChange: (k: string) => void }) {
  return (
    <div className="grid gap-1 rounded-xl bg-sand p-1" style={{ gridTemplateColumns: `repeat(${options.length}, minmax(0,1fr))` }}>
      {options.map((o) => (
        <button key={o.key} onClick={() => onChange(o.key)} aria-pressed={o.key === value}
          className={cn('h-9 rounded-[9px] text-[13px] font-medium', o.key === value ? 'bg-white text-ink shadow-[0_1px_2px_rgba(20,20,19,.1)]' : 'text-muted')}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

const Radio = ({ on }: { on: boolean }) => (
  <span className={cn('size-[22px] shrink-0 rounded-full', on ? 'border-[7px] border-rust' : 'border-[1.5px] border-[#C9C6BB]')} />
);

function Browser({ start, onPick, onClose }: { start?: string; onPick: (p: string) => void; onClose: () => void }) {
  const home = useHome();
  const [path, setPath] = useState(start);
  const [hidden, setHidden] = useState(false);
  const { data, isError } = useQuery({ queryKey: ['fs', path ?? ''], queryFn: () => api.fs(path) });
  const dirs = (data?.dirs ?? []).filter((d) => hidden || !d.startsWith('.'));

  return (
    <div className="relative flex h-full flex-col">
      <header className="flex items-center gap-1 px-2 pt-3 pb-1">
        <button onClick={onClose} aria-label="Back" className="flex size-11 items-center justify-center text-ink"><Icon.Back /></button>
        <div className="flex min-w-0 flex-1 flex-col">
          <h1 className="font-serif text-[20px] font-semibold">Choose folder</h1>
          <span className="truncate font-mono text-[11.5px] text-muted">{data ? tilde(data.path, home) : '…'}</span>
        </div>
      </header>
      <div className="flex items-center gap-2 px-5 py-2">
        <Button variant="outline" size="default" disabled={!data?.parent} onClick={() => setPath(data!.parent!)}><Icon.Up />Up</Button>
        <span className="flex-1" />
        <label className="flex h-11 items-center gap-2 text-[13px] text-body">
          <input type="checkbox" checked={hidden} onChange={(e) => setHidden(e.target.checked)} className="size-5 accent-rust" />
          Hidden folders
        </label>
      </div>
      <main className="no-scrollbar flex-1 overflow-y-auto px-5 pb-32">
        {isError && <p className="text-[13px] text-bad">Can't open that folder.</p>}
        <div className="overflow-hidden rounded-2xl border border-line bg-white">
          {dirs.map((d) => (
            <button key={d} onClick={() => setPath(`${data!.path}/${d}`)} className="flex min-h-12 w-full items-center gap-3 border-b border-line-soft px-3.5 text-left text-ink">
              <span className="text-muted"><Icon.Folder /></span>
              <span className="flex-1 truncate text-[14.5px]">{d}</span>
              <span className="text-muted"><Icon.Chevron /></span>
            </button>
          ))}
          {data && !dirs.length && <div className="p-4 text-[13px] text-muted">No subfolders.</div>}
        </div>
      </main>
      <div className="absolute inset-x-0 bottom-0 bg-gradient-to-b from-ivory/0 to-ivory to-30% px-5 pt-3" style={{ paddingBottom: 'max(28px, env(safe-area-inset-bottom))' }}>
        <Button size="lg" className="w-full" disabled={!data} onClick={() => onPick(data!.path)}>
          Use {data ? (data.path === home ? 'home folder' : data.path.split('/').pop()) : 'folder'}
        </Button>
      </div>
    </div>
  );
}
