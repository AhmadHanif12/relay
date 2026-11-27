import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { useVirtualizer } from '@tanstack/react-virtual';
import { AnimatePresence, motion } from 'motion/react';
import { api, useHome, useModels, useCommands, modelLabel, modeLabel, effortLabel, windowLabel, MODES, WINDOWS, type Model, type Session, type Settings } from '@/api';
import { Options, PickerRow, SlashPicker, slashQuery } from '@/components/pickers';
import { Markdown } from '@/components/markdown';
import { ContextView, ContextReportCard, parseContextReport, type ContextReport } from '@/components/context';
import { effortOptions } from '@/screens/NewSession';
import { useChat, openSession, closeSession, addPending, type RelayEvent } from '@/store';
import { Button } from '@/components/ui/button';
import { cn, tilde } from '@/lib/utils';
import { press, spring, soft, Skeleton, Sheet, buzz } from '@/motion';
import * as Icon from '@/icons';

type Tool = { k: 'tool'; id: string; name: string; input: any; result?: { text: string; error: boolean } };
type Item = { k: 'user'; text: string } | { k: 'text'; text: string } | Tool | { k: 'note'; text: string; bad?: boolean; mono?: boolean } | { k: 'context'; report: ContextReport };

const blockText = (c: any): string =>
  typeof c === 'string' ? c : Array.isArray(c) ? c.map((b) => (b.type === 'text' ? b.text : `[${b.type}]`)).join('\n') : JSON.stringify(c);

/** "Switched to Sonnet 5.5 · effort high" */
const settingsNote = (d: Settings, models: Model[]) => {
  const parts = [
    d.model !== undefined && `Switched to ${modelLabel(models, d.model)}`,
    d.effort !== undefined && `effort ${d.effort ?? 'default'}`,
    d.permission_mode !== undefined && `${modeLabel(d.permission_mode)} mode`,
    d.compact_window !== undefined && `auto-compact ${windowLabel(d.compact_window)}`,
  ].filter(Boolean).join(' · ');
  return parts[0].toUpperCase() + parts.slice(1);
};
const LOCAL_OUT = /<local-command-(stdout|stderr)>([\s\S]*?)<\/local-command-\1>/;

