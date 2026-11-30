import type { ReactNode } from 'react';
import { motion } from 'motion/react';
import { press } from '@/motion';
import * as Icon from '@/icons';

/** Rounded search field plus a close button; [children] sit inside the field, after the input. */
export function SearchBar({ value, onChange, placeholder, onClose, onEnter, children }:
  { value: string; onChange: (v: string) => void; placeholder: string; onClose: () => void; onEnter?: (shift: boolean) => void; children?: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-1 items-center gap-1">
      <label className="flex h-11 min-w-0 flex-1 items-center gap-2 rounded-full border border-line bg-surface pr-1.5 pl-3.5 text-muted">
        <Icon.Search />
        <input autoFocus value={value} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} enterKeyHint="search"
          onKeyDown={(e) => { if (e.key === 'Escape') onClose(); else if (e.key === 'Enter') { e.preventDefault(); onEnter?.(e.shiftKey); } }}
          className="min-w-0 flex-1 bg-transparent text-[15px] text-ink outline-none placeholder:text-muted/70" />
        {children}
      </label>
      <motion.button {...press} onClick={onClose} aria-label="Close search" className="flex size-11 shrink-0 items-center justify-center text-ink"><Icon.Close /></motion.button>
    </div>
  );
}

/** [text] with each case-insensitive hit of [q] marked. */
export function Mark({ text, q }: { text: string; q: string }) {
  if (!q) return <>{text}</>;
  const parts = text.split(new RegExp(`(${q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`, 'gi'));
  return <>{parts.map((p, i) => (i % 2 ? <mark key={i} className="rounded-[3px] bg-rust-tint font-semibold text-ink">{p}</mark> : p))}</>;
}
