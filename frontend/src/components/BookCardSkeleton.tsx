'use client';

import type { CSSProperties } from 'react';
import { SHELF_GRID_GAP_PX, SHELF_GRID_MIN_COL_PX } from '@/lib/shelf-grid';

const skeletonGridStyle = {
  '--shelf-grid-mobile-gap': `${SHELF_GRID_GAP_PX.mobile}px`,
  '--shelf-grid-desktop-gap': `${SHELF_GRID_GAP_PX.desktop}px`,
  '--shelf-grid-sm-column': `${SHELF_GRID_MIN_COL_PX.sm}px`,
  '--shelf-grid-lg-column': `${SHELF_GRID_MIN_COL_PX.lg}px`,
} as CSSProperties;

export function BookCardSkeleton() {
  return (
    <div className="shelf-book-card flex min-w-0 flex-col">
      <div className="shelf-book-cover">
        <div className="skeleton-shimmer h-full w-full" aria-hidden="true" />
      </div>
      <div className="shelf-book-details">
        <div className="space-y-2">
          <div className="skeleton-shimmer h-4 w-4/5 rounded-xs" aria-hidden="true" />
          <div className="skeleton-shimmer h-3 w-1/2 rounded-xs" aria-hidden="true" />
        </div>
        <div className="space-y-1.5">
          <div className="flex h-5 items-center justify-between gap-2">
            <div className="skeleton-shimmer h-4 w-12 rounded-md bg-secondary/70" aria-hidden="true" />
            <div className="skeleton-shimmer h-3 w-8 rounded-xs" aria-hidden="true" />
          </div>
          <div className="flex h-3 items-center gap-2">
            <div className="skeleton-shimmer h-1 flex-1 rounded-full" aria-hidden="true" />
            <div className="skeleton-shimmer h-3 w-7 shrink-0 rounded-xs" aria-hidden="true" />
          </div>
        </div>
      </div>
      <div className="shelf-book-actions">
        <div className="skeleton-shimmer h-3.5 w-16 rounded-xs" aria-hidden="true" />
        <div className="skeleton-shimmer h-3.5 w-3.5 rounded-xs" aria-hidden="true" />
      </div>
    </div>
  );
}

export function BookRowSkeleton() {
  return (
    <div className="shelf-book-row flex min-w-0 items-center gap-2 px-3 py-2.5 sm:gap-3 sm:px-4">
      <div className="shelf-book-row-main min-w-0 flex-1">
        <div
          className="skeleton-shimmer h-16 w-11 shrink-0 rounded-md"
          style={{ gridArea: 'cover' }}
          aria-hidden="true"
        />
        <div className="min-w-0 space-y-1.5" style={{ gridArea: 'identity' }}>
          <div className="skeleton-shimmer h-4 w-3/5 max-w-xs rounded-xs" aria-hidden="true" />
          <div className="skeleton-shimmer h-3 w-24 rounded-xs" aria-hidden="true" />
        </div>
        <div style={{ gridArea: 'category' }}>
          <div className="skeleton-shimmer h-5 w-12 rounded-md" aria-hidden="true" />
        </div>
        <div className="flex items-center gap-1.5" style={{ gridArea: 'format' }}>
          <div className="skeleton-shimmer h-4 w-10 rounded" aria-hidden="true" />
          <div className="skeleton-shimmer h-3 w-10 rounded-xs" aria-hidden="true" />
        </div>
        <div className="flex w-full items-center gap-2" style={{ gridArea: 'progress' }}>
          <div className="skeleton-shimmer h-1 flex-1 rounded-full" aria-hidden="true" />
          <div className="skeleton-shimmer h-3 w-8 shrink-0 rounded-xs" aria-hidden="true" />
        </div>
      </div>
      <div className="hidden shrink-0 justify-end sm:flex sm:w-8" aria-hidden="true">
        <div className="skeleton-shimmer h-8 w-8 rounded-md" />
      </div>
    </div>
  );
}

export function BookCardSkeletonGrid({
  count = 6,
  viewMode = 'grid',
}: {
  count?: number;
  viewMode?: 'grid' | 'list';
}) {
  return (
    <div
      className="shelf-skeleton-container"
      role="status"
      aria-live="polite"
      aria-busy="true"
      aria-label="正在加载书库"
    >
      <span className="sr-only">正在加载书库…</span>
      {viewMode === 'list' ? (
        <div className="shelf-book-ledger" data-skeleton-mode="list" aria-hidden="true">
          <div className="shelf-book-ledger-head hidden items-center gap-3 px-4 py-2 md:flex">
            <div className="shelf-book-ledger-grid min-w-0 flex-1">
              <div className="skeleton-shimmer h-3 w-10 rounded-xs" />
              <div className="skeleton-shimmer h-3 w-10 rounded-xs" />
              <div className="skeleton-shimmer hidden h-3 w-14 rounded-xs lg:block" />
              <div className="skeleton-shimmer h-3 w-14 rounded-xs" />
            </div>
            <div className="w-8 shrink-0" />
          </div>
          <div className="shelf-book-ledger-list">
            {Array.from({ length: count }, (_, index) => (
              <BookRowSkeleton key={index} />
            ))}
          </div>
        </div>
      ) : (
        <div className="shelf-skeleton-grid" style={skeletonGridStyle} aria-hidden="true">
          {Array.from({ length: count }, (_, index) => (
            <BookCardSkeleton key={index} />
          ))}
        </div>
      )}
    </div>
  );
}
