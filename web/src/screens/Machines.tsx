import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { AnimatePresence, motion } from 'motion/react';
import { toast } from 'sonner';
import { useMachines, setMachines, useInfo, fetchInfo, normalizeUrl, machineName, ACCENTS, INSTALL, type Machine } from '@/machines';
import { OnlineDot } from '@/screens/Home';
import { Button } from '@/components/ui/button';
import { Sheet, press, spring, buzz } from '@/motion';
import * as Icon from '@/icons';
import { canNotify } from '@/notices';
import { setTheme, useThemePref, type ThemePref } from '@/theme';
import { cn } from '@/lib/utils';

const field = 'h-12 w-full rounded-2xl border border-field bg-surface px-3.5 text-[15px] text-ink transition-shadow outline-none focus:shadow-[0_0_0_2px_var(--color-clay)]';

export default function Machines() {
  const machines = useMachines((s) => s.machines);
  const [url, setUrl] = useState('');
  const [editing, setEditing] = useState<Machine | null>(null);
  const [perm, setPerm] = useState(canNotify ? Notification.permission : 'denied');

  const add = useMutation({
    mutationFn: async () => {
      const u = normalizeUrl(url, machines);
      if (machines.some((m) => m.url === u)) throw new Error('Already in your list');
      try { return { u, info: await fetchInfo(u) }; }
      catch { throw new Error(`No Relay server answered at ${new URL(u).host}`); }
    },
    onSuccess: ({ u, info }) => {
      buzz();
      setMachines((ms) => [...ms, { id: crypto.randomUUID().slice(0, 8), name: info.name, url: u, accent: ACCENTS[ms.length % ACCENTS.length] }]);
      setUrl(''); toast.success(`Added ${info.name}`, { duration: 1800 });
    },
  });

  return (
    <div className="relative flex h-full flex-col">
      <header className="flex items-center gap-1 px-2 pt-3 pb-1" style={{ paddingTop: 'max(12px, env(safe-area-inset-top))' }}>
        <motion.a href="#/" aria-label="Back" {...press} className="flex size-11 items-center justify-center text-ink"><Icon.Back /></motion.a>
        <h1 className="flex-1 font-serif text-[22px] font-semibold">Machines</h1>
      </header>

      <main className="no-scrollbar flex flex-1 flex-col gap-5 overflow-y-auto px-5 pt-2 pb-12 [&>*]:shrink-0">
        <motion.div layout className="overflow-hidden rounded-2xl border border-line bg-surface [&>*:not(:last-child)]:border-b [&>*]:border-line-soft">
          <AnimatePresence initial={false}>
            {machines.map((m, i) => <MachineRow key={m.id} m={m} i={i} onEdit={() => setEditing(m)} />)}
          </AnimatePresence>
        </motion.div>

        <section className="flex flex-col gap-2">
          <label htmlFor="add-url" className="section-label">Add a machine</label>
          <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); if (url.trim()) add.mutate(); }}>
            <input id="add-url" value={url} onChange={(e) => { setUrl(e.target.value); add.reset(); }} placeholder="box or box.tailnet.ts.net"
              autoCapitalize="off" autoCorrect="off" spellCheck={false} inputMode="url" className={field} />
            <Button size="lg" type="submit" disabled={!url.trim() || add.isPending} className="shrink-0">{add.isPending ? 'Checking…' : 'Add'}</Button>
          </form>
          <AnimatePresence>
            {add.isError && <motion.p initial={{ opacity: 0, y: -4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} className="px-1 text-[13px] text-bad">{add.error.message}</motion.p>}
          </AnimatePresence>
        </section>

        <Appearance />

        {canNotify && (
          <section className="flex flex-col gap-2">
            <h2 className="section-label">Notifications</h2>
            {perm === 'default'
              ? <Button size="lg" variant="outline" onClick={() => Notification.requestPermission().then(setPerm)}>Enable notifications</Button>
              : <p className="px-1 text-[13px] text-muted">{perm === 'granted'
                ? 'On. Approvals and finished turns notify you while this tab is open in the background.'
                : 'Blocked. Allow notifications for this site in your browser settings.'}</p>}
          </section>
        )}

        <section className="flex flex-col gap-2">
          <h2 className="section-label">Set up another computer</h2>
          <p className="px-1 text-[13px] text-muted">Run this in a terminal on the computer (macOS or Linux; Windows: see the README), then add the address it prints.</p>
          <CodeBox cmd={INSTALL} />
        </section>
      </main>

      <EditSheet m={editing} last={machines.length === 1} onClose={() => setEditing(null)} />
    </div>
  );
}

