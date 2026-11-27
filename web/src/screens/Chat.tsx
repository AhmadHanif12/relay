import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, useHome, modelLabel, modeLabel } from '@/api';
import { useChat, openSession, closeSession, type RelayEvent } from '@/store';
import { Button } from '@/components/ui/button';
import { cn, tilde } from '@/lib/utils';
import * as Icon from '@/icons';

type Tool = { k: 'tool'; id: string; name: string; input: any; result?: { text: string; error: boolean } };
type Item = { k: 'user'; text: string } | { k: 'text'; text: string } | Tool | { k: 'note'; text: string; bad?: boolean };

const blockText = (c: any): string =>
  typeof c === 'string' ? c : Array.isArray(c) ? c.map((b) => (b.type === 'text' ? b.text : `[${b.type}]`)).join('\n') : JSON.stringify(c);

function toItems(events: RelayEvent[]): Item[] {
  const items: Item[] = [];
  const tools = new Map<string, Tool>();
  for (const { type, data } of events) {
    if (type === 'relay_prompt') items.push({ k: 'user', text: data.text });
    else if (type === 'relay_partial_text') items.push({ k: 'text', text: data.text });
    else if (type === 'assistant' && !data.parent_tool_use_id) {
      for (const b of data.message.content) {
        if (b.type === 'text' && b.text.trim()) items.push({ k: 'text', text: b.text });
        else if (b.type === 'tool_use') { const t: Tool = { k: 'tool', id: b.id, name: b.name, input: b.input }; tools.set(b.id, t); items.push(t); }
      }
    } else if (type === 'user' && Array.isArray(data.message?.content)) {
      for (const b of data.message.content) {
        const t = b.type === 'tool_result' && tools.get(b.tool_use_id);
        if (t) t.result = { text: blockText(b.content), error: !!b.is_error };
      }
    } else if (type === 'result' && data.subtype !== 'success') items.push({ k: 'note', text: data.subtype === 'error_during_execution' ? 'Stopped' : `Ended: ${data.subtype}` });
    else if (type === 'result' && data.is_error) items.push({ k: 'note', text: data.result || 'Error', bad: true });
    else if (type === 'relay_error') items.push({ k: 'note', text: data.message, bad: true });
  }
  return items;
}

export default function Chat({ id }: { id: string }) {
  const home = useHome();
  const { data: session } = useQuery({ queryKey: ['session', id], queryFn: () => api.session(id) });
  const { events, streaming, connected, caughtUp } = useChat();
  const items = useMemo(() => toItems(events), [events]);
  const lastStatus = [...events].reverse().find((e) => e.type === 'relay_status')?.data.status;
  const running = (lastStatus ?? session?.status) === 'running';

  useEffect(() => { openSession(id); return closeSession; }, [id]);

  const scroller = useRef<HTMLElement>(null);
  const pinned = useRef(true);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && pinned.current) el.scrollTop = el.scrollHeight;
  }, [items.length, streaming, caughtUp]);

  return (
    <div className="flex h-full flex-col">
      <header className="flex items-center gap-1 border-b border-sand px-2 pt-3 pb-2" style={{ paddingTop: 'max(12px, env(safe-area-inset-top))' }}>
        <a href="#/" aria-label="Back to sessions" className="flex size-11 shrink-0 items-center justify-center text-ink"><Icon.Back /></a>
        <div className="flex min-w-0 flex-1 flex-col pr-2">
          <span className="truncate text-[15px] font-semibold">{session?.title ?? '…'}</span>
          <span className="flex items-center gap-1.5 truncate text-xs text-muted">
            <span className={cn('size-[7px] shrink-0 rounded-full', connected ? 'bg-[#4C9A6A]' : 'bg-[#B5B3AA]')} title={connected ? 'Live' : 'Reconnecting'} />
            {session ? `${tilde(session.cwd, home)} · ${modelLabel(session.model)} · ${modeLabel(session.permission_mode)}` : ''}
          </span>
        </div>
      </header>

      <main ref={scroller} onScroll={(e) => { const el = e.currentTarget; pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80; }}
        className="no-scrollbar flex flex-1 flex-col gap-3.5 overflow-y-auto px-4 pt-4 pb-6 [&>*]:shrink-0">
        {items.map((it, i) => <ItemView key={i} it={it} />)}
        {streaming && <Prose text={streaming} />}
        {running && (
          <div className="flex items-center gap-2 text-[13px] text-muted">
            <span className="pulse-soft text-clay"><Icon.Spark size={18} /></span>Working…
          </div>
        )}
        {!connected && <div className="text-center text-xs text-muted">Reconnecting…</div>}
      </main>

      <Composer id={id} running={running} />
    </div>
  );
}