function toItems(events: RelayEvent[], models: Model[]): Item[] {
  const items: Item[] = [];
  const tools = new Map<string, Tool>();
  for (const { type, data } of events) {
    if (type === 'relay_prompt') items.push({ k: 'user', text: data.text });
    else if (type === 'relay_partial_text') items.push({ k: 'text', text: data.text });
    else if (type === 'assistant' && !data.parent_tool_use_id) {
      for (const b of data.message.content) {
        const report = b.type === 'text' && data.message.model === '<synthetic>' ? parseContextReport(b.text) : null;
        if (report) items.push({ k: 'context', report });
        else if (b.type === 'text' && b.text.trim()) items.push({ k: 'text', text: b.text });
        else if (b.type === 'tool_use') { const t: Tool = { k: 'tool', id: b.id, name: b.name, input: b.input }; tools.set(b.id, t); items.push(t); }
      }
    } else if (type === 'user' && typeof data.message?.content === 'string') {
      const m = data.message.content.match(LOCAL_OUT);
      if (m && m[2].trim()) items.push({ k: 'note', text: m[2].trim(), mono: true, bad: m[1] === 'stderr' });
    } else if (type === 'relay_settings') {
      if (Object.keys(data).length) items.push({ k: 'note', text: settingsNote(data, models) });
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

// Items already shown once don't replay their entrance when the virtualizer remounts them.
const seen = new Set<string>();

export default function Chat({ id }: { id: string }) {
  const home = useHome();
  const { data: session } = useQuery({ queryKey: ['session', id], queryFn: () => api.session(id) });
  const { events, streaming, pending, connected, connects, caughtUp, sessionId } = useChat();
  const mine = sessionId === id;
  const models = useModels();
  const items = useMemo(() => (mine ? toItems(events, models) : []), [events, mine, models]);
  const [settings, setSettings] = useState(false);
  const lastStatus = mine ? [...events].reverse().find((e) => e.type === 'relay_status')?.data.status : undefined;
  const running = (lastStatus ?? session?.status) === 'running';

  useEffect(() => { openSession(id); return closeSession; }, [id]);

  const scroller = useRef<HTMLDivElement>(null);
  const [pinned, setPinned] = useState(true);
  const pinnedRef = useRef(true);
  const v = useVirtualizer({ count: items.length, getScrollElement: () => scroller.current, estimateSize: () => 72, overscan: 8, gap: 14 });

  const toBottom = (smooth: boolean) => {
    const el = scroller.current;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: smooth ? 'smooth' : 'instant' });
  };
  // First paint after catch-up: land at the bottom (twice: virtual rows measure after the first pass).
  useLayoutEffect(() => {
    if (!caughtUp || !mine) return;
    toBottom(false);
    requestAnimationFrame(() => requestAnimationFrame(() => toBottom(false)));
  }, [caughtUp, mine]);
  useEffect(() => { if (caughtUp && pinnedRef.current) toBottom(true); }, [items.length, streaming.length, pending.length, running]);

  const onScroll = () => {
    const el = scroller.current!;
    const p = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
    pinnedRef.current = p;
    if (p !== pinned) setPinned(p);
  };

  return (
    <div className="relative flex h-full flex-col">
      <header className="z-10 flex items-center gap-1 border-b border-sand bg-ivory px-2 pt-3 pb-2" style={{ paddingTop: 'max(12px, env(safe-area-inset-top))' }}>
        <motion.a href="#/" aria-label="Back to sessions" {...press} className="flex size-11 shrink-0 items-center justify-center text-ink"><Icon.Back /></motion.a>
        <motion.button {...press} onClick={() => { buzz(10); setSettings(true); }} disabled={!session} aria-label="Session settings"
          className="flex min-w-0 flex-1 flex-col pr-2 text-left">
          <motion.span layoutId={`title-${id}`} className="w-full truncate text-[15px] font-semibold">{session?.title ?? ' '}</motion.span>
          <span className="flex w-full items-center gap-1.5 text-xs text-muted">
            <ConnDot connected={connected} connects={connects} />
            <span className="truncate">{session ? `${tilde(session.cwd, home)} · ${modelLabel(models, session.model)}${session.effort ? ` ${session.effort}` : ''} · ${modeLabel(session.permission_mode)}` : ''}</span>
            {session && <span className="shrink-0 rotate-90 scale-75"><Icon.Chevron /></span>}
          </span>
        </motion.button>
      </header>

      <div ref={scroller} onScroll={onScroll} className="no-scrollbar flex-1 overflow-y-auto overscroll-y-contain px-4 pt-4 pb-6">
        {!caughtUp && !items.length && <ChatSkeleton />}
        <div className="relative w-full" style={{ height: v.getTotalSize() }}>
          {v.getVirtualItems().map((row) => {
            const key = `${id}:${row.index}`;
            const fresh = caughtUp && !seen.has(key);
            seen.add(key);
            return (
              <div key={row.key} data-index={row.index} ref={v.measureElement} className="absolute inset-x-0 top-0 flex flex-col" style={{ transform: `translateY(${row.start}px)` }}>
                <ItemView it={items[row.index]} fresh={fresh} />
              </div>
            );
          })}
        </div>
        <div className="flex flex-col gap-3.5 pt-3.5 empty:pt-0">
          <AnimatePresence>
            {pending.map((p) => (
              <motion.div key={p.id} layout initial={{ opacity: 0, y: 16, scale: 0.96 }} animate={{ opacity: 0.75, y: 0, scale: 1 }} exit={{ opacity: 0 }}
                className="max-w-[82%] origin-bottom-right self-end rounded-[18px_18px_4px_18px] bg-sand px-3.5 py-2.5 text-[14.5px] leading-[1.45] break-words whitespace-pre-wrap">
                {p.text}
              </motion.div>
            ))}
          </AnimatePresence>
          {streaming.length > 0 && <Streaming chunks={streaming} />}
          <AnimatePresence>{running && <Working key="w" />}</AnimatePresence>
        </div>
      </div>

      <AnimatePresence>
        {!pinned && (
          <motion.button key="jump" {...press} onClick={() => { pinnedRef.current = true; setPinned(true); toBottom(true); }}
            initial={{ opacity: 0, y: 16, scale: 0.9 }} animate={{ opacity: 1, y: 0, scale: 1 }} exit={{ opacity: 0, y: 16, scale: 0.9 }}
            className="absolute bottom-24 left-1/2 z-10 -ml-[70px] flex h-10 w-[140px] items-center justify-center gap-1.5 rounded-full bg-ink text-[13px] font-medium text-ivory shadow-[0_6px_20px_rgba(20,20,19,.2)]">
            <span className="rotate-180"><Icon.Up /></span>Jump to latest
          </motion.button>
        )}
      </AnimatePresence>

      <Composer id={id} cwd={session?.cwd} running={running} />
      {session && <SettingsSheet open={settings} onOpenChange={setSettings} session={session} />}
    </div>
  );
}

function ConnDot({ connected, connects }: { connected: boolean; connects: number }) {
  return (
    <span className="relative flex size-[7px] shrink-0" title={connected ? 'Live' : 'Reconnecting'}>
      {connected && (
        <motion.span key={connects} className="absolute inset-0 rounded-full bg-[#4C9A6A]"
          initial={{ scale: 1, opacity: 0.7 }} animate={{ scale: 3, opacity: 0 }} transition={{ duration: 0.9, ease: 'easeOut' }} />
      )}
      <motion.span className="relative size-[7px] rounded-full" animate={{ backgroundColor: connected ? '#4C9A6A' : '#B5B3AA', scale: connected ? 1 : [1, 0.7, 1] }}
        transition={connected ? soft : { repeat: Infinity, duration: 1 }} />
    </span>
  );
}

const ChatSkeleton = () => (
  <div className="flex flex-col gap-4">
    <Skeleton className="ml-auto h-12 w-3/5 rounded-[18px]" />
    <Skeleton className="h-11 w-full rounded-[14px]" />
    <div className="flex flex-col gap-2"><Skeleton className="h-4 w-11/12" /><Skeleton className="h-4 w-4/5" /><Skeleton className="h-4 w-2/3" /></div>
  </div>
);

function Working() {
  return (
    <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -4 }} className="flex items-center gap-2 text-[13px] text-muted">
      <motion.span className="text-clay" animate={{ rotate: 360, scale: [1, 0.8, 1] }}
        transition={{ rotate: { repeat: Infinity, ease: 'linear', duration: 2.4 }, scale: { repeat: Infinity, duration: 1.2 } }}>
        <Icon.Spark size={18} />
      </motion.span>
      Working
      <span className="flex gap-0.5">
        {[0, 1, 2].map((i) => (
          <motion.span key={i} className="size-1 rounded-full bg-muted" animate={{ opacity: [0.25, 1, 0.25], y: [0, -2, 0] }} transition={{ repeat: Infinity, duration: 1, delay: i * 0.15 }} />
        ))}
      </span>
    </motion.div>
  );
}

