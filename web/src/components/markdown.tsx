import { Fragment, type ReactNode } from 'react';
import { openLocalLink } from '@/components/changes';

// ponytail: block-level subset (headings, GFM tables, paragraphs) + **bold** / `code` inline.
// Lists/links/fences render as plain text (except localhost links); swap in a real parser if replies need them.

export type Table = { head: string[]; rows: string[][]; align: ('left' | 'right' | 'center' | undefined)[] };

const cells = (line: string) => line.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
const isSep = (line?: string) => !!line && /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line);
const numeric = /^[~<>≈]?\s*[\d.,]+\s*[kmb%]?$/i;

type Block = { k: 'h'; level: number; text: string } | { k: 't'; table: Table } | { k: 'p'; text: string };

export function parse(md: string): Block[] {
  const lines = md.split('\n');
  const out: Block[] = [];
  let para: string[] = [];
  const flush = () => { if (para.length) out.push({ k: 'p', text: para.join('\n') }); para = []; };
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const h = l.match(/^(#{1,6})\s+(.*)$/);
    if (h) { flush(); out.push({ k: 'h', level: h[1].length, text: h[2] }); }
    else if (l.trim().startsWith('|') && isSep(lines[i + 1])) {
      flush();
      const head = cells(l);
      const align = cells(lines[i + 1]).map((c) => (c.startsWith(':') && c.endsWith(':') ? 'center' : c.endsWith(':') ? 'right' : c.startsWith(':') ? 'left' : undefined));
      const rows: string[][] = [];
      while (lines[i + 2]?.trim().startsWith('|')) rows.push(cells(lines[++i + 1]));
      i++;
      // Unaligned numeric columns read better right-aligned.
      head.forEach((_, c) => { if (!align[c] && rows.length && rows.every((r) => numeric.test(r[c] ?? ''))) align[c] = 'right'; });
      out.push({ k: 't', table: { head, rows, align } });
    } else if (!l.trim()) flush();
    else para.push(l.replace(/ {2}$/, ''));
  }
  flush();
  return out;
}

// Dev-server links (http://localhost:5173/x): opened through a tailnet preview, since the phone can't reach this computer's localhost.
const LOCAL = String.raw`https?://(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):\d{2,5}(?:[/?#](?:[^\s<>()\[\]\x60'"]*[^\s<>()\[\]\x60'".,;:!?])?)?`;
const TOKENS = new RegExp(String.raw`(\*\*[^*]+\*\*|\x60[^\x60]+\x60|\[[^\]]+\]\(${LOCAL}\)|${LOCAL})`);
const isLocal = new RegExp(`^${LOCAL}$`);
const LocalLink = ({ href, children }: { href: string; children: ReactNode }) => (
  <a href={href} onClick={(e) => { e.preventDefault(); openLocalLink(href); }} className="text-rust-ink underline decoration-rust-ink/40 underline-offset-2">{children}</a>
);

export const inline = (s: string): ReactNode =>
  s.split(TOKENS).map((p, i) => {
    const link = p.match(/^\[([^\]]+)\]\((.*)\)$/);
    return p.startsWith('**') && p.endsWith('**') && p.length > 4 ? <strong key={i} className="font-semibold">{p.slice(2, -2)}</strong>
      : p.startsWith('`') && p.endsWith('`') && p.length > 2 ? (isLocal.test(p.slice(1, -1))
        ? <LocalLink key={i} href={p.slice(1, -1)}><code className="rounded bg-paper px-1 font-mono text-[0.85em]">{p.slice(1, -1)}</code></LocalLink>
        : <code key={i} className="rounded bg-paper px-1 font-mono text-[0.85em]">{p.slice(1, -1)}</code>)
        : link && isLocal.test(link[2]) ? <LocalLink key={i} href={link[2]}>{link[1]}</LocalLink>
          : isLocal.test(p) ? <LocalLink key={i} href={p}>{p}</LocalLink>
            : <Fragment key={i}>{p}</Fragment>;
  });

export function TableView({ t }: { t: Table }) {
  return (
    <div className="no-scrollbar overflow-x-auto rounded-xl border border-line bg-surface font-sans">
      <table className="w-full border-collapse text-[12.5px] leading-snug">
        <thead><tr>{t.head.map((h, c) => <th key={c} style={{ textAlign: t.align[c] ?? 'left' }} className="border-b border-line bg-paper px-2.5 py-1.5 font-semibold whitespace-nowrap text-body">{inline(h)}</th>)}</tr></thead>
        <tbody>
          {t.rows.map((r, i) => (
            <tr key={i} className="border-b border-line-soft last:border-0">
              {t.head.map((_, c) => (
                <td key={c} style={{ textAlign: t.align[c] }}
                  className={t.align[c] === 'right' ? 'px-2.5 py-1.5 font-mono text-[11.5px] whitespace-nowrap tabular-nums text-body' : 'min-w-24 px-2.5 py-1.5 text-ink [overflow-wrap:anywhere]'}>{inline(r[c] ?? '')}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function Markdown({ text }: { text: string }) {
  return (
    <div className="flex flex-col gap-2.5 font-serif text-base leading-[1.55] break-words text-ink">
      {parse(text).map((b, i) =>
        b.k === 'h' ? <div key={i} className={b.level <= 2 ? 'pt-1 text-[18px] font-semibold' : 'pt-1 text-[16px] font-semibold'}>{inline(b.text)}</div>
          : b.k === 't' ? <TableView key={i} t={b.table} />
            : <p key={i} className="m-0 whitespace-pre-wrap">{inline(b.text)}</p>)}
    </div>
  );
}
