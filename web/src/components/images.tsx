import { useEffect, useRef, useState, type DragEvent } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion } from 'motion/react';
import { toast } from 'sonner';
import { relay, type InImage } from '@/api';
import { sizeLabel } from '@/components/files';
import { press, spring } from '@/motion';
import { cn } from '@/lib/utils';
import * as Icon from '@/icons';

// 20: the Claude API's per-message count before its stricter 2000x2000 rule; encode() keeps each <= 2000 px.
export const MAX_IMAGES = 20;
// Other files are uploaded as they are (streamed) and named to the agent by path (server attach.ts has the same caps).
const MAX_FILES = 100, MAX_FILE = 2 * 1024 ** 3, MAX_GIF = 5 * 1024 * 1024; // GIF: sent as-is, the API takes <= 5 MB
// Images go as images (thumbnail, re-encoded); anything else, SVG included, is a file.
const isImage = (f: File) => f.type.startsWith('image/') && f.type !== 'image/svg+xml';
const TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
const EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
export const uploadUrl = (base: string, i: { id: string; media_type: string }) => `${base}/api/uploads/${i.id}.${EXT[i.media_type]}`;

const b64 = (blob: Blob) => new Promise<string>((ok, bad) => {
  const r = new FileReader();
  r.onload = () => ok((r.result as string).split(',')[1]);
  r.onerror = () => bad(r.error);
  r.readAsDataURL(blob);
});

/** Longest side <= 2000px, re-encoded JPEG q.85; GIFs (<= 5 MB) and small in-bounds files go as-is. */
async function encode(f: File): Promise<InImage> {
  if (f.type === 'image/gif' && f.size > MAX_GIF) throw new Error(`${f.name}: GIFs go as they are, up to 5 MB`);
  const bmp = f.type === 'image/gif' ? null : await createImageBitmap(f);
  const scale = bmp ? Math.min(1, 2000 / Math.max(bmp.width, bmp.height)) : 1;
  if (!bmp || (scale === 1 && f.size < 1_000_000 && TYPES.includes(f.type))) { bmp?.close(); return { media_type: f.type, data: await b64(f) }; }
  const c = document.createElement('canvas');
  c.width = Math.round(bmp.width * scale); c.height = Math.round(bmp.height * scale);
  const g = c.getContext('2d')!;
  g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); // transparent PNG -> white, not black
  g.drawImage(bmp, 0, 0, c.width, c.height); bmp.close();
  const blob = await new Promise<Blob>((ok, bad) => c.toBlob((b) => (b ? ok(b) : bad(new Error('encode failed'))), 'image/jpeg', 0.85));
  return { media_type: 'image/jpeg', data: await b64(blob) };
}

/** Revoke an optimistic bubble's blob URLs once the server copies are decoded (and cached), so the swap never flashes. */
export const freeWhenLoaded = (blobs: string[], urls: string[]) =>
  Promise.allSettled(urls.map((u) => { const i = new Image(); i.src = u; return i.decode(); }))
    .then(() => blobs.forEach((b) => URL.revokeObjectURL(b)));

const hasFiles = (e: DragEvent) => e.dataTransfer.types.includes('Files');

/** url: object URL of an image; '' for any other file. */
export type Attachment = { id: number; file: File; url: string };
let nextId = 1;

/** Picked/pasted files for a composer: images as thumbnails (object URLs, encoded only on send), others as chips
 *  (uploaded only on send). */
