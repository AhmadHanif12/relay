import { useState, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AnimatePresence, motion } from 'motion/react';
import { toast } from 'sonner';
import { relay, useHome, type ApiError, type GitFile, type Session } from '@/api';
import { PrForm, PushConfirm, ShipRows, useShip } from '@/components/ship';
import { Options, PickerRow } from '@/components/pickers';
import { Button } from '@/components/ui/button';
import { Browser } from '@/screens/NewSession';
import { CodeBox } from '@/screens/Machines';
import { useChat } from '@/store';
import { baseName, cn, tilde } from '@/lib/utils';
import { Sheet, Skeleton, buzz, press, soft } from '@/motion';
import * as Icon from '@/icons';

/** One turn's file changes (relay_changes), with what was done to them since (relay_changes_done). */
export type Changes = {
  k: 'changes'; seq: number; root: string; from: string; to: string; files: GitFile[]; truncated?: boolean;
  done?: { action: 'reverted' | 'committed'; commit?: string };
};

const totals = (files: GitFile[], truncated?: boolean) => {
  const n = (k: 'add' | 'del') => files.reduce((s, f) => s + (f[k] ?? 0), 0);
  return `${files.length}${truncated ? '+' : ''} file${files.length === 1 ? '' : 's'} changed · +${n('add')} −${n('del')}`;
};
const STATUS = { A: 'text-ok', D: 'text-bad', M: 'text-amber', R: 'text-muted' };

function FileList({ files, onOpen }: { files: GitFile[]; onOpen: (f: GitFile) => void }) {
  return files.map((f) => (
    <motion.button key={f.path} {...press} onClick={() => onOpen(f)}
      className="flex min-h-11 w-full items-center gap-2.5 border-b border-line-soft px-3 py-1.5 text-left text-ink last:border-0">
      <span className={cn('w-3 shrink-0 font-mono text-[12px] font-semibold', STATUS[f.status])}>{f.status}</span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="truncate font-mono text-[12px]" dir="rtl" title={f.path}>{'‎' + f.path}</span>
        {f.old && <span className="truncate font-mono text-[11px] text-muted">from {f.old}</span>}
      </span>
      <span className="shrink-0 font-mono text-[11.5px] tabular-nums">
        {f.add === null ? <span className="text-muted">binary</span> : <><span className="text-ok">+{f.add}</span> <span className="text-bad">−{f.del}</span></>}
      </span>
    </motion.button>
  ));
}

/** Diff lines from the first hunk on: git's header lines are noise on a phone. Keeps "Binary files differ" and the truncation note. */
const hunks = (diff: string) => {
  const lines = diff.replace(/\n$/, '').split('\n');
  const at = lines.findIndex((l) => l.startsWith('@@'));
  const out = at < 0 ? lines.filter((l) => /^(Binary|…)/.test(l)) : [...lines.slice(0, at).filter((l) => l.startsWith('Binary')), ...lines.slice(at)];
  return out.length ? out : ['(no textual changes)'];
};

/** Unified diff of one file: colored +/− lines, monospace, scrolls sideways. */
function DiffView({ base, dir, path, from, to, back }: { base: string; dir: string; path: string; from?: string; to?: string; back?: ReactNode }) {
  const { data, error } = useQuery({ queryKey: [base, 'diff', dir, path, from, to], queryFn: () => relay(base).diff(dir, path, from, to) });
  if (error) return <p className="px-5 text-[13px] text-bad">Couldn't load the diff: {error.message}</p>;
  if (data === undefined) return <div className="flex flex-col gap-2 px-5"><Skeleton className="h-4 w-2/3" /><Skeleton className="h-4 w-1/2" /></div>;
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2 px-5">
      {path.includes('/') && <span className="-mt-2 truncate font-mono text-[11.5px] text-muted">{path}</span>}
      {back && <div className="-mx-5 -mb-1">{back}</div>}
      <pre data-testid="diff" className="m-0 min-h-0 overflow-auto rounded-[10px] bg-paper py-2 font-mono text-[11.5px] leading-normal text-body [font-variant-ligatures:none]">
        <div className="inline-block min-w-full">
          {hunks(data).map((l, i) => (
            <div key={i} className={cn('px-3 whitespace-pre',
              /^(Binary|…|\(no textual)/.test(l) ? 'text-muted'
                : l.startsWith('@@') ? 'bg-sand text-muted' : l.startsWith('+') ? 'bg-ok-tint text-ok' : l.startsWith('-') ? 'bg-bad-tint text-bad' : '')}>{l || ' '}</div>
          ))}
        </div>
      </pre>
    </div>
  );
}

