import { useRef, useState, type ReactNode } from 'react';
import { motion, animate, useMotionValue, useTransform, type Transition } from 'motion/react';
import { Drawer } from 'vaul';
import { cn } from '@/lib/utils';
import * as Icon from '@/icons';

export const spring: Transition = { type: 'spring', stiffness: 420, damping: 36, mass: 0.9 };
export const soft: Transition = { type: 'spring', stiffness: 260, damping: 30 };
/** Spread onto any motion element for the 0.97 press feedback. */
export const press = { whileTap: { scale: 0.97 }, transition: spring } as const;

export const buzz = (ms: number | number[] = 18) => { try { navigator.vibrate?.(ms); } catch { /* unsupported */ } };

export const Skeleton = ({ className }: { className?: string }) => (
  <div className={cn('animate-pulse rounded-lg bg-sand', className)} />
);

/** Bottom sheet: vaul gives drag-to-dismiss with velocity-aware snap. */
export function Sheet({ open, onOpenChange, title, children, handleOnly, tall }: {
  open: boolean; onOpenChange: (o: boolean) => void; title: string; children: ReactNode; handleOnly?: boolean; tall?: boolean;
}) {
  return (
    <Drawer.Root open={open} onOpenChange={onOpenChange} handleOnly={handleOnly}>
      <Drawer.Portal>
        <Drawer.Overlay className="fixed inset-0 z-40 bg-ink/30" />
        <Drawer.Content aria-describedby={undefined}
          className={cn('fixed inset-x-0 bottom-0 z-50 mx-auto flex max-w-[600px] flex-col rounded-t-3xl bg-ivory outline-none', tall ? 'h-[88dvh]' : 'max-h-[85dvh]')}>
          <Drawer.Handle className="!mt-2 !mb-1 !h-[5px] !w-9 !bg-[#D6D3C8]" />
          <Drawer.Title className="px-5 pt-2 pb-3 font-serif text-[22px] font-semibold">{title}</Drawer.Title>
          <div className="flex min-h-0 flex-1 flex-col" style={{ paddingBottom: 'max(20px, env(safe-area-inset-bottom))' }}>{children}</div>
        </Drawer.Content>
      </Drawer.Portal>
    </Drawer.Root>
  );
}

/** Touch pull-to-refresh on a scroll container. Moves content with a transform, springs back. */
export function PullToRefresh({ onRefresh, children, className }: { onRefresh: () => Promise<unknown>; children: ReactNode; className?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const startY = useRef<number | null>(null);
  const y = useMotionValue(0);
  const [busy, setBusy] = useState(false);
  const TRIGGER = 64;
  const rotate = useTransform(y, [0, TRIGGER], [0, 300]);
  const opacity = useTransform(y, [0, 24, TRIGGER], [0, 0.5, 1]);
  const scale = useTransform(y, [0, TRIGGER], [0.6, 1]);

  const end = async () => {
    if (startY.current === null) return;
    startY.current = null;
    if (y.get() >= TRIGGER && !busy) {
      setBusy(true); buzz(10);
      animate(y, 52, spring);
      try { await onRefresh(); } finally { setBusy(false); animate(y, 0, soft); }
    } else animate(y, 0, soft);
  };

  return (
    <div ref={ref} className={cn('relative overflow-y-auto overscroll-y-contain', className)}
      onTouchStart={(e) => { if (!busy && ref.current!.scrollTop <= 0) startY.current = e.touches[0].clientY; }}
      onTouchMove={(e) => {
        if (startY.current === null) return;
        const dy = e.touches[0].clientY - startY.current;
        y.set(dy > 0 ? Math.min(110, dy * 0.5) : 0);
      }}
      onTouchEnd={end} onTouchCancel={end}>
      <motion.div aria-hidden style={{ opacity, scale, rotate: busy ? undefined : rotate }}
        animate={busy ? { rotate: [0, 360] } : undefined}
        transition={busy ? { repeat: Infinity, ease: 'linear', duration: 0.9 } : undefined}
        className="pointer-events-none absolute inset-x-0 top-3 mx-auto flex size-8 items-center justify-center text-clay">
        <Icon.Spark size={22} />
      </motion.div>
      <motion.div style={{ y }}>{children}</motion.div>
    </div>
  );
}