/** Live assistant text: the block rises in once, then each streamed chunk fades in. */
function Streaming({ chunks }: { chunks: string[] }) {
  return (
    <motion.div initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} className="font-serif text-base leading-[1.55] break-words whitespace-pre-wrap text-ink">
      {chunks.map((c, i) => <motion.span key={i} initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ duration: 0.35, ease: 'easeOut' }}>{c}</motion.span>)}
    </motion.div>
  );
}


function ItemView({ it, fresh }: { it: Item; fresh: boolean }) {
  // Text replaces the streamed copy and user bubbles replace the optimistic one, so neither re-animates.
  const enter = fresh && it.k !== 'text' && it.k !== 'user' ? { initial: { opacity: 0, y: 12, scale: 0.98 }, animate: { opacity: 1, y: 0, scale: 1 }, transition: spring } : {};
  if (it.k === 'user')
    return <motion.div {...enter} className="max-w-[82%] origin-bottom-right self-end rounded-[18px_18px_4px_18px] bg-sand px-3.5 py-2.5 text-[14.5px] leading-[1.45] break-words whitespace-pre-wrap">{it.text}</motion.div>;
  if (it.k === 'text') return <Markdown text={it.text} />;
  if (it.k === 'context') return <motion.div {...enter}><ContextReportCard report={it.report} /></motion.div>;
  if (it.k === 'note' && it.mono)
    return <motion.pre {...enter} className={cn('m-0 max-h-80 overflow-auto rounded-[14px] bg-paper px-3 py-2.5 font-mono text-[11.5px] leading-normal break-words whitespace-pre-wrap', it.bad ? 'text-bad' : 'text-body')}>{it.text}</motion.pre>;
  if (it.k === 'note') return <motion.div {...enter} className={cn('text-center text-[12.5px]', it.bad ? 'text-bad' : 'text-muted')}>{it.text}</motion.div>;
  return <motion.div {...enter}><ToolCard t={it} /></motion.div>;
}

