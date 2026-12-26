import { motion } from 'motion/react';
import { kTokens, type Context } from '@/api';
import { cn } from '@/lib/utils';
import { soft } from '@/motion';
import { parse, TableView, type Table } from '@/components/markdown';

type Cat = Context['categories'][number];
const SWATCH = ['#B4532F', '#D97757', '#E9A486', '#8A4B12', '#C98B5E', '#F2C7B2', '#6E3A1E'];
const BUFFER = 'var(--color-dim)';
const pct = (n: number, max: number) => `${+((n / max) * 100).toFixed(1)}%`;

/** Headline, segmented bar (used… | free | buffer), category rows; deferred tools folded away. */
export function ContextView({ data }: { data: Context }) {
  const used = data.categories.filter((c) => c.kind === 'used');
  const free = data.categories.filter((c) => c.kind === 'free');
  const buffer = data.categories.filter((c) => c.kind === 'buffer');
  const deferred = data.categories.filter((c) => c.kind === 'deferred');
  const w = (c: Cat) => `${(c.tokens / data.maxTokens) * 100}%`;
  return (
    <div className="flex flex-col gap-3 font-sans">
      <div className="flex items-baseline justify-between gap-3">
        <span className="font-mono text-[14px] font-semibold text-ink tabular-nums">{kTokens(data.totalTokens)} / {kTokens(data.maxTokens)}</span>
        <span className="text-[13px] font-medium text-muted tabular-nums">{data.percentage}% used</span>
      </div>
      <div className="flex h-2.5 overflow-hidden rounded-full bg-sand" role="meter" aria-valuenow={data.percentage} aria-valuemin={0} aria-valuemax={100} aria-label="Context used">
        {/* No breakdown (Codex sends none): one segment for the total. */}
        {!used.length && <motion.span className="h-full bg-clay" initial={{ width: 0 }} animate={{ width: `${Math.min(100, data.percentage)}%` }} transition={soft} />}
        {used.map((c, i) => (
          <motion.span key={c.name} className="h-full" style={{ backgroundColor: SWATCH[i % SWATCH.length] }}
            initial={{ width: 0 }} animate={{ width: w(c) }} transition={{ ...soft, delay: i * 0.04 }} />
        ))}
        <span className="flex-1" />
        {buffer.map((c) => (
          <motion.span key={c.name} className="h-full bg-[repeating-linear-gradient(135deg,var(--color-dim)_0_3px,var(--color-line)_3px_6px)]"
            initial={{ width: 0 }} animate={{ width: w(c) }} transition={soft} />
        ))}
      </div>
      <ul className="m-0 flex list-none flex-col gap-1.5 p-0 text-[13px]">
        {used.map((c, i) => <CatRow key={c.name} c={c} max={data.maxTokens} color={SWATCH[i % SWATCH.length]} />)}
        {free.map((c) => <CatRow key={c.name} c={c} max={data.maxTokens} color="var(--color-sand)" muted />)}
        {buffer.map((c) => <CatRow key={c.name} c={c} max={data.maxTokens} color={BUFFER} muted />)}
      </ul>
      {deferred.length > 0 && (
        <details className="group text-[12.5px] text-muted">
          <summary className="flex min-h-9 cursor-pointer list-none items-center gap-1.5">
            <span className="transition-transform group-open:rotate-90"><Chev /></span>
            Deferred, not loaded · {kTokens(deferred.reduce((n, c) => n + c.tokens, 0))}
          </summary>
          <ul className="m-0 flex list-none flex-col gap-1 p-0 pt-1">{deferred.map((c) => <CatRow key={c.name} c={c} max={data.maxTokens} muted />)}</ul>
        </details>
      )}
    </div>
  );
}

const Chev = () => <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.25} strokeLinecap="round" aria-hidden="true"><path d="M9 6l6 6-6 6" /></svg>;

const CatRow = ({ c, max, color, muted }: { c: Cat; max: number; color?: string; muted?: boolean }) => (
  <li className={cn('flex items-center gap-2', muted ? 'text-muted' : 'text-body')}>
    <span className="size-2.5 shrink-0 rounded-full" style={color ? { backgroundColor: color } : { border: '1px dashed var(--color-dim)' }} />
    <span className="min-w-0 flex-1 truncate">{c.name}</span>
    <span className="w-14 text-right font-mono text-[12px] tabular-nums">{kTokens(c.tokens)}</span>
    <span className="w-12 text-right font-mono text-[11.5px] text-muted tabular-nums">{pct(c.tokens, max)}</span>
  </li>
);

// --- /context slash-command output (synthetic assistant markdown) ---

const tokens = (s: string) => {
  const m = s.replace(/[~,\s]/g, '').match(/^([\d.]+)([kmb]?)$/i);
  return m ? Math.round(+m[1] * ({ k: 1e3, m: 1e6, b: 1e9 }[m[2].toLowerCase()] ?? 1)) : 0;
};
const kindOf = (name: string): Cat['kind'] =>
  /deferred/i.test(name) ? 'deferred' : /^free/i.test(name) ? 'free' : /buffer/i.test(name) ? 'buffer' : 'used';

export type ContextReport = { ctx: Context; sections: { title: string; table: Table }[] };

/** "## Context Usage" markdown → structured report, or null if this isn't one. */
export function parseContextReport(md: string): ContextReport | null {
  if (!/^##\s+Context Usage/.test(md.trim())) return null;
  const model = md.match(/\*\*Model:\*\*\s*(\S+)/)?.[1] ?? '';
  const t = md.match(/\*\*Tokens:\*\*\s*([\d.,]+[kmb]?)\s*\/\s*([\d.,]+[kmb]?)\s*\((\d+(?:\.\d+)?)%\)/i);
  if (!t) return null;
  const blocks = parse(md);
  const sections: ContextReport['sections'] = [];
  let categories: Cat[] = [];
  blocks.forEach((b, i) => {
    if (b.k !== 't') return;
    const prev = blocks[i - 1];
    const title = prev?.k === 'h' ? prev.text : 'Details';
    if (/usage by category/i.test(title)) categories = b.table.rows.map(([name, tok]) => ({ name, tokens: tokens(tok ?? ''), kind: kindOf(name) }));
    else sections.push({ title, table: b.table });
  });
  return { ctx: { model, totalTokens: tokens(t[1]), maxTokens: tokens(t[2]), percentage: +t[3], categories }, sections };
}

export function ContextReportCard({ report }: { report: ContextReport }) {
  return (
    <div className="flex flex-col gap-3 rounded-[14px] border border-line bg-surface p-3.5">
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-[14px] font-semibold text-ink">Context usage</span>
        <span className="truncate font-mono text-[11.5px] text-muted">{report.ctx.model}</span>
      </div>
      <ContextView data={report.ctx} />
      {report.sections.map((s) => (
        <details key={s.title} className="group border-t border-line-soft pt-1 font-sans">
          <summary className="flex min-h-10 cursor-pointer list-none items-center gap-1.5 text-[13px] font-medium text-body">
            <span className="text-muted transition-transform group-open:rotate-90"><Chev /></span>
            <span className="flex-1">{s.title}</span>
            <span className="rounded-full bg-paper px-2 py-0.5 text-[11px] text-muted tabular-nums">{s.table.rows.length}</span>
          </summary>
          <div className="max-h-80 overflow-y-auto pb-1"><TableView t={s.table} /></div>
        </details>
      ))}
    </div>
  );
}