export function useAttachments() {
  const [items, setItems] = useState<Attachment[]>([]);
  const [over, setOver] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const add = (files: Iterable<File>) => {
    const all = [...files];
    if (!all.length) return false;
    const big = all.filter((f) => !isImage(f) && f.size > MAX_FILE);
    if (big.length) toast(`Over 2 GB: ${big.map((f) => f.name).join(', ')}`);
    setItems((cur) => {
      const imgs = all.filter(isImage), rest = all.filter((f) => !isImage(f) && f.size <= MAX_FILE);
      const imgRoom = MAX_IMAGES - cur.filter((a) => a.url).length, fileRoom = MAX_FILES - cur.filter((a) => !a.url).length;
      if (imgs.length > imgRoom) toast(`Up to ${MAX_IMAGES} images per message`);
      if (rest.length > fileRoom) toast(`Up to ${MAX_FILES} files per message`);
      return [...cur,
        ...imgs.slice(0, Math.max(0, imgRoom)).map((file) => ({ id: nextId++, file, url: URL.createObjectURL(file) })),
        ...rest.slice(0, Math.max(0, fileRoom)).map((file) => ({ id: nextId++, file, url: '' }))];
    });
    return true;
  };
  return {
    items,
    add,
    remove: (id: number) => setItems((cur) => cur.filter((a) => a.id !== id || (URL.revokeObjectURL(a.url), false))),
    /** Pass revoke=false when the URLs live on in an optimistic bubble (freed later by freeWhenLoaded). */
    clear: (revoke = true) => setItems((cur) => { if (revoke) cur.forEach((a) => URL.revokeObjectURL(a.url)); return []; }),
    restore: (prev: Attachment[]) => setItems(prev),
    encode: (list: Attachment[]) => Promise.all(list.filter((a) => a.url).map((a) => encode(a.file))),
    /** Stores the non-image files on the machine; their paths there, for the prompt. */
    upload: async (base: string, list: Attachment[]) => { const out: string[] = []; for (const a of list) if (!a.url) out.push((await relay(base).upload(a.file)).path); return out; },
    onPaste: (e: React.ClipboardEvent) => { if (add(e.clipboardData.files)) e.preventDefault(); },
    pick: () => input.current?.click(),
    /** Spread on a drop target; `over` is true while files hover it. */
    over,
    drop: {
      onDragOver: (e: DragEvent) => { if (hasFiles(e)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; setOver(true); } },
      onDragLeave: (e: DragEvent) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setOver(false); },
      onDrop: (e: DragEvent) => { setOver(false); if (hasFiles(e)) { e.preventDefault(); add(e.dataTransfer.files); } },
    },
    input: (
      <input ref={input} type="file" multiple hidden
        onChange={(e) => { add(e.target.files ?? []); e.target.value = ''; }} />
    ),
  };
}

export const AttachButton = ({ onClick }: { onClick: () => void }) => (
  <motion.button {...press} type="button" onMouseDown={(e) => e.preventDefault()} onClick={onClick} aria-label="Attach files"
    className="flex size-10 shrink-0 items-center justify-center rounded-full text-muted"><Icon.Clip /></motion.button>
);

