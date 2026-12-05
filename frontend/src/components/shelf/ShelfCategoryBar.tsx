'use client';

import { useEffect, useId, useRef } from 'react';
import { Menu } from '@mantine/core';
import { CheckSquare, ChevronDown, LayoutGrid, List, Settings2, SlidersHorizontal } from 'lucide-react';
import { UNCATEGORIZED_FILTER_ID, type ShelfReadingStatus } from './constants';

export type { ShelfReadingStatus };

const READING_STATUS_OPTIONS: ReadonlyArray<{
  id: ShelfReadingStatus;
  label: string;
}> = [
  { id: 'all', label: '全部状态' },
  { id: 'reading', label: '在读' },
  { id: 'unread', label: '未读' },
  { id: 'finished', label: '已读完' },
];

export interface ShelfCategoryBarProps {
  showCategoryFilters: boolean;
  showShelfControlsSkeleton: boolean;
  categories: string[];
  bookCounts: Record<string, number>;
  selectedCategoryId: string | null;
  onSelectCategory: (categoryId: string | null) => void;
  readingStatus: ShelfReadingStatus;
  onSelectReadingStatus: (status: ShelfReadingStatus) => void;
  readingCounts: { reading: number; unread: number; finished: number };
  selectionMode: boolean;
  isBatchBusy: boolean;
  viewMode: 'grid' | 'list';
  onViewModeChange: (mode: 'grid' | 'list') => void;
  onOpenCategoryManager: () => void;
  onToggleSelectionMode: () => void;
}