function CommitForm({ initial, busy, onCommit }: { initial: string; busy: boolean; onCommit: (m: string) => void }) {
  const [v, setV] = useState(initial);
  const t = v.trim();
  return (
    <form className="flex flex-col gap-3 px-5" onSubmit={(e) => { e.preventDefault(); if (t) onCommit(t); }}>
      <label htmlFor="commit-msg" className="sr-only">Commit message</label>
      <textarea id="commit-msg" autoFocus rows={3} value={v} onChange={(e) => setV(e.target.value)} placeholder="Commit message"
        className="w-full resize-none rounded-2xl border border-field bg-surface px-3.5 py-3 text-[15px] leading-[1.4] text-ink transition-shadow outline-none focus:shadow-[0_0_0_2px_var(--color-clay)]" />
      <Button size="lg" type="submit" disabled={!t || busy}>{busy ? 'Committing…' : 'Commit'}</Button>
    </form>
  );
}

const Back = ({ onClick, label = 'Back' }: { onClick: () => void; label?: string }) => (
  <button onClick={onClick} className="-mt-2 flex h-9 shrink-0 items-center gap-1 self-start px-4 text-[13.5px] font-medium text-rust-ink"><Icon.Back />{label}</button>
);

export function useSecondOpinion(base: string, sid: string) {
  return useMutation({
    mutationFn: (seq?: number) => relay(base).secondOpinion(sid, seq),
    onSuccess: () => { buzz(10); toast.success('Asked for a second opinion', { duration: 2000 }); },
    onError: (e) => toast.error(`Couldn't start a second opinion: ${e.message}`),
  });
}

