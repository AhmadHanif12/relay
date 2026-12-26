import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { motion } from 'motion/react';
import { toast } from 'sonner';
import { relay, type PR, type PRInfo, type Push } from '@/api';
import { PickerRow } from '@/components/pickers';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { Skeleton, buzz, press } from '@/motion';
import * as Icon from '@/icons';

/** Push and pull request of the branch checked out in `dir`. pr refreshes while its checks run and this is on screen. */
export function useShip(base: string, dir: string | null | undefined, on: boolean) {
  const api = relay(base), enabled = on && !!dir;
  const push = useQuery({ queryKey: [base, 'git', dir, 'push'], queryFn: () => api.pushInfo(dir!), enabled, staleTime: 0, retry: false });
  const pr = useQuery({ queryKey: [base, 'git', dir, 'pr'], queryFn: () => api.prInfo(dir!), enabled, staleTime: 0, retry: false,
    // No checks yet: they take a moment to appear, or there's no CI at all, so that's not waited for forever.
    refetchInterval: (q) => { const c = q.state.data?.pr?.checks; return c && (c.pending || (!c.total && q.state.dataUpdateCount < 15)) ? 20_000 : false; } });
  return { push, pr };
}
type Ship = ReturnType<typeof useShip>;

const commits = (n: number) => `${n} commit${n === 1 ? '' : 's'}`;
const checksLine = ({ total, pending, failed }: PR['checks']) =>
  !total ? 'No checks yet' : failed.length ? `${failed.length} of ${total} checks failed${pending ? `, ${pending} running` : ''}` : pending ? `${total - pending} of ${total} checks done` : `All ${total} checks passed`;
const tone = ({ total, pending, failed }: PR['checks']) => (failed.length ? 'text-bad' : pending ? 'text-amber' : total ? 'text-ok' : 'text-muted');