const Prose = ({ text }: { text: string }) => (
  <div className="font-serif text-base leading-[1.55] break-words whitespace-pre-wrap text-ink">{text}</div>
);

function ItemView({ it }: { it: Item }) {
  if (it.k === 'user')
    return <div className="max-w-[82%] self-end rounded-[18px_18px_4px_18px] bg-sand px-3.5 py-2.5 text-[14.5px] leading-[1.45] break-words whitespace-pre-wrap">{it.text}</div>;
  if (it.k === 'text') return <Prose text={it.text} />;
  if (it.k === 'note') return <div className={cn('text-center text-[12.5px]', it.bad ? 'text-bad' : 'text-muted')}>{it.text}</div>;
  return <ToolCard t={it} />;
}

const summary = (input: any): string =>
  input?.command ?? input?.file_path ?? input?.pattern ?? input?.url ?? input?.query ?? input?.description ?? input?.prompt ?? JSON.stringify(input ?? {});

function ToolCard({ t }: { t: Tool }) {
  const [open, setOpen] = useState(false);
  const state = !t.result ? 'running' : t.result.error ? 'error' : 'done';
  const isEdit = /^(Edit|Write|MultiEdit|NotebookEdit)$/.test(t.name);
  return (
    <div className="overflow-hidden rounded-[14px] border border-line bg-white">
      <button onClick={() => setOpen(!open)} aria-expanded={open} className="flex min-h-11 w-full items-center gap-2.5 px-3 py-2 text-left text-ink">
        <span className="flex size-[26px] shrink-0 items-center justify-center rounded-lg bg-paper text-muted">{isEdit ? <Icon.File /> : <Icon.Terminal />}</span>
        <span className="shrink-0 text-[13px] font-semibold">{t.name}</span>
        <span className="min-w-0 flex-1 truncate font-mono text-xs text-muted">{summary(t.input)}</span>
        <span className={cn('shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium',
          state === 'running' ? 'bg-[#FBEAE1] text-rust' : state === 'error' ? 'bg-[#F8E1DA] text-bad' : 'bg-[#E3EFE6] text-ok')}>
          {state === 'running' ? 'running' : state === 'error' ? 'error' : 'done'}
        </span>
      </button>
      {open && (
        <div className="border-t border-sand">
          <pre className="m-0 max-h-60 overflow-auto bg-paper px-3 py-2 font-mono text-[11.5px] leading-normal break-words whitespace-pre-wrap text-body">{JSON.stringify(t.input, null, 2)}</pre>
          {t.result && <pre className="m-0 max-h-96 overflow-auto bg-code px-3 py-2.5 font-mono text-[11.5px] leading-normal break-words whitespace-pre-wrap text-line">{t.result.text || '(no output)'}</pre>}
        </div>
      )}
    </div>
  );
}

function Composer({ id, running }: { id: string; running: boolean }) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const send = async () => {
    const t = text.trim();
    if (!t || busy) return;
    setBusy(true); setErr('');
    try { await api.prompt(id, t); setText(''); } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <div className="bg-ivory px-3 pt-2" style={{ paddingBottom: 'max(16px, env(safe-area-inset-bottom))' }}>
      {err && <p className="px-2 pb-1 text-[12.5px] text-bad">{err}</p>}
      <div className="flex items-end gap-2 rounded-[22px] border border-[#E0DDD2] bg-white py-2 pr-2 pl-3.5 shadow-[0_1px_3px_rgba(20,20,19,.05)]">
        <label htmlFor="composer" className="sr-only">Message Claude</label>
        <textarea id="composer" rows={1} value={text} onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) send(); }}
          placeholder={running ? 'Queue a follow-up…' : 'Reply…'}
          className="field-sizing-content max-h-40 min-h-10 flex-1 resize-none bg-transparent py-2 text-[15px] leading-[1.4] text-ink outline-none" />
        {running && <Button variant="dark" size="round" aria-label="Stop Claude" onClick={() => api.interrupt(id)}><Icon.Stop /></Button>}
        <Button size="round" aria-label="Send" disabled={!text.trim() || busy} onClick={send}><Icon.Up /></Button>
      </div>
    </div>
  );
}
