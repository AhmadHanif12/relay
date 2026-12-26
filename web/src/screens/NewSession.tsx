import { useEffect, useRef, useState } from 'react';
import { FileRow } from '@/components/files';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AnimatePresence, motion } from 'motion/react';
import { relay, fileUrl, useHome, useModelList, useCommands, modelLabel, effortLabel, speedLabel, windowLabel, defaultModel, modesOf, agentName, WINDOWS, AGENTS, type Agent, type Tier } from '@/api';
import { Options, PickerRow, Radio, SlashPicker, slashQuery, withCommand, insertCommand, MentionPicker, useMentions } from '@/components/pickers';
import { Button } from '@/components/ui/button';
import { useAttachments, AttachButton, Thumbs } from '@/components/images';
import { useMachines, machineName } from '@/machines';
import { baseName, cn, tilde } from '@/lib/utils';
import { PullToRefresh, Sheet, Skeleton, press, spring } from '@/motion';
import * as Icon from '@/icons';

export const EFFORT_DESC: Record<string, string> = {
  low: 'Fastest, light thinking', medium: 'Balanced speed and depth', high: 'Thinks harder on tricky work', xhigh: 'Extra depth for hard problems', max: 'Deepest thinking, slowest', persistent: 'Works for hours or days, sleeping between checks',
};
export const effortOptions = (efforts: string[]) =>
  [{ key: '', label: 'Model default', desc: 'Let the model pick' }, ...efforts.map((e) => ({ key: e, label: effortLabel(e), desc: EFFORT_DESC[e] }))];

export const speedOptions = (tiers: Tier[]) =>
  [{ key: '', label: 'Standard', desc: 'Normal speed and usage' }, ...tiers.map((t) => ({ key: t.id, label: t.name, desc: t.description }))];

// The last session's agent, model, effort, speed and mode, to start the next one with. Never Bypass: that's picked each time.
type Last = { agent?: Agent; model?: string | null; effort?: string | null; speed?: string | null; mode?: string };
const lastPicks = (): Last => {
  try {
    const l = JSON.parse(localStorage.getItem('relay.new') ?? '{}') ?? {};
    return { agent: AGENTS.find((a) => a.key === l.agent)?.key, model: l.model, effort: l.effort, speed: l.speed, mode: modesOf().find((m) => m.key === l.mode && m.key !== 'bypassPermissions')?.key };
  } catch { return {}; }
};

