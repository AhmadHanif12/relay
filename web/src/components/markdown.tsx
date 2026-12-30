import { createContext, Fragment, useContext, useState, type ReactNode } from 'react';
import { fileUrl } from '@/api';
import { Viewer } from '@/components/images';
import { openLocalLink } from '@/components/changes';

// ponytail: block-level subset (headings, GFM tables, images, paragraphs) + **bold** / `code` inline.
// Lists/links/fences render as plain text (except localhost links); swap in a real parser if replies need them.

export type Table = { head: string[]; rows: string[][]; align: ('left' | 'right' | 'center' | undefined)[] };

const cells = (line: string) => line.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
const isSep = (line?: string) => !!line && /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line);
const numeric = /^[~<>≈]?\s*[\d.,]+\s*[kmb%]?$/i;

type Block = { k: 'h'; level: number; text: string } | { k: 't'; table: Table } | { k: 'p'; text: string } | { k: 'i'; alt: string; path: string };

/** For the images in a reply, which are files on the computer; null: shown as text. */
export const MdImages = createContext<{ base: string; cwd?: string } | null>(null);

// ![alt](path), not inside `code`; the path may hold spaces and (balanced) parentheses. The app's MdImages.kt does the same.
const IMAGE = /(?<!`)!\[([^\]\n]*)\]\((<[^<>\n]+>|[^()<>\n]+(?:\([^()\n]*\)[^()<>\n]*)*)\)/g;
/** Where an image is on the computer; null = on the web (not fetched by itself) or not one to draw. */
function imagePath(src: string, cwd?: string): string | null {
  let p = src.trim().replace(/\s+(?:"[^"]*"|'[^']*')$/, '').replace(/^<(.*)>$/, '$1');
  if (p.startsWith('file://')) p = p.slice(7).replace(/^\/(?=[A-Za-z]:)/, '');
  else if (p.includes('://') || p.startsWith('data:')) return null;
  try { p = decodeURIComponent(p); } catch { /* a plain % in the name */ }
  if (!/\.(?:png|jpe?g|gif|webp)$/i.test(p)) return null;
  return /^(?:\/|[A-Za-z]:[\\/])/.test(p) ? p : cwd ? `${cwd}/${p}` : null;
}
/** A line cut around its images; null = none in it. */
function splitImages(line: string, cwd?: string): Block[] | null {
  const out: Block[] = [];
  let from = 0;
  const words = (to?: number) => { const text = line.slice(from, to); if (text.trim()) out.push({ k: 'p', text }); };
  for (const m of line.matchAll(IMAGE)) {
    const path = imagePath(m[2], cwd);
    if (!path) continue;
    words(m.index);
    out.push({ k: 'i', alt: m[1], path });
    from = m.index + m[0].length;
  }
  if (!from) return null;
  words();
  return out;
}

function MdImage({ url, alt, name }: { url: string; alt: string; name: string }) {
  const [open, setOpen] = useState(false), [failed, setFailed] = useState(false);
  if (failed) return <p className="m-0 font-sans text-[13px] text-muted">Couldn't load the image {name}</p>;
  return (
    <>
      <button onClick={() => setOpen(true)} aria-label={`Open image ${alt || name}`} className="max-w-full self-start overflow-hidden rounded-xl bg-sand">
        <img src={url} alt={alt} onError={() => setFailed(true)} className="block max-h-[420px] min-h-6 max-w-full" />
      </button>
      <Viewer url={open ? url : null} onClose={() => setOpen(false)} />
    </>
  );
}

export function parse(md: string, images?: { cwd?: string } | null): Block[] {
  const lines = md.split('\n');
  const out: Block[] = [];
  let para: string[] = [];
  const flush = () => { if (para.length) out.push({ k: 'p', text: para.join('\n') }); para = []; };
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const h = l.match(/^(#{1,6})\s+(.*)$/), pics = images && splitImages(l, images.cwd);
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
    } else if (pics) { flush(); out.push(...pics); }
    else if (!l.trim()) flush();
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

/** Tells a message's images from another's at the same path (a screenshot taken again). */
const version = (s: string) => { let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0; return h; };

export function Markdown({ text }: { text: string }) {
  const images = useContext(MdImages);
  return (
    <div className="flex flex-col gap-2.5 font-serif text-base leading-[1.55] break-words text-ink">
      {parse(text, images).map((b, i) =>
        b.k === 'h' ? <div key={i} className={b.level <= 2 ? 'pt-1 text-[18px] font-semibold' : 'pt-1 text-[16px] font-semibold'}>{inline(b.text)}</div>
          : b.k === 'i' ? <MdImage key={i} url={`${fileUrl(images!.base, b.path)}&v=${version(text)}`} alt={b.alt} name={b.path.split(/[\\/]/).pop()!} />
          : b.k === 't' ? <TableView key={i} t={b.table} />
            : <p key={i} className="m-0 whitespace-pre-wrap">{inline(b.text)}</p>)}
    </div>
  );
}
