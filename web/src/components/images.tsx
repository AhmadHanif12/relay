import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion } from 'motion/react';
import { toast } from 'sonner';
import type { InImage } from '@/api';
import { press, spring } from '@/motion';
import { cn } from '@/lib/utils';
import * as Icon from '@/icons';

export const MAX_IMAGES = 8;
const TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
const EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };
export const uploadUrl = (base: string, i: { id: string; media_type: string }) => `${base}/api/uploads/${i.id}.${EXT[i.media_type]}`;

const b64 = (blob: Blob) => new Promise<string>((ok, bad) => {
  const r = new FileReader();
  r.onload = () => ok((r.result as string).split(',')[1]);
  r.onerror = () => bad(r.error);
  r.readAsDataURL(blob);
});

/** Longest side <= 2000px, re-encoded JPEG q.85; GIFs and small in-bounds files go as-is. */
async function encode(f: File): Promise<InImage> {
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

export type Attachment = { id: number; file: File; url: string };
let nextId = 1;

/** Picked/pasted images for a composer: thumbnails via object URLs, encoded only on send. */
export function useAttachments() {
  const [items, setItems] = useState<Attachment[]>([]);
  const input = useRef<HTMLInputElement>(null);
  const add = (files: Iterable<File>) => {
    const imgs = [...files].filter((f) => f.type.startsWith('image/'));
    if (!imgs.length) return false;
    setItems((cur) => {
      const room = MAX_IMAGES - cur.length;
      if (imgs.length > room) toast(`Up to ${MAX_IMAGES} images per message`);
      return [...cur, ...imgs.slice(0, Math.max(0, room)).map((file) => ({ id: nextId++, file, url: URL.createObjectURL(file) }))];
    });
    return true;
  };
  return {
    items,
    add,
    remove: (id: number) => setItems((cur) => cur.filter((a) => a.id !== id || (URL.revokeObjectURL(a.url), false))),
    // ponytail: object URLs handed to an optimistic bubble aren't revoked; a few KB per sent image until reload.
    clear: () => setItems([]),
    restore: (prev: Attachment[]) => setItems(prev),
    encode: (list: Attachment[]) => Promise.all(list.map((a) => encode(a.file))),
    onPaste: (e: React.ClipboardEvent) => { if (add(e.clipboardData.files)) e.preventDefault(); },
    pick: () => input.current?.click(),
    input: (
      <input ref={input} type="file" accept="image/*" multiple hidden
        onChange={(e) => { add(e.target.files ?? []); e.target.value = ''; }} />
    ),
  };
}

export const AttachButton = ({ onClick }: { onClick: () => void }) => (
  <motion.button {...press} type="button" onMouseDown={(e) => e.preventDefault()} onClick={onClick} aria-label="Attach images"
    className="flex size-10 shrink-0 items-center justify-center rounded-full text-muted"><Icon.Image /></motion.button>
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
                  className="relative size-14 shrink-0">
                  <img src={a.url} alt={a.file.name} className="size-14 rounded-xl border border-line object-cover" />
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

function Viewer({ url, onClose }: { url: string | null; onClose: () => void }) {
  useEffect(() => {
    if (!url) return;
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    addEventListener('keydown', k);
    return () => removeEventListener('keydown', k);
  }, [url]);
  // ponytail: no pinch zoom; the image fits the screen. Add a gesture lib if people ask.
  return createPortal(
    <AnimatePresence>
      {url && (
        <motion.div key="viewer" role="dialog" aria-label="Image" onClick={onClose}
          initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
          className="fixed inset-0 z-[60] flex items-center justify-center bg-black/90 p-3">
          <motion.img src={url} alt="" initial={{ scale: 0.92 }} animate={{ scale: 1 }} exit={{ scale: 0.92 }} transition={spring}
            className="max-h-full max-w-full rounded-lg object-contain" />
          <button aria-label="Close image" className="absolute top-3 right-3 flex size-11 items-center justify-center rounded-full bg-white/15 text-white"
            style={{ marginTop: 'env(safe-area-inset-top)' }}><Icon.Close /></button>
        </motion.div>
      )}
    </AnimatePresence>,
    document.body,
  );
}