export default function NewSession() {
  const [last] = useState(lastPicks);
  const machines = useMachines((s) => s.machines);
  // #/new?m=<machine>&cwd=<folder> preselects both (from a folder's + on Home).
  const [pre] = useState(() => new URLSearchParams(location.hash.split('?')[1] ?? ''));
  const [mid, setMid] = useState(machines.find((m) => m.id === pre.get('m'))?.id ?? machines[0].id);
  const machine = machines.find((m) => m.id === mid) ?? machines[0];
  const base = machine.url;
  const api = relay(base);
  const name = machineName(machine);
  const home = useHome(base);
  const qc = useQueryClient();
  const recentQ = useQuery({ queryKey: [base, 'recent-folders'], queryFn: api.recentFolders });
  const recent = recentQ.data ?? [];
  const [cwd, setCwd] = useState<string | null>(pre.get('cwd'));
  const [sheet, setSheet] = useState<'machine' | 'folder' | 'agent' | 'model' | 'mode' | 'effort' | 'speed' | 'window' | 'skills' | null>(null);
  const [agent, setAgent] = useState<Agent>(last.agent ?? 'claude');
  const claude = agent === 'claude';
  const { models, error: modelsError } = useModelList(base, agent);
  const [picked, setModel] = useState<string | null>(last.model ?? null); // null = the agent's default
  const model = models.some((m) => m.value === picked) ? picked! : defaultModel(agent, models); // a remembered one may be gone
  const [mode, setMode] = useState(last.mode ?? 'acceptEdits');
  const modeInfo = modesOf(agent).find((m) => m.key === mode)!;
  const [wanted, setEffort] = useState<string | null>(last.effort ?? null);
  const [wantSpeed, setSpeed] = useState<string | null>(last.speed ?? null);
  const [win, setWin] = useState<string | null>(null);
  const [prompt, setPrompt] = useState('');
  const first = useRef<HTMLTextAreaElement>(null);
  const att = useAttachments();
  const efforts = models.find((m) => m.value === model)?.efforts ?? [];
  const effort = wanted && efforts.includes(wanted) ? wanted : null;
  const tiers = models.find((m) => m.value === model)?.tiers ?? [];
  const tier = tiers.find((t) => t.id === wantSpeed);
  const speed = tier?.id ?? null;
  const folder = cwd ?? recent[0] ?? home ?? null;
  const folders = [...new Set([...(cwd ? [cwd] : []), ...recent, ...(home ? [home] : [])])];
  const close = (o: boolean) => { if (!o) setSheet(null); };
  const commands = useCommands(base, folder, agent);
  const skills = commands.filter((c) => !c.builtin);
  const at = useMentions(prompt, setPrompt, first);
  const q = at.query === null ? slashQuery(prompt, at.caret) : null;
  // Chips stack: "/a /b rest".
  const pickSkill = (name: string) => {
    // Typed "/word": replace that word. Chip or sheet: add after any leading commands.
    if (q !== null) { const r = insertCommand(prompt, at.caret, name); at.place(r.text, r.caret); } else setPrompt((p) => withCommand(p, name));
    setSheet(null);
    requestAnimationFrame(() => first.current?.focus());
  };

  const start = useMutation({
    mutationFn: async () => api.create({ cwd: folder!, agent, model, permission_mode: mode, prompt: at.encode(prompt.trim()), images: await att.encode(att.items), files: await att.upload(base, att.items), effort, speed, compact_window: claude ? win : null }),
    onSuccess: (s) => {
      try { localStorage.setItem('relay.new', JSON.stringify({ agent, model: picked, effort, speed, mode: mode === 'bypassPermissions' ? last.mode : mode })); } catch { /* private mode */ }
      att.clear(); qc.invalidateQueries({ queryKey: [base, 'sessions'] }); location.hash = `#/m/${machine.id}/s/${s.id}`;
    },
  });

  return (
    <div className="relative flex h-full flex-col">
      <header className="flex items-center gap-1 px-2 pt-3 pb-1">
        <motion.a href="#/" aria-label="Close" {...press} className="flex size-11 items-center justify-center text-ink"><Icon.Close /></motion.a>
        <h1 className="flex-1 font-serif text-[22px] font-semibold">New session</h1>
      </header>

      <main className="no-scrollbar flex flex-1 flex-col gap-5 overflow-y-auto px-5 pt-2 pb-32 [&>*]:shrink-0">
        {machines.length > 1 && (
          <div className="overflow-hidden rounded-2xl border border-line bg-surface">
            <PickerRow label="Machine" value={name} onClick={() => setSheet('machine')} />
          </div>
        )}
        <section className="flex flex-col gap-2">
          <h2 className="section-label">Project folder</h2>
          <motion.div layout className="overflow-hidden rounded-2xl border border-line bg-surface">
            {recentQ.isPending && <><FolderSkeleton /><FolderSkeleton /></>}
            <AnimatePresence initial={false}>
              {!recentQ.isPending && folders.map((f, i) => (
                <motion.button key={f} layout {...press} onClick={() => setCwd(f)}
                  initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0, transition: { ...spring, delay: i * 0.04 } }}
                  className="flex min-h-14 w-full items-center gap-3 border-b border-line-soft px-3.5 py-2 text-left text-ink">
                  <span className="text-muted"><Icon.Folder /></span>
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="text-[14.5px] font-medium">{f === home ? 'Home folder' : baseName(f)}</span>
                    <span className="truncate font-mono text-[11.5px] text-muted">{tilde(f, home)}</span>
                  </span>
                  <Radio on={f === folder} />
                </motion.button>
              ))}
            </AnimatePresence>
            <motion.button {...press} onClick={() => setSheet('folder')} className="flex min-h-12 w-full items-center gap-3 px-3.5 py-2 text-left font-medium text-rust-ink">
              <Icon.Plus size={18} />Browse folders on {name}
            </motion.button>
          </motion.div>
        </section>

        <section className="flex flex-col gap-2">
          <h2 className="section-label">Setup</h2>
          <div className="overflow-hidden rounded-2xl border border-line bg-surface">
            <PickerRow label="Agent" value={AGENTS.find((a) => a.key === agent)!.label} onClick={() => setSheet('agent')} />
            <PickerRow label="Model" value={model ? modelLabel(models, model) : modelsError ? 'Unavailable' : 'Loading…'} hint={model ? undefined : modelsError?.message}
              onClick={() => setSheet('model')} />
            <PickerRow label="Effort" value={effortLabel(effort)} onClick={() => setSheet('effort')} />
            {tiers.length > 0 && <PickerRow label="Speed" value={speedLabel(speed)} hint={tier?.description} onClick={() => setSheet('speed')} />}
            <PickerRow label="Permissions" value={modeInfo.label} hint={modeInfo.desc} onClick={() => setSheet('mode')} />
            {claude && <PickerRow label="Context" value={windowLabel(win)} hint="Auto-compact threshold" onClick={() => setSheet('window')} />}
          </div>
        </section>

        <AnimatePresence initial={false}>
          {skills.length > 0 && (
            <motion.section key="skills" initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} className="flex flex-col gap-2">
              <h2 className="section-label">Skills</h2>
              <div className="flex flex-wrap gap-2">
                {skills.slice(0, 8).map((c, i) => (
                  <motion.button key={c.name} {...press} title={c.description} onClick={() => pickSkill(c.name)}
                    initial={{ opacity: 0, scale: 0.9 }} animate={{ opacity: 1, scale: 1, transition: { ...spring, delay: i * 0.03 } }}
                    className={cn('h-9 max-w-full truncate rounded-full border px-3 font-mono text-[12.5px]',
                      prompt.startsWith(`/${c.name} `) ? 'border-rust bg-rust-tint text-rust-ink' : 'border-line bg-surface text-body')}>
                    /{c.name.split(':').pop()}
                  </motion.button>
                ))}
                {(skills.length > 8 || commands.length > skills.length) && (
                  <motion.button {...press} onClick={() => setSheet('skills')} className="h-9 rounded-full px-3 text-[13px] font-medium text-rust-ink">More</motion.button>
                )}
              </div>
            </motion.section>
          )}
        </AnimatePresence>

        <section className="flex flex-col gap-2">
          <div className="flex items-center justify-between">
            <label htmlFor="first" className="section-label">First message</label>
            <span className="-my-2 -mr-2"><AttachButton onClick={att.pick} /></span>
          </div>
          {att.input}
          <Thumbs items={att.items} onRemove={att.remove} />
          <textarea id="first" ref={first} rows={4} {...att.drop} value={prompt} onChange={(e) => { setPrompt(e.target.value); at.track(e); }} onSelect={at.track} onKeyDown={at.onKeyDown} onPaste={att.onPaste} placeholder={`What should ${agentName(agent)} work on?`}
            className={cn('w-full resize-none rounded-2xl border border-field bg-surface px-3.5 py-3 text-[15px] leading-[1.45] text-ink transition-shadow outline-none focus:shadow-[0_0_0_2px_var(--color-clay)]', att.over && 'border-clay bg-rust-tint shadow-[0_0_0_2px_var(--color-clay)]')} />
          {q !== null && <SlashPicker commands={commands} query={q} onPick={pickSkill} className="max-h-72" />}
          {at.query !== null && <MentionPicker base={base} query={at.query} home={home} onPick={at.pick} className="max-h-72" />}
        </section>
      </main>

      <div className="absolute inset-x-0 bottom-0 bg-gradient-to-b from-ivory/0 to-ivory to-30% px-5 pt-3" style={{ paddingBottom: 'max(28px, env(safe-area-inset-bottom))' }}>
        <AnimatePresence>{start.isError && <motion.p initial={{ opacity: 0, y: -4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} className="line-clamp-4 pb-2.5 text-[13px] text-bad">{start.error.message}</motion.p>}</AnimatePresence>
        <Button size="lg" className="w-full" disabled={!folder || !model || (!prompt.trim() && !att.items.length) || start.isPending} onClick={() => start.mutate()}>
          <AnimatePresence mode="popLayout" initial={false}>
            <motion.span key={start.isPending ? 'p' : 'i'} initial={{ y: 14, opacity: 0 }} animate={{ y: 0, opacity: 1 }} exit={{ y: -14, opacity: 0 }} className="flex items-center gap-2">
              {start.isPending ? 'Starting…' : <>Start on {name}<Icon.Arrow /></>}
            </motion.span>
          </AnimatePresence>
        </Button>
      </div>

      <Sheet open={sheet === 'machine'} onOpenChange={close} title="Machine">
        <Options options={machines.map((m) => ({ key: m.id, label: machineName(m), desc: new URL(m.url).host }))} value={machine.id}
          onPick={(k) => { if (k !== mid) { setMid(k); setCwd(null); } setSheet(null); }} />
      </Sheet>
      <Sheet open={sheet === 'agent'} onOpenChange={close} title="Agent">
        <Options options={AGENTS} value={agent} onPick={(k) => { if (k !== agent) { setAgent(k as Agent); setModel(null); setEffort(null); setSpeed(null); } setSheet(null); }} />
      </Sheet>
      <Sheet open={sheet === 'model'} onOpenChange={close} title="Model">
        <Options options={models.map((m) => ({ key: m.value, label: m.displayName, desc: m.description }))} value={model}
          onPick={(k) => { setModel(k); if (effort && !models.find((m) => m.value === k)?.efforts.includes(effort)) setEffort(null); if (speed && !models.find((m) => m.value === k)?.tiers?.some((t) => t.id === speed)) setSpeed(null); setSheet(null); }} />
      </Sheet>
      <Sheet open={sheet === 'effort'} onOpenChange={close} title="Effort">
        <Options options={effortOptions(efforts)} value={effort ?? ''} onPick={(k) => { setEffort(k || null); setSheet(null); }} />
      </Sheet>
      <Sheet open={sheet === 'speed'} onOpenChange={close} title="Speed">
        <Options options={speedOptions(tiers)} value={speed ?? ''} onPick={(k) => { setSpeed(k || null); setSheet(null); }} />
      </Sheet>
      <Sheet open={sheet === 'window'} onOpenChange={close} title="Auto-compact at">
        <Options options={WINDOWS} value={win ?? 'auto'} onPick={(k) => { setWin(k); setSheet(null); }} />
      </Sheet>
      <Sheet open={sheet === 'skills'} onOpenChange={close} title="Skills" tall>
        <SlashPicker commands={commands} query="" onPick={pickSkill} className="mx-5 min-h-0 flex-1" />
      </Sheet>
      <Sheet open={sheet === 'mode'} onOpenChange={close} title="Permissions">
        <Options options={modesOf(agent)} value={mode} onPick={(k) => { setMode(k); setSheet(null); }} />
      </Sheet>
      {/* handleOnly: the list's own pull-to-refresh owns downward drags; the handle dismisses. */}
      <Sheet open={sheet === 'folder'} onOpenChange={close} title="Choose folder" tall handleOnly>
        <Browser base={base} start={folder ?? undefined} onPick={(p) => { setCwd(p); setSheet(null); }} />
      </Sheet>
    </div>
  );
}