/** Thumbnail strip above an input. */
export function Thumbs({ items, onRemove, className }: { items: Attachment[]; onRemove: (id: number) => void; className?: string }) {
  return (
    <AnimatePresence initial={false}>
      {items.length > 0 && (
        <motion.div key="thumbs" initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} className="overflow-hidden">
          <div className={cn('no-scrollbar flex gap-2 overflow-x-auto pt-1.5 pr-1.5', className)}>
            <AnimatePresence initial={false}>
              {items.map((a) => (
                <motion.div key={a.id} layout initial={{ scale: 0.6, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} exit={{ scale: 0.6, opacity: 0 }} transition={spring}
                  className={cn('relative h-14 shrink-0', a.url ? 'w-14' : 'max-w-52')}>
                  {a.url ? <img src={a.url} alt={a.file.name} className="size-14 rounded-xl border border-line object-cover" />
                    : <div className="flex h-14 items-center gap-2 rounded-xl border border-line bg-surface pr-4 pl-2.5 text-ink">
                        <span className="shrink-0 text-rust-ink"><Icon.Doc /></span>
                        <span className="flex min-w-0 flex-col"><span className="truncate text-[13px] font-medium">{a.file.name}</span><span className="text-[11.5px] text-muted">{sizeLabel(a.file.size)}</span></span>
                      </div>}
                  <button type="button" onClick={() => onRemove(a.id)} aria-label={`Remove ${a.file.name}`}
                    className="absolute -top-1.5 -right-1.5 flex size-6 items-center justify-center rounded-full border-2 border-surface bg-ink text-ivory">
                    <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3.5" strokeLinecap="round"><path d="M6 6l12 12M18 6L6 18" /></svg>
                  </button>
                </motion.div>
              ))}
            </AnimatePresence>
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

/** Image grid inside a user bubble (up to 3 per row); tap opens the full-screen viewer. */
export function ImageGrid({ urls }: { urls: string[] }) {
  const [open, setOpen] = useState<string | null>(null);
  return (
    <>
      <div className={cn('grid gap-1.5', urls.length === 1 ? 'grid-cols-1' : urls.length === 2 ? 'grid-cols-2' : 'grid-cols-3')}>
        {urls.map((u, i) => (
          <motion.button key={u} {...press} onClick={() => setOpen(u)} aria-label={`Open image ${i + 1}`} className="overflow-hidden rounded-xl bg-sand">
            <img src={u} alt="" loading="lazy" className={cn('block object-cover', urls.length === 1 ? 'max-h-60 w-full' : 'aspect-square w-full max-w-[120px]')} />
          </motion.button>
        ))}
      </div>
      <Viewer url={open} onClose={() => setOpen(null)} />
    </>
  );
}

type Z = { s: number; x: number; y: number };
const ONE: Z = { s: 1, x: 0, y: 0 };
const MAX_ZOOM = 6;
/** Scale by k about point (cx, cy), measured from the viewport centre, keeping that point still. */
const zoomAt = (z: Z, k: number, cx: number, cy: number): Z => {
  const s = Math.min(MAX_ZOOM, Math.max(1, z.s * k));
  if (s === 1) return ONE;
  const r = s / z.s;
  return { s, x: cx - (cx - z.x) * r, y: cy - (cy - z.y) * r };
};

// ponytail: pan is unclamped (can drag the image off-screen); double-click or Esc recovers. Clamp to bounds if it annoys.
/** Full-screen viewer: wheel/pinch zoom, drag to pan when zoomed, double-click toggles 2.5x. Tap the backdrop or Esc to close. */
export function Viewer({ url, onClose }: { url: string | null; onClose: () => void }) {
  const [z, setZ] = useState(ONE);
  const pts = useRef(new Map<number, { x: number; y: number }>());
  const moved = useRef(false);
  useEffect(() => {
    if (!url) return;
    setZ(ONE);
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    addEventListener('keydown', k);
    return () => removeEventListener('keydown', k);
  }, [url]);
  const rel = (x: number, y: number) => [x - innerWidth / 2, y - innerHeight / 2] as const;
  const onMove = (e: React.PointerEvent) => {
    const p = pts.current;
    const prev = p.get(e.pointerId);
    if (!prev) return;
    const cur = { x: e.clientX, y: e.clientY };
    if (Math.hypot(cur.x - prev.x, cur.y - prev.y) > 2) moved.current = true;
    if (p.size === 2) {
      const [a, b] = [...p.entries()].map(([id, v]) => (id === e.pointerId ? cur : v));
      const [a0, b0] = [...p.values()];
      const k = Math.hypot(a.x - b.x, a.y - b.y) / (Math.hypot(a0.x - b0.x, a0.y - b0.y) || 1);
      const [mx, my] = rel((a.x + b.x) / 2, (a.y + b.y) / 2);
      const [dx, dy] = [(a.x + b.x - a0.x - b0.x) / 2, (a.y + b.y - a0.y - b0.y) / 2];
      setZ((z) => { const n = zoomAt(z, k, mx, my); return n.s === 1 ? n : { ...n, x: n.x + dx, y: n.y + dy }; });
    } else if (p.size === 1) setZ((z) => (z.s > 1 ? { ...z, x: z.x + cur.x - prev.x, y: z.y + cur.y - prev.y } : z));
    p.set(e.pointerId, cur);
  };
  return createPortal(
    <AnimatePresence>
      {url && (
        <motion.div key="viewer" role="dialog" aria-label="Image"
          initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
          className="fixed inset-0 z-[60] flex touch-none items-center justify-center overflow-hidden bg-black/90 p-3 select-none"
          onWheel={(e) => { const [cx, cy] = rel(e.clientX, e.clientY); setZ((z) => zoomAt(z, Math.exp(-e.deltaY * 0.002), cx, cy)); }}
          onPointerDown={(e) => { if (!pts.current.size) moved.current = false; pts.current.set(e.pointerId, { x: e.clientX, y: e.clientY }); }}
          onPointerMove={onMove}
          onPointerUp={(e) => pts.current.delete(e.pointerId)} onPointerCancel={(e) => pts.current.delete(e.pointerId)}
          onDoubleClick={(e) => { const [cx, cy] = rel(e.clientX, e.clientY); setZ((z) => (z.s > 1 ? ONE : zoomAt(z, 2.5, cx, cy))); }}
          onClick={(e) => { if (!moved.current && (e.target as HTMLElement).tagName !== 'IMG') onClose(); }}>
          <div className="absolute inset-3 flex items-center justify-center"
            style={{ transform: `translate(${z.x}px, ${z.y}px) scale(${z.s})`, transition: pts.current.size ? 'none' : 'transform .18s ease-out' }}>
            <motion.img src={url} alt="" draggable={false} initial={{ scale: 0.92 }} animate={{ scale: 1 }} exit={{ scale: 0.92 }} transition={spring}
              className={cn('max-h-full max-w-full rounded-lg object-contain', z.s > 1 ? 'cursor-grab' : 'cursor-zoom-in')} />
          </div>
          <button aria-label="Close image" className="absolute top-3 right-3 flex size-11 items-center justify-center rounded-full bg-white/15 text-white"
            style={{ marginTop: 'env(safe-area-inset-top)' }}><Icon.Close /></button>
        </motion.div>
      )}
    </AnimatePresence>,
    document.body,
  );
}
