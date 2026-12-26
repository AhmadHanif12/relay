import { useRef, useState, type RefObject } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { useQuery } from '@tanstack/react-query';
import { relay, type Command, type Session } from '@/api';
import { ago, cn, tilde } from '@/lib/utils';
import { press, spring } from '@/motion';
import { Button } from '@/components/ui/button';
import * as Icon from '@/icons';

export function PickerRow({ label, value, hint, onClick }: { label: string; value: string; hint?: string; onClick: () => void }) {
  return (
    <motion.button {...press} onClick={onClick} className="flex min-h-14 w-full items-center gap-3 border-b border-line-soft px-3.5 py-2.5 text-left last:border-0">
      <span className="flex flex-1 flex-col gap-0.5">
        <span className="text-[14.5px] font-medium">{label}</span>
        {hint && <span className="text-[12.5px] text-muted">{hint}</span>}
      </span>
      <AnimatePresence mode="popLayout" initial={false}>
        <motion.span key={value} initial={{ opacity: 0, x: 8 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: -8 }} className="text-[14px] font-medium text-rust-ink">{value}</motion.span>
      </AnimatePresence>
      <span className="text-muted"><Icon.Chevron /></span>
    </motion.button>
  );
}

export type Option = { key: string; label: string; desc?: string; off?: string }; // off: why it can't be picked

export function Options({ options, value, onPick }: { options: Option[]; value: string; onPick: (k: string) => void }) {
  return (
    <div className="no-scrollbar mx-5 min-h-0 overflow-y-auto rounded-2xl border border-line bg-surface">
      {options.map((o, i) => (
        <motion.button key={o.key} {...press} onClick={() => onPick(o.key)} disabled={!!o.off}
          initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0, transition: { ...spring, delay: 0.05 + Math.min(i, 8) * 0.04 } }}
          className="flex min-h-14 w-full items-center gap-3 border-b border-line-soft px-3.5 py-2 text-left text-ink last:border-0 disabled:opacity-50">
          <span className="flex flex-1 flex-col gap-0.5">
            <span className="text-[14.5px] font-semibold">{o.label}</span>
            {(o.off ?? o.desc) && <span className="text-[12.5px] text-muted">{o.off ?? o.desc}</span>}
          </span>
          <Radio on={o.key === value} />
        </motion.button>
      ))}
    </div>
  );
}

export const Radio = ({ on }: { on: boolean }) => (
  <span className="relative size-[22px] shrink-0 rounded-full border-[1.5px] border-dim">
    <AnimatePresence>
      {on && <motion.span initial={{ scale: 0 }} animate={{ scale: 1 }} exit={{ scale: 0 }} className="absolute -inset-[1.5px] rounded-full border-[7px] border-rust" />}
    </AnimatePresence>
  </span>
);

/** `/foo` typed alone at the start of a field → "foo"; anything else → null (picker closed). */
/** The "/query" typed right before the caret, at the start or after a space (not a path like a/b), or null. */
export const slashQuery = (text: string, caret = text.length) => text.slice(0, caret).match(/(?:^|\s)\/([^\s/]*)$/)?.[1] ?? null;

/** Puts "/name " in place of the "/query" before the caret (or at the caret), so several skills can go in one message. */
export function insertCommand(text: string, caret: number, name: string) {
  const q = slashQuery(text, caret);
  let pre = text.slice(0, q !== null ? caret - q.length - 1 : caret);
  if (pre && !/\s$/.test(pre)) pre += ' ';
  const ins = `/${name} `;
  return { text: pre + ins + text.slice(caret).trimStart(), caret: pre.length + ins.length };
}

/** Adds "/name" after any leading commands ("/a /b rest"); no-op if it's already there. */
export function withCommand(text: string, name: string) {
  if (new RegExp(`(^|\\s)/${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\s|$)`).test(text)) return text;
  const lead = text.match(/^(\/[^\s/]+\s+)*/)?.[0] ?? '';
  return lead + `/${name} ` + text.slice(lead.length).trimStart();
}

/** Name hits rank above description hits; sections keep skills before built-ins. */
function filter(cmds: Command[], q: string) {
  q = q.toLowerCase();
  const rank = (c: Command) => {
    const n = c.name.toLowerCase();
    return n.startsWith(q) ? 0 : n.includes(q) ? 1 : c.description.toLowerCase().includes(q) ? 2 : 3;
  };
  return cmds.map((c) => [rank(c), c] as const).filter(([r]) => r < 3).sort((a, b) => a[0] - b[0]).map(([, c]) => c);
}

