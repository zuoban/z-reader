import { useEffect, useRef } from 'react';
import { Menu } from '@mantine/core';
import { CheckSquare, LayoutGrid, List, Settings2, SlidersHorizontal } from 'lucide-react';
import { UNCATEGORIZED_FILTER_ID } from './constants';
import type { BookLibrarySummary } from '@/lib/api';

export interface ShelfCategoryBarProps {
  showCategoryFilters: boolean;
  showShelfControlsSkeleton: boolean;
  categories: string[];
  bookCounts: BookLibrarySummary;
  selectedCategoryId: string | null;
  onSelectCategory: (categoryId: string | null) => void;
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
  selectionMode,
  isBatchBusy,
  viewMode,
  onViewModeChange,
  onOpenCategoryManager,
  onToggleSelectionMode,
}: ShelfCategoryBarProps) {
  const categoryStripRef = useRef<HTMLDivElement>(null);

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
      { id: null, label: '全部', count: bookCounts.total },
      { id: UNCATEGORIZED_FILTER_ID, label: '未分类', count: bookCounts.uncategorized },
      ...categories.map((category) => ({
        id: category, label: category, count: bookCounts.categories[category],
      })),
    ].filter(({ id, count }) => id === null || count > 0);

    return (
      <div className="flex min-w-0 items-center gap-1 sm:gap-4">
        <div className="shelf-category-strip relative min-w-0 flex-1">
          <div
            ref={categoryStripRef}
            role="group"
            aria-label="书籍分类筛选"
            className="scrollbar-none flex min-w-0 items-center gap-1 overflow-x-auto sm:flex-wrap sm:overflow-visible"
          >
            {shortcuts.map(({ id, label, count }) => (
              <button
                key={id === null ? 'all' : `category:${id}`}
                type="button"
                onClick={() => onSelectCategory(id)}
                onFocus={(event) => {
                  const strip = categoryStripRef.current;
                  if (strip && strip.scrollWidth > strip.clientWidth) {
                    event.currentTarget.scrollIntoView({ block: 'nearest', inline: 'nearest' });
                  }
                }}
                aria-pressed={selectedCategoryId === id}
                className="app-section-tab max-w-36 sm:min-h-9 sm:max-w-40"
                title={id === null || id === UNCATEGORIZED_FILTER_ID ? undefined : label}
              >
                <span className="truncate">{label}</span>
                {count > 0 && (
                  <span
                    aria-hidden="true"
                    data-category-count={count}
                    className="shrink-0 text-xs tabular-nums"
                  >
                    {count}
                  </span>
                )}
              </button>
            ))}
          </div>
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
              title="书库操作"
              data-selection-mode={selectionMode}
              className="shelf-organize-trigger inline-flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap px-2.5 text-xs sm:text-sm"
            >
              <SlidersHorizontal className="size-4" strokeWidth={1.5} aria-hidden="true" />
              <span>
                <span className="hidden sm:inline">书库</span>操作
              </span>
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
    );
  }

  if (showShelfControlsSkeleton) {
    return (
      <div
        className="flex min-w-0 items-center gap-1 sm:gap-4"
        aria-hidden="true"
        data-testid="shelf-category-skeleton"
      >
        <div className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden">
          <div className="paper-placeholder h-11 w-14 shrink-0 rounded-lg sm:h-9" />
          <div className="paper-placeholder h-11 w-16 shrink-0 rounded-lg sm:h-9" />
          <div className="paper-placeholder h-11 w-20 shrink-0 rounded-lg sm:h-9" />
        </div>
        <div className="paper-placeholder h-11 w-16 shrink-0 rounded-lg sm:h-9 sm:w-24" />
      </div>
    );
  }

  return null;
}