const summary = (input: any): string =>
  input?.command ?? input?.file_path ?? input?.pattern ?? input?.url ?? input?.query ?? input?.description ?? input?.prompt ?? JSON.stringify(input ?? {});

function ToolCard({ t }: { t: Tool }) {
  const [open, setOpen] = useState(false);
  const state = !t.result ? 'running' : t.result.error ? 'error' : 'done';
  const isEdit = /^(Edit|Write|MultiEdit|NotebookEdit)$/.test(t.name);
  return (
    <div className="overflow-hidden rounded-[14px] border border-line bg-white">
      <motion.button whileTap={{ scale: 0.985 }} onClick={() => setOpen(!open)} aria-expanded={open} className="flex min-h-11 w-full items-center gap-2.5 px-3 py-2 text-left text-ink">
        <span className="flex size-[26px] shrink-0 items-center justify-center rounded-lg bg-paper text-muted">{isEdit ? <Icon.File /> : <Icon.Terminal />}</span>
        <span className="shrink-0 text-[13px] font-semibold">{t.name}</span>
        <span className="min-w-0 flex-1 truncate font-mono text-xs text-muted">{summary(t.input)}</span>
        <AnimatePresence mode="popLayout" initial={false}>
          <motion.span key={state} initial={{ scale: 0.6, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} exit={{ scale: 0.6, opacity: 0 }}
            className={cn('shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium',
              state === 'running' ? 'bg-[#FBEAE1] text-rust' : state === 'error' ? 'bg-[#F8E1DA] text-bad' : 'bg-[#E3EFE6] text-ok')}>
            {state === 'running' ? <motion.span animate={{ opacity: [1, 0.4, 1] }} transition={{ repeat: Infinity, duration: 1.2 }}>running</motion.span> : state}
          </motion.span>
        </AnimatePresence>
        <motion.span animate={{ rotate: open ? 90 : 0 }} className="text-muted"><Icon.Chevron /></motion.span>
      </motion.button>
      <AnimatePresence initial={false}>
        {open && (
          // Height spring is the one non-transform animation here; it's a single short card at a time.
          <motion.div key="body" initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={soft}
            className="overflow-hidden border-t border-sand">
            <pre className="m-0 max-h-60 overflow-auto bg-paper px-3 py-2 font-mono text-[11.5px] leading-normal break-words whitespace-pre-wrap text-body">{JSON.stringify(t.input, null, 2)}</pre>
            {t.result && <pre className="m-0 max-h-96 overflow-auto bg-code px-3 py-2.5 font-mono text-[11.5px] leading-normal break-words whitespace-pre-wrap text-line">{t.result.text || '(no output)'}</pre>}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

function Composer({ id, cwd, running }: { id: string; cwd?: string; running: boolean }) {
  const [text, setText] = useState('');
  const [err, setErr] = useState('');
  const field = useRef<HTMLTextAreaElement>(null);
  const commands = useCommands(cwd);
  const q = slashQuery(text);
  const pick = (name: string) => { buzz(10); setText(`/${name} `); field.current?.focus(); };
  const toggleSlash = () => { setText(q !== null ? '' : '/'); field.current?.focus(); };
  const send = async () => {
    const t = text.trim();
    if (!t) return;
    setText(''); setErr('');
    const undo = addPending(t); // bubble shows instantly; the server echo replaces it
    try { await api.prompt(id, t); } catch (e) { undo(); setText(t); setErr((e as Error).message); }
  };
  return (
    <div className="relative z-10 bg-ivory px-3 pt-2" style={{ paddingBottom: 'max(16px, env(safe-area-inset-bottom))' }}>
      <AnimatePresence>
        {q !== null && (
          <motion.div key="slash" initial={{ opacity: 0, y: 12, scale: 0.98 }} animate={{ opacity: 1, y: 0, scale: 1 }} exit={{ opacity: 0, y: 12, scale: 0.98 }}
            className="absolute inset-x-3 bottom-full mb-1 origin-bottom">
            <SlashPicker commands={commands} query={q} onPick={pick} className="max-h-[45dvh] shadow-[0_8px_24px_rgba(20,20,19,.1)]" />
          </motion.div>
        )}
      </AnimatePresence>
      <AnimatePresence>{err && <motion.p initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }} className="px-2 pb-1 text-[12.5px] text-bad">{err}</motion.p>}</AnimatePresence>
      <motion.div layout className="flex items-end gap-2 rounded-[22px] border border-[#E0DDD2] bg-white py-2 pr-2 pl-3.5 shadow-[0_1px_3px_rgba(20,20,19,.05)] transition-shadow focus-within:shadow-[0_0_0_2px_#D97757]">
        <motion.button {...press} onMouseDown={(e) => e.preventDefault()} onClick={toggleSlash} aria-label="Skills and commands" aria-pressed={q !== null}
          className={cn('-ml-1.5 flex size-10 shrink-0 items-center justify-center rounded-full font-mono text-[17px] transition-colors', q !== null ? 'bg-[#FBEAE1] text-rust' : 'text-muted')}>/</motion.button>
        <label htmlFor="composer" className="sr-only">Message Claude</label>
        <textarea id="composer" ref={field} rows={1} value={text} onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) send(); if (e.key === 'Escape' && q !== null) setText(''); }}
          placeholder={running ? 'Queue a follow-up…' : 'Reply…'}
          className="field-sizing-content max-h-40 min-h-10 flex-1 resize-none bg-transparent py-2 text-[15px] leading-[1.4] text-ink outline-none" />
        <AnimatePresence initial={false}>
          {running && (
            <motion.div key="stop" initial={{ scale: 0, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} exit={{ scale: 0, opacity: 0 }}>
              <Button variant="dark" size="round" aria-label="Stop Claude" onClick={() => api.interrupt(id)}><Icon.Stop /></Button>
            </motion.div>
          )}
        </AnimatePresence>
        <Button size="round" aria-label="Send" disabled={!text.trim()} onClick={send}
          animate={{ scale: text.trim() ? 1 : 0.92 }}><Icon.Up /></Button>
      </motion.div>
    </div>
  );
}

type View = 'main' | 'model' | 'effort' | 'mode' | 'window';
const TITLES: Record<View, string> = { main: 'Session settings', model: 'Model', effort: 'Effort', mode: 'Permissions', window: 'Auto-compact at' };

function SettingsSheet({ open, onOpenChange, session }: { open: boolean; onOpenChange: (o: boolean) => void; session: Session }) {
  const qc = useQueryClient();
  const models = useModels();
  const [view, setView] = useState<View>('main');
  const efforts = models.find((m) => m.value === session.model)?.efforts ?? [];
  const key = ['session', session.id];
  // Optimistic: the sheet reflects the pick at once; a failed PATCH rolls back with a toast.
  const patch = useMutation({
    mutationFn: (b: Settings) => api.patch(session.id, b),
    onMutate: (b) => {
      const prev = qc.getQueryData<Session>(key);
      qc.setQueryData<Session>(key, (s) => s && { ...s, ...b });
      return prev;
    },
    onError: (e, _b, prev) => { qc.setQueryData(key, prev); toast.error(`Couldn't change setting: ${e.message}`); },
    onSuccess: (s) => qc.setQueryData(key, s),
    onSettled: () => { qc.invalidateQueries({ queryKey: ['sessions'] }); qc.invalidateQueries({ queryKey: ['context', session.id] }); },
  });
  const set = (b: Settings) => { buzz(10); patch.mutate(b); setView('main'); };
  const pickModel = (m: string) => {
    if (m === session.model) return setView('main');
    const ok = models.find((x) => x.value === m)?.efforts ?? [];
    set(session.effort && !ok.includes(session.effort) ? { model: m, effort: null } : { model: m });
  };

  return (
    <Sheet open={open} onOpenChange={(o) => { onOpenChange(o); if (!o) setTimeout(() => setView('main'), 300); }} title={TITLES[view]}>
      <AnimatePresence mode="popLayout" initial={false}>
        <motion.div key={view} initial={{ opacity: 0, x: view === 'main' ? -40 : 40 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: view === 'main' ? 40 : -40 }}
          className="flex min-h-0 flex-1 flex-col gap-4">
          {view === 'main' ? (
            <div className="no-scrollbar flex min-h-0 flex-col gap-4 overflow-y-auto px-5">
              <div className="overflow-hidden rounded-2xl border border-line bg-white">
                <PickerRow label="Model" value={modelLabel(models, session.model)} onClick={() => setView('model')} />
                <PickerRow label="Effort" value={effortLabel(session.effort)} onClick={() => setView('effort')} />
                <PickerRow label="Permissions" value={modeLabel(session.permission_mode)} onClick={() => setView('mode')} />
                <PickerRow label="Auto-compact at" value={windowLabel(session.compact_window)} onClick={() => setView('window')} />
              </div>
              <ContextCard id={session.id} open={open} />
            </div>
          ) : (
            <>
              <button onClick={() => setView('main')} className="-mt-2 flex h-9 items-center gap-1 self-start px-4 text-[13.5px] font-medium text-rust"><Icon.Back />Settings</button>
              {view === 'model' && <Options options={models.map((m) => ({ key: m.value, label: m.displayName, desc: m.description }))} value={session.model} onPick={pickModel} />}
              {view === 'effort' && <Options options={effortOptions(efforts)} value={session.effort ?? ''} onPick={(k) => set({ effort: k || null })} />}
              {view === 'mode' && <Options options={MODES} value={session.permission_mode} onPick={(k) => set({ permission_mode: k })} />}
              {view === 'window' && <Options options={WINDOWS} value={session.compact_window ?? 'auto'} onPick={(k) => set({ compact_window: k })} />}
            </>
          )}
        </motion.div>
      </AnimatePresence>
    </Sheet>
  );
}

function ContextCard({ id, open }: { id: string; open: boolean }) {
  const { data, error, isPending } = useQuery({ queryKey: ['context', id], queryFn: () => api.context(id), enabled: open, retry: false, staleTime: 0 });
  const notRunning = (error as { status?: number } | null)?.status === 409;
  return (
    <section className="flex flex-col gap-2">
      <h2 className="section-label">Context</h2>
      <div className="rounded-2xl border border-line bg-white p-3.5">
        {data ? <ContextView data={data} />
          : error ? <p className="text-[13px] text-muted">{notRunning ? 'Send a message to load context' : `Couldn't load context: ${error.message}`}</p>
          : isPending && <div className="flex flex-col gap-2"><Skeleton className="h-4 w-1/3" /><Skeleton className="h-2.5 w-full rounded-full" /></div>}
      </div>
    </section>
  );
}
