import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useVirtualizer } from '@tanstack/react-virtual';
import { AnimatePresence, motion } from 'motion/react';
import { api, useHome, modelLabel, modeLabel } from '@/api';
import { useChat, openSession, closeSession, addPending, type RelayEvent } from '@/store';
import { Button } from '@/components/ui/button';
import { cn, tilde } from '@/lib/utils';
import { press, spring, soft, Skeleton } from '@/motion';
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

// Items already shown once don't replay their entrance when the virtualizer remounts them.
const seen = new Set<string>();

export default function Chat({ id }: { id: string }) {
  const home = useHome();
  const { data: session } = useQuery({ queryKey: ['session', id], queryFn: () => api.session(id) });
  const { events, streaming, pending, connected, connects, caughtUp, sessionId } = useChat();
  const mine = sessionId === id;
  const items = useMemo(() => (mine ? toItems(events) : []), [events, mine]);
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
        <div className="flex min-w-0 flex-1 flex-col pr-2">
          <motion.span layoutId={`title-${id}`} className="truncate text-[15px] font-semibold">{session?.title ?? ' '}</motion.span>
          <span className="flex items-center gap-1.5 truncate text-xs text-muted">
            <ConnDot connected={connected} connects={connects} />
            {session ? `${tilde(session.cwd, home)} · ${modelLabel(session.model)} · ${modeLabel(session.permission_mode)}` : ''}
          </span>
        </div>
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

      <Composer id={id} running={running} />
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

const Prose = ({ text }: { text: string }) => (
  <div className="font-serif text-base leading-[1.55] break-words whitespace-pre-wrap text-ink">{text}</div>
);

function ItemView({ it, fresh }: { it: Item; fresh: boolean }) {
  // Text replaces the streamed copy and user bubbles replace the optimistic one, so neither re-animates.
  const enter = fresh && it.k !== 'text' && it.k !== 'user' ? { initial: { opacity: 0, y: 12, scale: 0.98 }, animate: { opacity: 1, y: 0, scale: 1 }, transition: spring } : {};
  if (it.k === 'user')
    return <motion.div {...enter} className="max-w-[82%] origin-bottom-right self-end rounded-[18px_18px_4px_18px] bg-sand px-3.5 py-2.5 text-[14.5px] leading-[1.45] break-words whitespace-pre-wrap">{it.text}</motion.div>;
  if (it.k === 'text') return <Prose text={it.text} />;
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

function Composer({ id, running }: { id: string; running: boolean }) {
  const [text, setText] = useState('');
  const [err, setErr] = useState('');
  const send = async () => {
    const t = text.trim();
    if (!t) return;
    setText(''); setErr('');
    const undo = addPending(t); // bubble shows instantly; the server echo replaces it
    try { await api.prompt(id, t); } catch (e) { undo(); setText(t); setErr((e as Error).message); }
  };
  return (
    <div className="z-10 bg-ivory px-3 pt-2" style={{ paddingBottom: 'max(16px, env(safe-area-inset-bottom))' }}>
      <AnimatePresence>{err && <motion.p initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }} className="px-2 pb-1 text-[12.5px] text-bad">{err}</motion.p>}</AnimatePresence>
      <motion.div layout className="flex items-end gap-2 rounded-[22px] border border-[#E0DDD2] bg-white py-2 pr-2 pl-3.5 shadow-[0_1px_3px_rgba(20,20,19,.05)] transition-shadow focus-within:shadow-[0_0_0_2px_#D97757]">
        <label htmlFor="composer" className="sr-only">Message Claude</label>
        <textarea id="composer" rows={1} value={text} onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) send(); }}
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