export function ShipRows({ ship: { push, pr }, onPush, onPr }: { ship: Ship; onPush: () => void; onPr: () => void }) {
  const p = push.data, i = pr.data;
  if (push.error) return <p className="text-[13px] text-muted">{push.error.message}</p>;
  if (!p) return <Skeleton className="h-14 w-full shrink-0" />;
  const todo = p.isNew || p.ahead > 0;
  return (
    <section className="flex shrink-0 flex-col gap-2">
      <div className="overflow-hidden rounded-2xl border border-line bg-surface">
        {todo ? <PickerRow label="Push" hint={`To ${p.remote}/${p.branch}${p.behind ? `, which has ${commits(p.behind)} you don't` : ''}`} value={p.ahead ? commits(p.ahead) : 'New branch'} onClick={onPush} />
          : <p className="border-b border-line-soft px-3.5 py-3 text-[13px] text-muted last:border-0">{p.behind ? `${p.remote}/${p.branch} has ${commits(p.behind)} you don't` : `Pushed to ${p.remote}/${p.branch}`}</p>}
        {i?.pr ? (
          <motion.a {...press} href={i.pr.url} target="_blank" rel="noreferrer" data-testid="pr" className="flex min-h-14 items-center gap-3 px-3.5 py-2.5 text-ink">
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="truncate text-[14.5px] font-medium">#{i.pr.number} {i.pr.title}</span>
              <span className={cn('text-[12.5px]', tone(i.pr.checks))}>{i.pr.draft && 'Draft · '}{checksLine(i.pr.checks)}</span>
              {!!i.pr.checks.failed.length && <span className="truncate text-[12px] text-muted">{i.pr.checks.failed.join(', ')}</span>}
            </span>
            <span className="text-muted"><Icon.Chevron /></span>
          </motion.a>
        ) : i && !i.isBase && (todo ? <p className="px-3.5 py-3 text-[13px] text-muted">Push to open a pull request</p>
          : <PickerRow label="Create pull request" hint={`In ${i.repo}`} value="" onClick={onPr} />)}
        {pr.isPending && <div className="px-3.5 py-4"><Skeleton className="h-4 w-1/2" /></div>}
      </div>
      {pr.error && <p className="text-[12.5px] text-muted">{pr.error.message}</p>}
    </section>
  );
}

const Failed = ({ e }: { e: Error | null }) => e && <p role="alert" className="max-h-60 overflow-y-auto text-[13px] break-words whitespace-pre-wrap text-bad">{e.message}</p>;

export function PushConfirm({ base, dir, sid, p, onDone }: { base: string; dir: string; sid: string; p: Push; onDone: () => void }) {
  const qc = useQueryClient();
  const push = useMutation({
    mutationFn: () => relay(base).push(dir, sid, p),
    onSuccess: () => { buzz(15); toast.success(`Pushed to ${p.remote}/${p.branch}`); onDone(); },
    onSettled: () => { qc.invalidateQueries({ queryKey: [base, 'git', dir] }); },
  });
  return (
    <div className="flex min-h-0 flex-col gap-3 overflow-y-auto px-5">
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 rounded-2xl border border-line bg-surface px-3.5 py-3 text-[13px] [&_dd]:font-mono [&_dd]:text-[12px] [&_dd]:break-all [&_dt]:text-muted">
        <dt>Remote</dt><dd>{p.remote}<br />{p.url}</dd>
        <dt>Branch</dt><dd>{p.branch}{p.isNew && ' (new there)'}</dd>
        <dt>Commit</dt><dd>{p.head.slice(0, 7)}{p.ahead > 0 && `, ${commits(p.ahead)} to push`}</dd>
      </dl>
      {p.isDefault && <p className="rounded-2xl border border-amber-line bg-amber-tint px-3.5 py-3 text-[13.5px] text-amber">{p.branch} is the default branch. This pushes straight to it, without a pull request.</p>}
      <Failed e={push.error} />
      <div className="flex shrink-0 gap-2">
        <Button size="lg" variant="outline" className="flex-1" onClick={onDone}>Cancel</Button>
        <Button size="lg" className="flex-1" disabled={push.isPending} onClick={() => push.mutate()}>{push.isPending ? 'Pushing…' : `Push to ${p.isDefault ? p.branch : p.remote}`}</Button>
      </div>
    </div>
  );
}

const FIELD = 'w-full rounded-2xl border border-field bg-surface px-3.5 py-3 text-[15px] leading-[1.4] text-ink outline-none focus:shadow-[0_0_0_2px_var(--color-clay)]';
export function PrForm({ base, dir, sid, p, info, onDone }: { base: string; dir: string; sid: string; p: Push; info: PRInfo; onDone: () => void }) {
  const qc = useQueryClient();
  // As it was when opened: a refresh behind the form changes neither what's typed nor what's confirmed.
  const [first] = useState({ p, info });
  const [title, setTitle] = useState(info.title);
  const [body, setBody] = useState(info.body);
  const [into, setInto] = useState(info.bases[0] ?? '');
  const [draft, setDraft] = useState(false);
  const create = useMutation({
    mutationFn: () => relay(base).createPr(dir, sid, first.p, { base: into, title, body, draft }),
    onSuccess: (r) => {
      buzz(15); toast.success(r.existing ? `#${r.pr.number} was already open` : `Opened #${r.pr.number}`);
      qc.setQueryData([base, 'git', dir, 'pr'], { ...first.info, pr: r.pr }); onDone();
    },
  });
  return (
    <form className="flex min-h-0 flex-col gap-3 overflow-y-auto px-5 pt-0.5" onSubmit={(e) => { e.preventDefault(); if (title.trim()) create.mutate(); }}>
      <label className="flex flex-col gap-1 text-[12.5px] text-muted">Title<input className={FIELD} value={title} maxLength={256} onChange={(e) => setTitle(e.target.value)} /></label>
      <label className="flex flex-col gap-1 text-[12.5px] text-muted">Description<textarea className={cn(FIELD, 'resize-none')} rows={7} value={body} onChange={(e) => setBody(e.target.value)} /></label>
      <label className="flex flex-col gap-1 text-[12.5px] text-muted">Merge {first.p.branch} into, in {first.info.repo}
        <select className={FIELD} value={into} onChange={(e) => setInto(e.target.value)}>{first.info.bases.map((b) => <option key={b}>{b}</option>)}</select></label>
      <label className="flex min-h-11 items-center gap-3 text-[14.5px] text-ink"><input type="checkbox" className="size-5 accent-clay" checked={draft} onChange={(e) => setDraft(e.target.checked)} />Draft</label>
      <Failed e={create.error} />
      <Button size="lg" type="submit" className="shrink-0" disabled={!title.trim() || !into || create.isPending}>{create.isPending ? 'Creating…' : draft ? 'Create draft' : 'Create pull request'}</Button>
    </form>
  );
}

/** relay_checks: how CI ended on something pushed from here. sent: Fix it was used. */
export type Checks = { k: 'checks'; seq: number; branch: string; sha: string; pr?: number; url: string; ok: boolean; failed: string[]; total: number; sent?: boolean };
export function ChecksCard({ c, base, sid }: { c: Checks; base: string; sid: string }) {
  const fix = useMutation({ mutationFn: () => relay(base).fixChecks(sid, c.seq), onSuccess: () => buzz(15), onError: (e) => toast.error(`Couldn't send it: ${e.message}`) });
  return (
    <div className="flex flex-col gap-2 rounded-[14px] border border-line bg-surface px-3 py-2.5">
      <a href={/^https:\/\//.test(c.url) ? c.url : undefined} target="_blank" rel="noreferrer" className="flex flex-col gap-0.5 text-ink">
        <span className={cn('text-[13px] font-semibold', c.ok ? 'text-ok' : 'text-bad')}>{c.ok ? 'All checks passed' : 'Checks failed'}</span>
        <span className="truncate font-mono text-[11.5px] text-muted">{c.pr ? `#${c.pr} · ` : ''}{c.branch} · {c.sha.slice(0, 7)}</span>
        {!c.ok && <span className="text-[13px] break-words">{c.failed.join(', ')}</span>}
      </a>
      {!c.ok && (c.sent ? <span className="text-[12.5px] text-muted">Sent to the session to fix</span>
        : <Button variant="outline" className="h-9 text-[13px]" disabled={fix.isPending || fix.isSuccess} onClick={() => fix.mutate()}>{fix.isPending ? 'Getting the log…' : 'Fix it'}</Button>)}
    </div>
  );
}
