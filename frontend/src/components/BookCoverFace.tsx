import { useState, type CSSProperties } from 'react';
import {
  getFallbackCoverPalette,
  getFallbackCoverVariant,
} from '@/components/shelf/constants';
import '@/app/styles/book-cover.css';

export interface BookCoverFaceProps {
  coverUrl: string | null;
  titleLabel: string;
  author?: string;
  bookId: string;
  formatLabel: string;
  priority?: boolean;
  compact?: boolean;
}

/**
 * Shared book cover surface: renders the fetched cover image when available,
 * falling back to a deterministic stationery-styled typographic cover.
 */
export function BookCoverFace({
  coverUrl,
  titleLabel,
  author,
  bookId,
  formatLabel,
  priority = false,
  compact = false,
}: BookCoverFaceProps) {
  const [failedCoverUrl, setFailedCoverUrl] = useState<string | null>(null);

  if (coverUrl && failedCoverUrl !== coverUrl) {
    return (
      <img
        key={coverUrl}
        src={coverUrl}
        alt={titleLabel}
        fetchPriority={priority ? 'high' : undefined}
        loading={priority ? 'eager' : 'lazy'}
        decoding="async"
        className="absolute inset-0 size-full object-cover"
        onError={() => setFailedCoverUrl(coverUrl)}
      />
    );
  }

  const palette = getFallbackCoverPalette(bookId);
  const variant = getFallbackCoverVariant(bookId);
  const coverStyle = {
    '--cover-color': palette.bg,
    '--cover-ink': palette.fg,
    '--cover-dark-color': palette.darkBg,
    '--cover-dark-ink': palette.darkFg,
    '--cover-bar': palette.bar,
  } as CSSProperties;

  if (compact) {
    return (
      <div
        aria-hidden="true"
        data-compact="true"
        className="book-cover-fallback relative flex h-full w-full flex-col items-center justify-center gap-1 p-1.5 text-center"
        style={coverStyle}
      >
        <span className="book-cover-compact-accent" aria-hidden="true" />
        <p className="line-clamp-3 [overflow-wrap:anywhere] font-sans text-[10px] font-semibold leading-tight">
          {titleLabel}
        </p>
      </div>
    );
  }

  return (
    <div
      aria-hidden="true"
      data-variant={variant}
      className="book-cover-fallback relative flex size-full flex-col justify-between overflow-hidden text-left"
      style={coverStyle}
    >
      {variant === 'editorial' && <div className="book-cover-frame" aria-hidden="true" />}
      {variant === 'band' && <div className="book-cover-motif" aria-hidden="true" />}
      <div className="book-cover-accent" />
      <div className="book-cover-type relative z-[1] min-h-0 overflow-hidden font-sans">
        <p className="line-clamp-4 wrap-anywhere font-semibold text-pretty leading-snug tracking-[-0.015em]">
          {titleLabel}
        </p>
        {author && <p className="mt-1.5 truncate text-xs font-medium opacity-85">{author}</p>}
      </div>
      <div className="book-cover-footer relative z-[1] shrink-0">
        {variant === 'ruled' && <span className="book-cover-footer-tick" aria-hidden="true" />}
        <span className="book-cover-format shrink-0 truncate font-mono text-[10px] font-semibold leading-4">
          {formatLabel}
        </span>
      </div>
    </div>
  );
}
