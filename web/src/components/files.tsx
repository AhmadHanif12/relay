import { cn } from '@/lib/utils';
import * as Icon from '@/icons';

export const sizeLabel = (b: number) =>
  b < 1024 ? `${b} B` : b < 1048576 ? `${(b / 1024).toFixed(b < 10240 ? 1 : 0)} KB` : b < 1073741824 ? `${(b / 1048576).toFixed(1)} MB` : `${(b / 1073741824).toFixed(1)} GB`;

/** One downloadable file from a machine; the server sends it as an attachment, so the browser saves it. */
export function FileRow({ url, name, size, className }: { url: string; name: string; size: number; className?: string }) {
  return (
    <a href={url} download={name} className={cn('flex items-center gap-3 text-left text-ink', className)}>
      <span className="flex size-9 shrink-0 items-center justify-center rounded-[10px] bg-rust-tint text-rust-ink"><Icon.Doc /></span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="line-clamp-2 text-[14.5px] font-medium break-all">{name}</span>
        <span className="text-[12px] text-muted">{sizeLabel(size)} · Tap to download</span>
      </span>
      <span className="text-muted"><Icon.Download /></span>
    </a>
  );
}
