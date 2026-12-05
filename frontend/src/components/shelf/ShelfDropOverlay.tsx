'use client';

import { Loader2, Upload } from 'lucide-react';
import { cn } from '@/lib/utils';
import { SUPPORTED_FORMAT_LABELS } from './constants';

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
          'paper-panel w-full max-w-sm rounded-2xl border-dashed px-8 py-8 text-center',
          !isUploading && 'border-primary/50'
        )}
      >
        <div className="mx-auto flex size-8 items-center justify-center text-muted-foreground">
          {isUploading ? (
            <Loader2
              className="h-5 w-5 animate-spin motion-reduce:animate-none"
              strokeWidth={1.75}
              aria-hidden="true"
            />
          ) : (
            <Upload className="h-5 w-5" strokeWidth={1.6} aria-hidden="true" />
          )}
        </div>
        <p className="mt-4 font-heading text-lg text-foreground">
          {isUploading ? '正在上传图书，请稍候' : '松开即可批量导入'}
        </p>
        <p className="mt-1.5 text-xs leading-5 text-muted-foreground">
          {isUploading
            ? '请等待当前上传完成后再拖入新文件'
            : '支持批量导入常见电子书格式'}
        </p>
        {!isUploading && (
          <p className="mt-4 font-mono text-xs text-muted-foreground">
            {SUPPORTED_FORMAT_LABELS.join(' / ')}
          </p>
        )}
      </div>
    </div>
  );
}