export function ShelfCategoryBar({
  showCategoryFilters,
  showShelfControlsSkeleton,
  categories,
  bookCounts,
  selectedCategoryId,
  onSelectCategory,
  readingStatus,
  onSelectReadingStatus,
  readingCounts,
  selectionMode,
  isBatchBusy,
  viewMode,
  onViewModeChange,
  onOpenCategoryManager,
  onToggleSelectionMode,
}: ShelfCategoryBarProps) {
  const categoryStripRef = useRef<HTMLDivElement>(null);
  const readingStatusId = useId();

  useEffect(() => {
    const strip = categoryStripRef.current;
    if (!showCategoryFilters || !strip) return;

    let rafId: number | null = null;
    const updateOverflowHint = () => {
      strip.parentElement?.toggleAttribute('data-prev-categories', strip.scrollLeft > 1);
      strip.parentElement?.toggleAttribute(
        'data-more-categories',
        strip.scrollWidth - strip.clientWidth - strip.scrollLeft > 1
      );
    };

    const scheduleOverflowHint = () => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = null;
        updateOverflowHint();
      });
    };

    const resizeObserver = new ResizeObserver(scheduleOverflowHint);
    resizeObserver.observe(strip);
    for (const chip of strip.children) resizeObserver.observe(chip);
    strip.addEventListener('scroll', updateOverflowHint, { passive: true });
    updateOverflowHint();

    return () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
      }
      resizeObserver.disconnect();
      strip.removeEventListener('scroll', updateOverflowHint);
    };
  }, [showCategoryFilters, categories, bookCounts]);

  if (showCategoryFilters) {
    const shortcuts = [
      { id: null, label: '全部', count: bookCounts.all },
      { id: UNCATEGORIZED_FILTER_ID, label: '未分类', count: bookCounts[UNCATEGORIZED_FILTER_ID] },
      ...categories.map((category) => ({ id: category, label: category, count: bookCounts[category] })),
    ].filter(({ id, count }) => id === null || count > 0);

    return (
      <div className="flex min-w-0 flex-col gap-2 sm:flex-row sm:items-center sm:gap-4">
        <div className="shelf-category-strip relative min-w-0 flex-1">
          <div
            ref={categoryStripRef}
            role="group"
            aria-label="书籍分类筛选"
            className="scrollbar-none flex min-w-0 snap-x items-center gap-1 overflow-x-auto sm:flex-wrap sm:overflow-visible"
          >
            {shortcuts.map(({ id, label, count }) => (
              <button
                key={id ?? ''}
                type="button"
                onClick={() => onSelectCategory(id)}
                aria-pressed={selectedCategoryId === id}
                className="shelf-filter-chip max-w-36 snap-start gap-1.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset sm:max-w-40"
                title={id === null || id === UNCATEGORIZED_FILTER_ID ? undefined : label}
              >
                <span className="truncate">{label}</span>
                {count > 0 && (
                  <span
                    aria-hidden="true"
                    data-category-count={count}
                    className="shrink-0 font-mono text-[11px] tabular-nums opacity-75"
                  >
                    {count}
                  </span>
                )}
              </button>
            ))}
          </div>
        </div>

        <div className="flex shrink-0 items-center justify-between gap-2 sm:gap-3">
          <div className="flex items-center gap-2 whitespace-nowrap text-xs text-muted-foreground">
            <label htmlFor={readingStatusId} className="sr-only sm:not-sr-only">阅读状态</label>
            <span className="relative inline-flex items-center">
              <select
                id={readingStatusId}
                value={readingStatus}
                onChange={(event) => onSelectReadingStatus(event.currentTarget.value as ShelfReadingStatus)}
                data-filtered={readingStatus !== 'all'}
                className="shelf-browse-control w-24 appearance-none pl-2.5 pr-6 text-[13px] tabular-nums"
              >
                {READING_STATUS_OPTIONS.map(({ id, label }) => (
                  <option key={id} value={id}>
                    {id === 'all' ? label : `${label} ${readingCounts[id]}`}
                  </option>
                ))}
              </select>
              <ChevronDown className="pointer-events-none absolute right-2 size-3.5" strokeWidth={1.5} aria-hidden="true" />
            </span>
          </div>

          <Menu
            position="bottom-end"
            offset={6}
            width={184}
            radius="lg"
            shadow="md"
            zIndex={60}
            withinPortal
            classNames={{ item: 'shelf-settings-item' }}
          >
            <Menu.Target>
              <button
                type="button"
                disabled={isBatchBusy}
                aria-label="更多书库操作"
                data-filtered={selectionMode}
                className="shelf-browse-control inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap px-2.5 text-xs"
              >
                <SlidersHorizontal className="size-4" strokeWidth={1.5} aria-hidden="true" />
                书库操作
              </button>
            </Menu.Target>
            <Menu.Dropdown className="paper-menu max-w-[calc(100vw-1.5rem)] rounded-xl p-1.5">
              <Menu.Item
                disabled={isBatchBusy}
                leftSection={<Settings2 strokeWidth={1.5} aria-hidden="true" />}
                onClick={onOpenCategoryManager}
              >
                管理分类
              </Menu.Item>
              <Menu.Item
                disabled={isBatchBusy}
                leftSection={<CheckSquare strokeWidth={1.5} aria-hidden="true" />}
                onClick={onToggleSelectionMode}
              >
                {selectionMode ? '取消选择' : '批量操作'}
              </Menu.Item>
              <Menu.Item
                disabled={isBatchBusy}
                leftSection={viewMode === 'list' ? <LayoutGrid strokeWidth={1.5} aria-hidden="true" /> : <List strokeWidth={1.5} aria-hidden="true" />}
                onClick={() => onViewModeChange(viewMode === 'list' ? 'grid' : 'list')}
              >
                {viewMode === 'list' ? '切换为网格视图' : '切换为列表视图'}
              </Menu.Item>
            </Menu.Dropdown>
          </Menu>
        </div>
      </div>
    );
  }

  if (showShelfControlsSkeleton) {
    return (
      <div
        className="flex min-w-0 flex-col gap-2 sm:flex-row sm:items-center sm:gap-4"
        aria-hidden="true"
        data-testid="shelf-category-skeleton"
      >
        <div className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden">
          <div className="skeleton-shimmer h-11 w-14 shrink-0 rounded-lg bg-secondary/70 sm:h-9" />
          <div className="skeleton-shimmer h-11 w-16 shrink-0 rounded-lg bg-secondary/70 sm:h-9" />
          <div className="skeleton-shimmer h-11 w-20 shrink-0 rounded-lg bg-secondary/70 sm:h-9" />
        </div>
        <div className="flex items-center justify-between gap-2 sm:gap-3">
          <div className="skeleton-shimmer h-11 w-36 rounded-lg bg-secondary/70 sm:h-9" />
          <div className="skeleton-shimmer h-11 w-20 rounded-lg bg-secondary/70 sm:h-9" />
        </div>
      </div>
    );
  }

  return null;
}