const THEMES: { v: ThemePref; label: string }[] = [{ v: 'system', label: 'System' }, { v: 'light', label: 'Light' }, { v: 'dark', label: 'Dark' }];

function Appearance() {
  const pref = useThemePref();
  return (
    <section className="flex flex-col gap-2">
      <h2 id="appearance" className="section-label">Appearance</h2>
      <div role="radiogroup" aria-labelledby="appearance" className="flex rounded-2xl border border-line bg-surface p-1">
        {THEMES.map((t) => (
          <motion.button key={t.v} role="radio" aria-checked={pref === t.v} {...press} onClick={() => { buzz(10); setTheme(t.v); }}
            className={cn('relative h-10 flex-1 rounded-xl text-[14px] font-medium transition-colors', pref === t.v ? 'text-ink' : 'text-muted')}>
            {pref === t.v && <motion.span layoutId="theme-pill" transition={spring} className="absolute inset-0 rounded-xl bg-sand" />}
            <span className="relative">{t.label}</span>
          </motion.button>
        ))}
      </div>
    </section>
  );
}

function MachineRow({ m, i, onEdit }: { m: Machine; i: number; onEdit: () => void }) {
  const info = useInfo(m);
  return (
    <motion.button layout {...press} onClick={onEdit}
      initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0, transition: { ...spring, delay: i * 0.04 } }} exit={{ opacity: 0, height: 0 }}
      className="flex min-h-16 w-full items-center gap-3 px-3.5 py-2.5 text-left text-ink">
      <span className="flex size-9 shrink-0 items-center justify-center rounded-[10px] text-[15px] font-semibold text-white" style={{ background: m.accent }}>
        {machineName(m)[0]?.toUpperCase()}
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex min-w-0 items-center gap-2 text-[14.5px] font-semibold"><span className="truncate">{machineName(m)}</span><OnlineDot on={info.isSuccess ? true : info.isError ? false : undefined} /></span>
        <span className="truncate font-mono text-[11.5px] text-muted">{new URL(m.url).host}</span>
      </span>
      <span className="text-[12px] text-muted">{info.isError ? 'Offline' : info.isSuccess ? 'Online' : ''}</span>
      <span className="text-muted"><Icon.Chevron /></span>
    </motion.button>
  );
}

function EditSheet({ m, last, onClose }: { m: Machine | null; last: boolean; onClose: () => void }) {
  const [name, setName] = useState('');
  const [shown, setShown] = useState<Machine | null>(null);
  if (m && m !== shown) { setShown(m); setName(machineName(m)); } // keep content during the close animation
  const save = () => { if (m && name.trim()) setMachines((ms) => ms.map((x) => (x.id === m.id ? { ...x, name: name.trim() } : x))); onClose(); };
  const remove = () => { buzz(); setMachines((ms) => ms.filter((x) => x.id !== m!.id)); toast(`Removed ${machineName(m!)}`, { duration: 1800 }); onClose(); };
  return (
    <Sheet open={!!m} onOpenChange={(o) => !o && onClose()} title={shown ? machineName(shown) : 'Machine'}>
      <form className="flex flex-col gap-3 px-5" onSubmit={(e) => { e.preventDefault(); save(); }}>
        <label htmlFor="m-name" className="section-label">Name</label>
        <input id="m-name" value={name} onChange={(e) => setName(e.target.value)} className={field} />
        <p className="px-1 font-mono text-[11.5px] text-muted">{shown?.url}</p>
        <Button size="lg" type="submit" disabled={!name.trim()}>Save</Button>
        <Button size="lg" type="button" variant="outline" disabled={last} onClick={remove} className="text-bad">
          {last ? 'Your only machine can\'t be removed' : 'Remove machine'}
        </Button>
      </form>
    </Sheet>
  );
}

/** A shell command with a copy button. */
export function CodeBox({ cmd }: { cmd: string }) {
  return (
    <div className="flex items-start gap-2 rounded-2xl bg-code shadow-[inset_0_0_0_1px_var(--color-code-line)] p-3.5">
      <code className="min-w-0 flex-1 font-mono text-[12px] leading-relaxed break-all text-code-ink">{cmd}</code>
      <motion.button {...press} aria-label="Copy command" className="-m-1.5 flex size-10 shrink-0 items-center justify-center text-code-ink"
        onClick={() => navigator.clipboard.writeText(cmd).then(() => { buzz(10); toast.success('Copied', { duration: 1500 }); }, () => toast.error('Copy failed'))}>
        <Icon.Copy />
      </motion.button>
    </div>
  );
}
