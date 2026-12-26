import { Loader2, Upload } from 'lucide-react';
import { cn } from '@/lib/utils';
import { SUPPORTED_FORMAT_LABELS } from './constants';
import { t } from '@/locales';

export interface ShelfDropOverlayProps {
  isUploading: boolean;
}

export function ShelfDropOverlay({ isUploading }: ShelfDropOverlayProps) {
  return (
    <div
      aria-live="polite"
      className="shelf-dropzone-overlay paper-reveal-soft pointer-events-none fixed inset-0 z-40 flex items-center justify-center p-6"
    >
      <div
        className={cn(
          'w-full max-w-sm rounded-[var(--radius-sheet)] border-2 border-dashed bg-card px-8 py-9 text-center shadow-[var(--shadow-3)]',
          isUploading ? 'border-border' : 'border-primary/45'
        )}
      >
        <div
          className={cn(
            'mx-auto flex size-12 items-center justify-center rounded-[var(--radius-card)] border',
            isUploading
              ? 'border-border bg-surface-subtle text-muted-foreground'
              : 'border-primary/20 bg-accent text-accent-foreground'
          )}
        >
          {isUploading ? (
            <Loader2
              className="size-5 animate-spin motion-reduce:animate-none"
              strokeWidth={1.75}
              aria-hidden="true"
            />
          ) : (
            <Upload className="size-5" strokeWidth={1.75} aria-hidden="true" />
          )}
        </div>
        <p className="mt-4 font-heading text-lg font-semibold tracking-[-0.01em] text-foreground">
          {isUploading ? t('正在上传图书，请稍候') : t('松开即可批量导入')}
        </p>
        <p className="mt-1.5 text-sm leading-5 text-muted-foreground">
          {isUploading
            ? t('请等待当前上传完成后再拖入新文件')
            : t('支持批量导入常见电子书格式')}
        </p>
        {!isUploading && (
          <div className="mt-4 flex flex-wrap items-center justify-center gap-1.5">
            {SUPPORTED_FORMAT_LABELS.map((format) => (
              <span
                key={format}
                className="rounded-md border border-border bg-surface-subtle px-2 py-0.5 font-mono text-[11px] font-medium text-subtle-foreground"
              >
                {format}
              </span>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