const FolderSkeleton = () => (
  <div className="flex min-h-14 items-center gap-3 border-b border-line-soft px-3.5">
    <Skeleton className="size-[18px] rounded" />
    <div className="flex flex-1 flex-col gap-1.5"><Skeleton className="h-3.5 w-1/3" /><Skeleton className="h-3 w-1/2" /></div>
  </div>
);

export function Browser({ base, start, onPick }: { base: string; start?: string; onPick: (p: string) => void }) {
  const home = useHome(base);
  const [path, setPath] = useState(start);
  const [hidden, setHidden] = useState(false);
  const [dir, setDir] = useState(1);
  const { data, isError, isPending, refetch } = useQuery({ queryKey: [base, 'fs', path ?? ''], queryFn: () => relay(base).fs(path, true) });
  const dirs = (data?.dirs ?? []).filter((d) => hidden || !d.startsWith('.'));
  const files = (data?.files ?? []).filter((f) => hidden || !f.name.startsWith('.'));
  const go = (p: string, d: number) => { setDir(d); setPath(p); };
  // Windows: chips to jump between home and drives; kept while the next folder loads.
  const [roots, setRoots] = useState<string[]>([]);
  useEffect(() => { if (data) setRoots(data.roots ?? []); }, [data]);
  const at = data?.path ?? path ?? home ?? '';
  const on = roots.filter((r) => at.toLowerCase().startsWith(r.toLowerCase())).sort((a, b) => b.length - a.length)[0];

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
      {roots.length > 1 && (
        <div className="no-scrollbar flex gap-2 overflow-x-auto px-5 pb-2.5">
          {roots.map((r) => (
            <button key={r} onClick={() => r !== data?.path && go(r, roots.indexOf(r) > roots.indexOf(on ?? '') ? 1 : -1)}
              className={cn('h-[34px] shrink-0 rounded-[10px] border px-3.5 text-[13.5px] font-medium transition-colors',
                r === on ? 'border-ink bg-ink text-ivory' : 'border-line bg-surface text-body')}>
              {r === home ? 'Home' : r.replace(/[\\/]+$/, '') || r}
            </button>
          ))}
        </div>
      )}
      <PullToRefresh onRefresh={() => refetch()} className="no-scrollbar min-h-0 flex-1 px-5">
        {isError && <p className="pb-2 text-[13px] text-bad">Can't open that folder.</p>}
        <div className="overflow-hidden rounded-2xl border border-line bg-surface">
          <AnimatePresence mode="popLayout" initial={false} custom={dir}>
            <motion.div key={data?.path ?? 'loading'} custom={dir}
              variants={{ enter: (d: number) => ({ x: d * 60, opacity: 0 }), center: { x: 0, opacity: 1 }, exit: (d: number) => ({ x: d * -60, opacity: 0 }) }}
              initial="enter" animate="center" exit="exit">
              {isPending && Array.from({ length: 6 }, (_, i) => <FolderSkeleton key={i} />)}
              {dirs.map((d, i) => (
                <motion.button key={d} {...press} onClick={() => go(`${data!.path.replace(/[\\/]+$/, '')}/${d}`, 1)}
                  initial={{ opacity: 0 }} animate={{ opacity: 1, transition: { delay: Math.min(i, 12) * 0.02 } }}
                  className="flex min-h-12 w-full items-center gap-3 border-b border-line-soft px-3.5 text-left text-ink last:border-0">
                  <span className="text-muted"><Icon.Folder /></span>
                  <span className="flex-1 truncate text-[14.5px]">{d}</span>
                  <span className="text-muted"><Icon.Chevron /></span>
                </motion.button>
              ))}
              {files.map((f) => (
                <FileRow key={'f:' + f.name} url={fileUrl(base, `${data!.path.replace(/[\\/]+$/, '')}/${f.name}`)} name={f.name} size={f.size}
                  className="min-h-14 w-full border-b border-line-soft px-3.5 py-2 last:border-0" />
              ))}
              {data && !dirs.length && !files.length && <div className="p-4 text-[13px] text-muted">Empty folder.</div>}
            </motion.div>
          </AnimatePresence>
        </div>
        <div className="h-4" />
      </PullToRefresh>
      <div className="px-5 pt-3">
        <Button size="lg" className="w-full" disabled={!data} onClick={() => onPick(data!.path)}>
          Use {data ? (data.path === home ? 'home folder' : baseName(data.path)) : 'folder'}
        </Button>
      </div>
    </div>
  );
}