/** Chat card for one turn's changes: counts, file list, diff, Revert / Commit / Second opinion. */
export function ChangesCard({ c, base, sid, cwd, title }: { c: Changes; base: string; sid: string; cwd?: string; title?: string }) {
  const api = relay(base);
  const home = useHome(base);
  const [open, setOpen] = useState(false);
  const [sheet, setSheet] = useState<GitFile | 'revert' | 'commit' | null>(null);
  const [conflicts, setConflicts] = useState<string[]>([]);
  const second = useSecondOpinion(base, sid);
  const revert = useMutation({
    mutationFn: () => api.revert(sid, c.seq),
    onSuccess: () => { buzz(15); setSheet(null); },
    onError: (e: ApiError) => (e.conflicts?.length ? setConflicts(e.conflicts) : toast.error(`Couldn't revert: ${e.message}`)),
  });
  const commit = useMutation({
    mutationFn: (m: string) => api.commitTurn(sid, c.seq, m),
    onSuccess: () => { buzz(15); setSheet(null); },
    onError: (e) => toast.error(`Couldn't commit: ${e.message}`),
  });
  const close = (o: boolean) => { if (!o) { setSheet(null); setTimeout(() => setConflicts([]), 300); } };
  const n = c.files.length;
  return (
    <div className="overflow-hidden rounded-[14px] border border-line bg-surface">
      <motion.button whileTap={{ scale: 0.985 }} onClick={() => setOpen(!open)} aria-expanded={open} className="flex min-h-11 w-full items-center gap-2.5 px-3 py-2 text-left text-ink">
        <span className="flex size-[26px] shrink-0 items-center justify-center rounded-lg bg-paper text-muted"><Icon.File /></span>
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-[13px] font-semibold">{totals(c.files, c.truncated)}</span>
          {cwd && c.root !== cwd && <span className="truncate font-mono text-[11.5px] text-muted">in {tilde(c.root, home)}</span>}
          {c.done && <span className="text-[12px] font-medium text-ok">{c.done.action === 'reverted' ? 'Reverted' : `Committed ${c.done.commit ?? ''}`.trim()}</span>}
        </span>
        <motion.span animate={{ rotate: open ? 90 : 0 }} className="text-muted"><Icon.Chevron /></motion.span>
      </motion.button>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div key="files" initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={soft}
            className="max-h-72 overflow-y-auto border-t border-sand">
            <FileList files={c.files} onOpen={setSheet} />
          </motion.div>
        )}
      </AnimatePresence>
      {!c.done && (
        <div className="flex gap-2 border-t border-sand px-3 py-2">
          <Button variant="outline" className="h-9 flex-1 px-2 text-[13px]" onClick={() => setSheet('revert')}>Revert</Button>
          <Button variant="outline" className="h-9 flex-1 px-2 text-[13px]" onClick={() => setSheet('commit')}>Commit</Button>
          <Button variant="outline" className="h-9 flex-[1.4] px-2 text-[13px]" disabled={second.isPending} onClick={() => second.mutate(c.seq)}>Second opinion</Button>
        </div>
      )}
      <Sheet open={sheet !== null} onOpenChange={close} tall={typeof sheet === 'object' && sheet !== null}
        title={sheet === 'revert' ? (conflicts.length ? 'Changed since this turn' : 'Revert changes?') : sheet === 'commit' ? 'Commit this turn' : baseName(sheet?.path ?? '')}>
        {sheet === 'revert' && (conflicts.length ? (
          <div className="flex flex-col gap-3 px-5">
            <p className="text-[14px] text-body">These files were edited after this turn, so reverting would lose that work. Nothing was changed.</p>
            <ul data-testid="conflicts" className="overflow-hidden rounded-2xl border border-line bg-surface">
              {conflicts.map((f) => <li key={f} className="truncate border-b border-line-soft px-3.5 py-2.5 font-mono text-[12px] text-ink last:border-0">{f}</li>)}
            </ul>
            <Button size="lg" variant="outline" onClick={() => close(false)}>OK</Button>
          </div>
        ) : (
          <div className="flex flex-col gap-3 px-5">
            <p className="text-[14px] text-body">Puts {n === 1 ? 'this file' : `these ${n} files`} back the way they were before this turn. Files it created are deleted.</p>
            <div className="flex gap-2">
              <Button size="lg" variant="outline" className="flex-1" onClick={() => close(false)}>Cancel</Button>
              <Button size="lg" className="flex-1 bg-bad hover:bg-bad/90" disabled={revert.isPending} onClick={() => revert.mutate()}>{revert.isPending ? 'Reverting…' : 'Revert'}</Button>
            </div>
          </div>
        ))}
        {sheet === 'commit' && <CommitForm initial={title ?? ''} busy={commit.isPending} onCommit={(m) => commit.mutate(m)} />}
        {typeof sheet === 'object' && sheet && <DiffView base={base} dir={c.root} path={sheet.path} from={c.from} to={c.to} />}
      </Sheet>
    </div>
  );
}

/** Files one Bash call changed (relay_tool_changes), inside its tool card: tap one for its diff. */
export type CallChanges = { root: string; from: string; to: string; files: GitFile[]; truncated?: boolean };
export function CallFiles({ c, base }: { c: CallChanges; base: string }) {
  const [file, setFile] = useState<GitFile | null>(null);
  return (
    <>
      <FileList files={c.files} onOpen={setFile} />
      <Sheet open={!!file} onOpenChange={(o) => !o && setFile(null)} tall title={baseName(file?.path ?? '')}>
        {file && <DiffView base={base} dir={c.root} path={file.path} from={c.from} to={c.to} />}
      </Sheet>
    </>
  );
}