export function SlashPicker({ commands, query, onPick, className }: { commands: Command[]; query: string; onPick: (name: string) => void; className?: string }) {
  const hits = filter(commands, query);
  const groups = [['Skills', hits.filter((c) => !c.builtin)], ['Built-in', hits.filter((c) => c.builtin)]] as const;
  return (
    <div className={cn('no-scrollbar overflow-y-auto rounded-2xl border border-line bg-surface', className)} role="listbox" aria-label="Commands">
      {!commands.length && <div className="p-4 text-[13px] text-muted">Loading commands…</div>}
      {commands.length > 0 && !hits.length && <div className="p-4 text-[13px] text-muted">No command matches /{query}</div>}
      {groups.map(([label, list]) => list.length > 0 && (
        <div key={label}>
          <div className="section-label sticky top-0 z-[1] bg-surface px-3.5 pt-2.5 pb-1">{label}</div>
          {list.map((c) => (
            <motion.button key={c.name} {...press} role="option" aria-selected={false}
              onMouseDown={(e) => e.preventDefault() /* keep the field focused */} onClick={() => onPick(c.name)}
              className="flex min-h-12 w-full flex-col gap-0.5 border-b border-line-soft px-3.5 py-2 text-left last:border-0">
              <span className="flex min-w-0 items-baseline gap-2">
                {/* The name always shows in full; a long argument hint is what gets cut. */}
                <span className="max-w-full shrink-0 font-mono text-[13px] [overflow-wrap:anywhere] font-medium text-ink">/{c.name}</span>
                {c.argumentHint && <span className="min-w-0 truncate font-mono text-[11.5px] text-muted">{c.argumentHint}</span>}
              </span>
              {c.description && <span className="truncate text-[12.5px] text-muted">{c.description}</span>}
            </motion.button>
          ))}
        </div>
      ))}
    </div>
  );
}

// ---------------------------------------------------------------- @session mentions
// The field shows `@Title`; on send each remembered title still present becomes `@[Title](session:<id>)`.
export const MENTION = /@\[([^\]\n]{1,120})\]\(session:([0-9a-f-]{36})\)/g;
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function useMentions(text: string, setText: (t: string) => void, field: RefObject<HTMLTextAreaElement | HTMLInputElement | null>) {
  const [caret, setCaret] = useState(0);
  const map = useRef(new Map<string, string>()); // title -> session id
  const titles = () => [...map.current.keys()].sort((a, b) => b.length - a.length); // longest first: "Fix" vs "Fix tests"
  // Titles have spaces, so the query may too; a mention already placed doesn't reopen the picker.
  const raw = text.slice(0, caret).match(/(?:^|\s)@([^@\n]{0,60})$/)?.[1] ?? null;
  const query = raw !== null && !titles().some((t) => raw.startsWith(t)) ? raw : null;
  const place = (next: string, c: number) => {
    setText(next); setCaret(c);
    requestAnimationFrame(() => { field.current?.focus(); field.current?.setSelectionRange(c, c); });
  };
  return {
    query,
    caret,
    /** Sets text and caret together (used by the / picker). */
    place,
    track: (e: { currentTarget: HTMLTextAreaElement | HTMLInputElement }) => setCaret(e.currentTarget.selectionStart ?? 0),
    pick: (s: Session) => {
      const start = caret - query!.length - 1;
      const ins = `@${s.title} `;
      map.current.set(s.title, s.id);
      place(text.slice(0, start) + ins + text.slice(caret), start + ins.length);
    },
    /** Backspace right after a mention removes the whole `@Title`. */
    onKeyDown: (e: React.KeyboardEvent<HTMLTextAreaElement | HTMLInputElement>) => {
      const el = e.currentTarget;
      if (e.key !== 'Backspace' || el.selectionStart !== el.selectionEnd) return;
      const before = text.slice(0, el.selectionStart ?? 0);
      const t = titles().find((t) => before.endsWith(`@${t}`));
      if (!t) return;
      e.preventDefault();
      const start = before.length - t.length - 1;
      place(text.slice(0, start) + text.slice(before.length), start);
    },
    encode: (t: string) => titles().reduce((acc, title) => {
      const token = `@[${title.replace(/[\]\n]/g, ' ').slice(0, 120)}](session:${map.current.get(title)})`;
      return acc.replace(new RegExp(`(^|\\s)@${esc(title)}(?=$|[\\s.,!?;:])`, 'g'), (_m, pre: string) => pre + token);
    }, t),
    clear: () => map.current.clear(),
  };
}

