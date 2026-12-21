import { useEffect, useRef, type ReactNode } from 'react';
import { CheckSquare, Settings2, SlidersHorizontal } from 'lucide-react';
import { UNCATEGORIZED_FILTER_ID } from './constants';
import { useLazyShelfMenu } from './loadShelfMenu';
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
  onOpenCategoryManager: () => void;
  onToggleSelectionMode: () => void;
  renderControls?: (manageAction: ReactNode) => ReactNode;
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
  onOpenCategoryManager,
  onToggleSelectionMode,
  renderControls,
}: ShelfCategoryBarProps) {
  const categoryStripRef = useRef<HTMLDivElement>(null);
  const {
    MenuComponent: ManageMenu,
    opened: manageMenuOpened,
    setOpened: setManageMenuOpened,
    triggerRef: manageTriggerRef,
    openLazyMenu: openManageMenu,
    handleLazyKeyDown: handleManageKeyDown,
    preloadShelfMenu,
  } = useLazyShelfMenu();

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
      { id: null, label: '全部', count: bookCounts.total },
      { id: UNCATEGORIZED_FILTER_ID, label: '未分类', count: bookCounts.uncategorized },
      ...categories.map((category) => ({
        id: category, label: category, count: bookCounts.categories[category],
      })),
    ].filter(({ id, count }) => id === null || count > 0);

    const manageButtonContent = (
      <>
        <SlidersHorizontal className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
        <span>
          <span className="hidden sm:inline">书库</span>管理
        </span>
      </>
    );

    const manageMenu = ManageMenu ? (
      <ManageMenu
        opened={manageMenuOpened}
        onChange={setManageMenuOpened}
        position="bottom-end"
        offset={6}
        width={168}
        radius="lg"
        shadow="md"
        zIndex={60}
        withinPortal
        classNames={{ item: 'shelf-settings-item' }}
      >
        <ManageMenu.Target>
          <button
            ref={manageTriggerRef}
            type="button"
            disabled={isBatchBusy}
            aria-label="更多书库操作"
            title="书库操作"
            data-selection-mode={selectionMode}
            className="shelf-organize-trigger inline-flex shrink-0 items-center justify-center gap-1 whitespace-nowrap px-2 text-xs font-medium sm:gap-1.5 sm:px-2.5 sm:text-sm"
            onKeyDown={(event) => {
              if (!isBatchBusy && !manageMenuOpened) handleManageKeyDown(event);
            }}
          >
            {manageButtonContent}
          </button>
        </ManageMenu.Target>
        <ManageMenu.Dropdown className="paper-menu max-w-[calc(100vw-1.5rem)] rounded-xl p-1.5">
          <ManageMenu.Item
            disabled={isBatchBusy}
            leftSection={<Settings2 strokeWidth={1.6} aria-hidden="true" />}
            onClick={onOpenCategoryManager}
          >
            管理分类
          </ManageMenu.Item>
          <ManageMenu.Item
            disabled={isBatchBusy}
            leftSection={<CheckSquare strokeWidth={1.6} aria-hidden="true" />}
            onClick={onToggleSelectionMode}
          >
            {selectionMode ? '取消选择' : '批量操作'}
          </ManageMenu.Item>
        </ManageMenu.Dropdown>
      </ManageMenu>
    ) : (
      <button
        ref={manageTriggerRef}
        type="button"
        disabled={isBatchBusy}
        aria-label="更多书库操作"
        aria-haspopup="menu"
        aria-expanded={false}
        title="书库操作"
        data-selection-mode={selectionMode}
        className="shelf-organize-trigger inline-flex shrink-0 items-center justify-center gap-1 whitespace-nowrap px-2 text-xs font-medium sm:gap-1.5 sm:px-2.5 sm:text-sm"
        onPointerEnter={preloadShelfMenu}
        onFocus={preloadShelfMenu}
        onClick={() => {
          if (!isBatchBusy) openManageMenu();
        }}
        onKeyDown={(event) => {
          if (!isBatchBusy) handleManageKeyDown(event);
        }}
      >
        {manageButtonContent}
      </button>
    );

    return (
      <div className="shelf-control-bar">
        <div className="shelf-category-strip relative min-w-0 lg:flex-1">
          <div
            ref={categoryStripRef}
            role="group"
            aria-label="书籍分类筛选"
            className="scrollbar-none flex min-w-0 items-center gap-1 overflow-x-auto lg:flex-wrap lg:overflow-visible"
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
                className="app-section-tab max-w-36 sm:max-w-44"
                title={id === null || id === UNCATEGORIZED_FILTER_ID ? undefined : label}
              >
                <span className="truncate">{label}</span>
                {count > 0 && (
                  <span
                    aria-hidden="true"
                    data-category-count={count}
                    className="shrink-0 text-xs tabular-nums opacity-70"
                  >
                    {count}
                  </span>
                )}
              </button>
            ))}
          </div>
        </div>

        {renderControls ? renderControls(manageMenu) : manageMenu}
      </div>
    );
  }

  if (showShelfControlsSkeleton) {
    return (
      <div
        className="flex min-w-0 items-center gap-2 sm:gap-3"
        aria-hidden="true"
        data-testid="shelf-category-skeleton"
      >
        <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden">
          <div className="paper-placeholder h-11 w-16 shrink-0 rounded-lg sm:h-9" />
          <div className="paper-placeholder h-11 w-18 shrink-0 rounded-lg sm:h-9" />
          <div className="paper-placeholder h-11 w-20 shrink-0 rounded-lg sm:h-9" />
        </div>
        <div className="paper-placeholder h-11 w-16 shrink-0 rounded-lg sm:h-9 sm:w-24" />
      </div>
    );
  }

  return null;
}
