import { useEffect, useRef } from 'react';
import { UNCATEGORIZED_FILTER_ID } from './constants';
import { Chip } from '@/components/ui';
import { t } from '@/locales';
import type { BookLibrarySummary } from '@/lib/api';

export interface ShelfCategoryBarProps {
  showCategoryFilters: boolean;
  showShelfControlsSkeleton: boolean;
  categories: string[];
  bookCounts: BookLibrarySummary;
  selectedCategoryId: string | null;
  onSelectCategory: (categoryId: string | null) => void;
}

/**
 * Category filter chips. Scrolls horizontally with edge fades on narrow screens and wraps
 * on desktop. Library management lives in the toolbar row below (`ShelfListControls`).
 */
export function ShelfCategoryBar({
  showCategoryFilters,
  showShelfControlsSkeleton,
  categories,
  bookCounts,
  selectedCategoryId,
  onSelectCategory,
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
    strip.addEventListener('scroll', scheduleOverflowHint, { passive: true });
    updateOverflowHint();

    return () => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
      }
      resizeObserver.disconnect();
      strip.removeEventListener('scroll', scheduleOverflowHint);
    };
  }, [showCategoryFilters, categories, bookCounts]);

  if (showCategoryFilters) {
    const shortcuts = [
      { id: null, label: t('全部'), count: bookCounts.total },
      { id: UNCATEGORIZED_FILTER_ID, label: t('未分类'), count: bookCounts.uncategorized },
      ...categories.map((category) => ({
        id: category, label: category, count: bookCounts.categories[category],
      })),
    ].filter(({ id, count }) => id === null || count > 0);

    return (
      <div className="shelf-category-strip">
        <div
          ref={categoryStripRef}
          role="group"
          aria-label={t('书籍分类筛选')}
          className="shelf-category-chips scrollbar-none"
        >
          {shortcuts.map(({ id, label, count }) => (
            <Chip
              key={id === null ? 'all' : `category:${id}`}
              selected={selectedCategoryId === id}
              onClick={() => onSelectCategory(id)}
              onFocus={(event) => {
                const strip = categoryStripRef.current;
                if (strip && strip.scrollWidth > strip.clientWidth) {
                  event.currentTarget.scrollIntoView({ block: 'nearest', inline: 'nearest' });
                }
              }}
              className="max-w-44"
              title={id === null || id === UNCATEGORIZED_FILTER_ID ? undefined : label}
            >
              <span className="truncate">{label}</span>
              {count > 0 && (
                <span
                  aria-hidden="true"
                  data-category-count={count}
                  className="shrink-0 text-xs tabular-nums opacity-75"
                >
                  {count}
                </span>
              )}
            </Chip>
          ))}
        </div>
      </div>
    );
  }

  if (showShelfControlsSkeleton) {
    return (
      <div
        className="flex min-w-0 items-center gap-2"
        aria-hidden="true"
        data-testid="shelf-category-skeleton"
      >
        {[16, 20, 20, 16].map((width, index) => (
          <div
            key={index}
            className="shelf-skeleton-chip paper-placeholder"
            style={{ width: `${width * 0.25}rem` }}
          />
        ))}
      </div>
    );
  }

  return null;
}
