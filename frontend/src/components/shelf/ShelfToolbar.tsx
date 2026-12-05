'use client';

import type { ReactNode } from 'react';

export interface ShelfToolbarProps {
  isOffline: boolean;
  isLoadingBooks: boolean;
  loadError: string | null;
  totalBookCount: number;
  uploadAction?: ReactNode;
  resumeAction?: ReactNode;
}

export function ShelfToolbar({
  isOffline,
  isLoadingBooks,
  loadError,
  totalBookCount,
  uploadAction,
  resumeAction,
}: ShelfToolbarProps) {
  return (
    <div className="mb-2 flex min-w-0 flex-col gap-2 sm:mb-3 sm:gap-4">
      <header className="flex min-w-0 items-center justify-between gap-3">
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
          <h1 className="font-heading text-2xl font-semibold leading-tight text-foreground sm:text-3xl">
            我的书库
          </h1>
          {!isOffline && !isLoadingBooks && !loadError && (
            <p
              className="whitespace-nowrap text-sm tabular-nums text-muted-foreground"
              aria-label={`藏书共 ${totalBookCount} 本`}
            >
              {totalBookCount} 本
            </p>
          )}
        </div>
        {uploadAction}
      </header>

      {resumeAction}
    </div>
  );
}
