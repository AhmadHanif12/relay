import { AnimatePresence, motion } from 'motion/react';
import { type Command } from '@/api';
import { cn } from '@/lib/utils';
import { press, spring } from '@/motion';
import * as Icon from '@/icons';

export function PickerRow({ label, value, hint, onClick }: { label: string; value: string; hint?: string; onClick: () => void }) {
  return (
    <motion.button {...press} onClick={onClick} className="flex min-h-14 w-full items-center gap-3 border-b border-line-soft px-3.5 py-2.5 text-left last:border-0">
      <span className="flex flex-1 flex-col gap-0.5">
        <span className="text-[14.5px] font-medium">{label}</span>
        {hint && <span className="text-[12.5px] text-muted">{hint}</span>}
      </span>
      <AnimatePresence mode="popLayout" initial={false}>
        <motion.span key={value} initial={{ opacity: 0, x: 8 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: -8 }} className="text-[14px] font-medium text-rust">{value}</motion.span>
      </AnimatePresence>
      <span className="text-muted"><Icon.Chevron /></span>
    </motion.button>
  );
}

export type Option = { key: string; label: string; desc?: string };

export function Options({ options, value, onPick }: { options: Option[]; value: string; onPick: (k: string) => void }) {
  return (
    <div className="no-scrollbar mx-5 min-h-0 overflow-y-auto rounded-2xl border border-line bg-white">
      {options.map((o, i) => (
        <motion.button key={o.key} {...press} onClick={() => onPick(o.key)}
          initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0, transition: { ...spring, delay: 0.05 + Math.min(i, 8) * 0.04 } }}
          className="flex min-h-14 w-full items-center gap-3 border-b border-line-soft px-3.5 py-2 text-left text-ink last:border-0">
          <span className="flex flex-1 flex-col gap-0.5">
            <span className="text-[14.5px] font-semibold">{o.label}</span>
            {o.desc && <span className="text-[12.5px] text-muted">{o.desc}</span>}
          </span>
          <Radio on={o.key === value} />
        </motion.button>
      ))}
    </div>
  );
}

export const Radio = ({ on }: { on: boolean }) => (
  <span className="relative size-[22px] shrink-0 rounded-full border-[1.5px] border-[#C9C6BB]">
    <AnimatePresence>
      {on && <motion.span initial={{ scale: 0 }} animate={{ scale: 1 }} exit={{ scale: 0 }} className="absolute -inset-[1.5px] rounded-full border-[7px] border-rust" />}
    </AnimatePresence>
  </span>
);

/** `/foo` typed alone at the start of a field → "foo"; anything else → null (picker closed). */
export const slashQuery = (text: string) => text.match(/^\/(\S*)$/)?.[1] ?? null;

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
    <div className={cn('no-scrollbar overflow-y-auto rounded-2xl border border-line bg-white', className)} role="listbox" aria-label="Commands">
      {!commands.length && <div className="p-4 text-[13px] text-muted">Loading commands…</div>}
      {commands.length > 0 && !hits.length && <div className="p-4 text-[13px] text-muted">No command matches /{query}</div>}
      {groups.map(([label, list]) => list.length > 0 && (
        <div key={label}>
          <div className="section-label sticky top-0 z-[1] bg-white px-3.5 pt-2.5 pb-1">{label}</div>
          {list.map((c) => (
            <motion.button key={c.name} {...press} role="option" aria-selected={false}
              onMouseDown={(e) => e.preventDefault() /* keep the field focused */} onClick={() => onPick(c.name)}
              className="flex min-h-12 w-full flex-col gap-0.5 border-b border-line-soft px-3.5 py-2 text-left last:border-0">
              <span className="flex min-w-0 items-baseline gap-2">
                <span className="truncate font-mono text-[13px] font-medium text-ink">/{c.name}</span>
                {c.argumentHint && <span className="shrink-0 truncate font-mono text-[11.5px] text-muted">{c.argumentHint}</span>}
              </span>
              {c.description && <span className="truncate text-[12.5px] text-muted">{c.description}</span>}
            </motion.button>
          ))}
        </div>
      ))}
    </div>
  );
}
