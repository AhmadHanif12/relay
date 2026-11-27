import { useQuery } from '@tanstack/react-query';
import { api, useHome, modelLabel, type Session } from '@/api';
import { ago, tilde } from '@/lib/utils';
import * as Icon from '@/icons';

export default function Home() {
  const home = useHome();
  const { data: sessions = [], isError } = useQuery({ queryKey: ['sessions'], queryFn: api.sessions, refetchInterval: 4000 });
  const running = sessions.filter((s) => s.status === 'running');
  const recent = sessions.filter((s) => s.status !== 'running');

  return (
    <div className="relative flex h-full flex-col">
      <header className="flex items-center gap-2 px-5 pt-5 pb-3" style={{ paddingTop: 'max(20px, env(safe-area-inset-top))' }}>
        <span className="text-clay"><Icon.Spark size={24} /></span>
        <h1 className="font-serif text-[26px] font-semibold tracking-tight">Relay</h1>
      </header>

      <main className="no-scrollbar flex flex-1 flex-col gap-5 overflow-y-auto px-5 pb-32 [&>*]:shrink-0">
        {isError && <p className="rounded-2xl border border-[#F0C9B4] bg-white p-4 text-[13px] text-bad">Can't reach the Alienware.</p>}
        <section className="flex flex-col gap-2">
          <h2 className="section-label">Running</h2>
          <List>
            {running.map((s) => <Row key={s.id} s={s} home={home} />)}
            {!running.length && <div className="p-4 text-[13px] text-muted">Nothing running on this machine.</div>}
          </List>
        </section>
        {!!recent.length && (
          <section className="flex flex-col gap-2">
            <h2 className="section-label">Recent</h2>
            <List>{recent.map((s) => <Row key={s.id} s={s} home={home} />)}</List>
          </section>
        )}
      </main>

      <a href="#/new" className="absolute right-5 flex h-13 items-center gap-2 rounded-full bg-rust pr-5 pl-4 text-[15px] font-semibold text-white shadow-[0_6px_20px_rgba(180,83,47,.35)]"
        style={{ bottom: 'max(28px, calc(env(safe-area-inset-bottom) + 12px))' }}>
        <Icon.Plus />New session
      </a>
    </div>
  );
}

const List = ({ children }: { children: React.ReactNode }) => (
  <div className="overflow-hidden rounded-2xl border border-line bg-white [&>*:not(:last-child)]:border-b [&>*]:border-line-soft">{children}</div>
);

function Row({ s, home }: { s: Session; home?: string }) {
  const run = s.status === 'running';
  return (
    <a href={`#/s/${s.id}`} className="flex min-h-[64px] items-center gap-3 p-3.5 text-ink">
      <span className={`flex size-9 shrink-0 items-center justify-center rounded-[10px] ${run ? 'bg-[#FBEAE1] text-rust' : 'bg-paper text-muted'}`}>
        {run ? <span className="pulse-soft"><Icon.Spark size={18} /></span> : <Icon.Chat />}
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className={`truncate text-[14.5px] ${run ? 'font-semibold' : 'font-medium'}`}>{s.title}</span>
        <span className="truncate font-mono text-[11.5px] text-muted">{tilde(s.cwd, home)}</span>
        {s.status === 'error' && <span className="text-[12.5px] text-bad">Stopped with an error</span>}
      </div>
      <div className="flex shrink-0 flex-col items-end gap-1">
        <span className="rounded-full bg-paper px-2 py-0.5 text-[11.5px] font-medium text-body">{modelLabel(s.model)}</span>
        <span className="text-xs text-muted tabular-nums">{ago(s.updated_at)}</span>
      </div>
    </a>
  );
}