/** Sessions on this machine, running first then most recent, filtered by title and folder. */
export function MentionPicker({ base, exclude, query, home, onPick, className }: { base: string; exclude?: string; query: string; home?: string; onPick: (s: Session) => void; className?: string }) {
  const { data, isPending } = useQuery({ queryKey: [base, 'sessions'], queryFn: () => relay(base).sessions() });
  const q = query.toLowerCase();
  const hits = (data ?? []).filter((s) => s.id !== exclude && (s.title.toLowerCase().includes(q) || s.cwd.toLowerCase().includes(q)))
    .sort((a, b) => +(b.status === 'running') - +(a.status === 'running') || b.updated_at - a.updated_at).slice(0, 30);
  if (!isPending && !hits.length && /\s/.test(query)) return null; // "@foo bar" with no match is just text
  return (
    <div className={cn('no-scrollbar overflow-y-auto rounded-2xl border border-line bg-surface', className)} role="listbox" aria-label="Sessions">
      <div className="section-label sticky top-0 z-[1] bg-surface px-3.5 pt-2.5 pb-1">Sessions</div>
      {isPending && <div className="p-4 text-[13px] text-muted">Loading sessions…</div>}
      {!isPending && !hits.length && <div className="p-4 text-[13px] text-muted">No session matches @{query}</div>}
      {hits.map((s) => (
        <motion.button key={s.id} {...press} role="option" aria-selected={false}
          onMouseDown={(e) => e.preventDefault()} onClick={() => onPick(s)}
          className="flex min-h-12 w-full items-center gap-3 border-b border-line-soft px-3.5 py-2 text-left last:border-0">
          <span className={cn('size-[7px] shrink-0 rounded-full', s.status === 'running' ? 'bg-clay' : s.status === 'error' ? 'bg-bad' : 'bg-offline')} />
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="truncate text-[14px] font-medium text-ink">{s.title}</span>
            <span className="truncate font-mono text-[11.5px] text-muted">{tilde(s.cwd, home)}</span>
          </span>
          <span className="shrink-0 text-xs text-muted tabular-nums">{ago(s.updated_at)}</span>
        </motion.button>
      ))}
    </div>
  );
}

/** Prompt text with `@[Title](session:id)` tokens as tappable chips. */
// A `/skill` word: at the start or after a space, and followed by a space or the end (so not a path like /etc/hosts).
// ponytail: by shape, not checked against the folder's skill list; a lone "/word" in prose gets a chip too.
const TOKEN = new RegExp(`${MENTION.source}|(?<=^|\\s)/([\\w.:-]+)(?=\\s|$)`, 'g');

/** `@[Title](session:id)` as session chips and `/skill` words as skill chips. */
export function withChips(text: string, mid: string) {
  const out: React.ReactNode[] = [];
  let at = 0;
  for (const m of text.matchAll(TOKEN)) {
    out.push(text.slice(at, m.index), m[2]
      ? <a key={m.index} href={`#/m/${mid}/s/${m[2]}`} className="box-decoration-clone rounded-md bg-mention px-1 py-px font-medium text-rust-ink">@{m[1]}</a>
      : <span key={m.index} className="box-decoration-clone rounded-md bg-rust-tint px-1 py-px font-mono text-[0.92em] font-medium text-rust-ink">/{m[3]}</span>);
    at = m.index + m[0].length;
  }
  return at ? [...out, text.slice(at)] : text;
}

export function RenameForm({ title, onSave }: { title: string; onSave: (t: string) => void }) {
  const [v, setV] = useState(title);
  const t = v.replace(/\s+/g, ' ').trim();
  return (
    <form className="flex flex-col gap-3 px-5" onSubmit={(e) => { e.preventDefault(); if (t) onSave(t); }}>
      <label htmlFor="rename" className="sr-only">Session name</label>
      <input id="rename" autoFocus value={v} maxLength={120} onChange={(e) => setV(e.target.value)} onFocus={(e) => e.currentTarget.select()}
        className="h-12 w-full rounded-2xl border border-field bg-surface px-3.5 text-[15px] text-ink transition-shadow outline-none focus:shadow-[0_0_0_2px_var(--color-clay)]" />
      <Button size="lg" type="submit" disabled={!t}>Save</Button>
    </form>
  );
}