/** Uncommitted changes (or all on the branch, with push and pull request) of the session's repo, or of a worktree / folder the user points it at (remembered per session). */
export function ChangesSheet({ base, session, open, onOpenChange }: { base: string; session: Session; open: boolean; onOpenChange: (o: boolean) => void }) {
  const api = relay(base);
  const home = useHome(base);
  const qc = useQueryClient();
  const key = `relay.changesDir.${session.id}`;
  const [dir, setDirState] = useState(() => { try { return localStorage.getItem(key) || session.cwd; } catch { return session.cwd; } });
  const setDir = (d: string) => { setDirState(d); try { localStorage.setItem(key, d); } catch { /* private mode */ } setView('list'); };
  const [view, setView] = useState<GitFile | 'list' | 'where' | 'browse' | 'commit' | 'push' | 'pr'>('list');
  const [all, setAll] = useState(false); // the whole branch against its base
  const { data, error, isPending } = useQuery({ queryKey: [base, 'git', dir], queryFn: () => api.git(dir), enabled: open, staleTime: 0 });
  const ship = useShip(base, data?.root, open);
  const root = data?.root ?? dir, info = ship.pr.data, prBase = info?.pr?.base;
  const branch = useQuery({ queryKey: [base, 'git', root, 'branch', prBase], queryFn: () => api.branchChanges(root, prBase), enabled: open && all && !!data?.root, staleTime: 0, retry: false });
  const shown = all ? branch.data : data;
  const commit = useMutation({
    mutationFn: (m: string) => api.commitAll(data?.root ?? dir, m),
    onSuccess: (r) => { buzz(15); toast.success(`Committed ${r.commit}`); setView('list'); qc.invalidateQueries({ queryKey: [base, 'git'] }); },
    onError: (e) => toast.error(`Couldn't commit: ${e.message}`),
  });
  // The session's own folder stays one tap away, even after browsing to a non-repo or to a folder that's since gone.
  const places = [
    ...(data?.worktrees ?? []).map((w) => ({ key: w.path, label: `${baseName(w.path)}${w.branch ? ` · ${w.branch}` : ''}`, desc: tilde(w.path, home) })),
    ...(dir !== session.cwd && !data?.worktrees.some((w) => w.path === session.cwd) ? [{ key: session.cwd, label: `${baseName(session.cwd)} · session folder`, desc: tilde(session.cwd, home) }] : []),
  ];
  const title = view === 'where' || view === 'browse' ? 'Which folder' : view === 'commit' ? 'Commit all' : view === 'push' ? 'Push?' : view === 'pr' ? 'New pull request' : typeof view === 'object' ? baseName(view.path) : 'Changes';
  return (
    <Sheet open={open} onOpenChange={(o) => { onOpenChange(o); if (!o) setTimeout(() => setView('list'), 300); }} title={title} tall handleOnly={view === 'browse'}>
      {view === 'list' && (
        <div className="no-scrollbar flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-5">
          <div className="shrink-0 overflow-hidden rounded-2xl border border-line bg-surface">
            <PickerRow label={data?.root ? baseName(data.root) : baseName(dir)} hint={tilde(data?.root ?? dir, home)} value={data?.branch ?? ''} onClick={() => setView('where')} />
          </div>
          {error ? <p className="text-[13px] text-bad">Couldn't load changes: {error.message}</p>
            : isPending ? <div className="flex flex-col gap-2"><Skeleton className="h-11 w-full" /><Skeleton className="h-11 w-full" /></div>
            : !data.root ? <p className="text-[13px] text-muted">This folder isn't in a git repository. Tap above to pick another folder.</p>
            : <>
              <ShipRows ship={ship} onPush={() => setView('push')} onPr={() => setView('pr')} />
              <div role="group" aria-label="Which changes" className="flex shrink-0 rounded-xl bg-paper p-1">
                {[false, true].map((v) => <button key={String(v)} aria-pressed={all === v} onClick={() => setAll(v)}
                  className={cn('h-9 flex-1 rounded-lg text-[13px] font-medium', all === v ? 'bg-surface text-ink' : 'text-muted')}>{v ? 'All on this branch' : 'Uncommitted'}</button>)}
              </div>
              {all && branch.error ? <p className="text-[13px] text-bad">{branch.error.message}</p>
                : !shown ? <Skeleton className="h-11 w-full shrink-0" />
                : !shown.files.length ? <p className="py-6 text-center text-[13.5px] text-muted">{all ? `Nothing different from ${branch.data!.base}` : 'No uncommitted changes'}</p>
                : <section className="flex flex-col gap-2">
                  <h2 className="section-label">{totals(shown.files, shown.truncated)}</h2>
                  {all && <p className="text-[12.5px] text-muted">Since {branch.data!.base}: {branch.data!.commits} commit{branch.data!.commits === 1 ? '' : 's'}, and what isn't committed yet</p>}
                  <div className="overflow-hidden rounded-2xl border border-line bg-surface"><FileList files={shown.files} onOpen={setView} /></div>
                </section>}
              {!all && !!data.files.length && <Button size="lg" className="shrink-0" onClick={() => setView('commit')}>Commit all</Button>}
            </>}
        </div>
      )}
      {view !== 'list' && typeof view !== 'object' && <Back onClick={() => setView(view === 'browse' ? 'where' : 'list')} label={view === 'browse' ? 'Worktrees' : 'Changes'} />}
      {view === 'where' && <>
        {!!places.length && <Options value={data?.root ?? ''} onPick={setDir} options={places} />}
        <motion.button {...press} onClick={() => setView('browse')} className="mx-5 mt-3 flex min-h-12 items-center gap-3 rounded-2xl border border-line bg-surface px-3.5 text-left font-medium text-rust-ink">
          <Icon.Folder />Browse…
        </motion.button>
      </>}
      {view === 'browse' && <Browser base={base} start={dir} onPick={setDir} />}
      {view === 'commit' && <CommitForm initial={session.title} busy={commit.isPending} onCommit={(m) => commit.mutate(m)} />}
      {view === 'push' && ship.push.data && <PushConfirm base={base} dir={root} sid={session.id} p={ship.push.data} onDone={() => setView('list')} />}
      {view === 'pr' && ship.push.data && info && <PrForm base={base} dir={root} sid={session.id} p={ship.push.data} info={info} onDone={() => setView('list')} />}
      {typeof view === 'object' && data?.root && <DiffView base={base} dir={data.root} path={view.path} from={all ? branch.data?.from : undefined} to={all ? branch.data?.to : undefined} back={<Back onClick={() => setView('list')} label="Changes" />} />}
    </Sheet>
  );
}

const previewError = (e: ApiError) =>
  toast.error(e.fix ? e.message : `Couldn't open the preview: ${e.message}`, e.fix ? {
    description: <span className="font-mono text-[12px]">{e.fix}</span>, duration: 20_000,
    action: { label: 'Copy fix', onClick: () => navigator.clipboard.writeText(e.fix!).then(() => toast.success('Copied', { duration: 1500 })) },
  } : undefined);

/** Opens a dev server on this machine through a tailnet-only preview URL, keeping the link's path and query. */
export async function openPreview(base: string, link: string) {
  const u = new URL(link);
  const w = window.open('', '_blank'); // now, inside the tap: after the await, popup blockers would refuse it
  try {
    const { url } = await relay(base).sharePreview(+u.port);
    const to = url.replace(/\/+$/, '') + u.pathname + u.search + u.hash; // pathname always starts with '/'
    if (w) w.location.href = to; else location.href = to;
  } catch (e) { w?.close(); previewError(e as ApiError); }
}

/** Localhost links in chat: the open chat's machine is the one running the dev server. */
export const openLocalLink = (link: string) => {
  const s = useChat.getState().sessionId;
  if (s) { buzz(10); openPreview(s.slice(0, s.lastIndexOf('|')), link); }
};

export function PreviewSheet({ base, open, onOpenChange }: { base: string; open: boolean; onOpenChange: (o: boolean) => void }) {
  const { data, error, isPending } = useQuery({ queryKey: [base, 'previews'], queryFn: () => relay(base).previews(), enabled: open, staleTime: 0 });
  return (
    <Sheet open={open} onOpenChange={onOpenChange} title="Preview">
      <div className="no-scrollbar flex min-h-0 flex-col gap-3 overflow-y-auto px-5">
        <p className="text-[13px] text-muted">Dev servers running on this computer. Open one on this device over your tailnet.</p>
        {data?.fix ? <><p className="text-[13px] text-body">Previews need a one-time setup on this computer:</p><CodeBox cmd={data.fix} /></>
          : data?.error && <p className="text-[13px] text-bad">{data.error}</p>}
        {error ? <p className="text-[13px] text-bad">Couldn't list servers: {error.message}</p>
          : isPending ? <Skeleton className="h-14 w-full" />
          : !data.ports.length ? <p className="py-6 text-center text-[13.5px] text-muted">No dev servers running</p>
          : (
            <div className="overflow-hidden rounded-2xl border border-line bg-surface">
              {data.ports.map((p) => (
                <div key={p.port} className="flex min-h-14 items-center gap-2 border-b border-line-soft px-3.5 py-2 last:border-0">
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="truncate text-[14.5px] font-medium text-ink">{p.name || 'Server'}</span>
                    <span className="font-mono text-[12px] text-muted">:{p.port}</span>
                  </span>
                  <Button variant="outline" className="h-9 px-3 text-[13px]" onClick={() => openPreview(base, `http://localhost:${p.port}/`)}>Open</Button>
                </div>
              ))}
            </div>
          )}
      </div>
    </Sheet>
  );
}
