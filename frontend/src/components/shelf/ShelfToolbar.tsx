import { useEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react';
import { ArrowRight, ArrowUpDown, BookOpen, Check, ChevronDown, LayoutGrid, List, Search, X } from 'lucide-react';
import { getFallbackCoverPalette } from './constants';
import { useLazyShelfMenu } from './loadShelfMenu';
import { useCoverUrl } from '@/hooks/useCoverUrl';
import { cn } from '@/lib/utils';
import type { Book, BookSort, ResumeBook } from '@/lib/api';

const SORT_OPTIONS: ReadonlyArray<{ value: BookSort; label: string }> = [
  { value: 'recent_read', label: '最近阅读' },
  { value: 'recent_added', label: '最近添加' },
  { value: 'title', label: '按书名' },
  { value: 'author', label: '按作者' },
];

export interface ShelfResumeButtonProps {
  resumeBook: ResumeBook;
  matchedBook?: Book;
  resumeLabel: string;
  resumePercentage: number;
  onRead: (bookId: string) => void;
  onPrefetch: (bookId: string) => void;
}

export function ShelfResumeButton({
  resumeBook,
  matchedBook,
  resumeLabel,
  resumePercentage,
  onRead,
  onPrefetch,
}: ShelfResumeButtonProps) {
  const [failedCoverUrl, setFailedCoverUrl] = useState<string | null>(null);
  const hasPotentialCover = Boolean(
    matchedBook && (
      matchedBook.cover_thumb_path
      || matchedBook.cover_path
      || (
        !matchedBook.cover_missing
        && !matchedBook.processing_state
        && (!matchedBook.format || ['epub', 'mobi', 'azw3'].includes(matchedBook.format.toLowerCase()))
      )
    )
  );
  const { coverUrl, ref: coverRef } = useCoverUrl(
    resumeBook.id,
    matchedBook?.cover_thumb_path || matchedBook?.cover_path,
    'thumb',
    hasPotentialCover
  );
  const palette = getFallbackCoverPalette(resumeBook.id);

  return (
    <button
      type="button"
      onClick={() => onRead(resumeBook.id)}
      onPointerEnter={() => onPrefetch(resumeBook.id)}
      onFocus={() => onPrefetch(resumeBook.id)}
      aria-label={`继续阅读：${resumeBook.title}（${resumeLabel}）`}
      title={resumeBook.title}
      className="shelf-resume flex min-h-12 w-full min-w-0 cursor-pointer items-center gap-3 rounded-xl px-3 py-1.5 text-left lg:min-h-[3.25rem] lg:max-w-[27rem] lg:flex-1 lg:px-3"
    >
      <div ref={coverRef} className="shelf-resume-cover" aria-hidden="true">
        {coverUrl && failedCoverUrl !== coverUrl ? (
          <img
            src={coverUrl}
            alt=""
            className="size-full object-cover"
            onError={() => setFailedCoverUrl(coverUrl)}
          />
        ) : (
          <div
            className="book-cover-fallback flex size-full items-center justify-center"
            style={{
              '--cover-color': palette.bg,
              '--cover-ink': palette.fg,
              '--cover-dark-color': palette.darkBg,
              '--cover-dark-ink': palette.darkFg,
            } as CSSProperties}
          >
            <BookOpen className="size-3.5 opacity-80" strokeWidth={1.75} />
          </div>
        )}
      </div>

      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex min-w-0 items-baseline gap-1.5">
          <span className="shrink-0 text-[11px] font-medium leading-4 text-primary">继续阅读</span>
          <span className="truncate text-sm font-semibold leading-5 text-foreground">
            {resumeBook.title}
          </span>
        </span>
        <span className="flex items-center gap-2" aria-hidden="true">
          <span className="h-1 flex-1 overflow-hidden rounded-full bg-secondary">
            <span
              className="block h-full rounded-full bg-primary"
              style={{ width: `${resumePercentage}%` }}
            />
          </span>
          <span className="shrink-0 text-[11px] font-medium leading-3 tabular-nums text-muted-foreground">
            {resumeLabel}
          </span>
        </span>
      </span>

      <ArrowRight className="size-4 shrink-0 text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />
    </button>
  );
}

interface ShelfFindControlsProps {
  searchText: string;
  sort: BookSort;
  viewMode: 'grid' | 'list';
  disabled: boolean;
  openSearchRef?: RefObject<(() => void) | null>;
  onSearchTextChange: (value: string) => void;
  onSortChange: (sort: BookSort) => void;
  onViewModeChange: (mode: 'grid' | 'list') => void;
  trailingAction?: ReactNode;
}

export function ShelfFindControls({
  searchText,
  sort,
  viewMode,
  disabled,
  openSearchRef,
  onSearchTextChange,
  onSortChange,
  onViewModeChange,
  trailingAction,
}: ShelfFindControlsProps) {
  const [searchOpen, setSearchOpen] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const searchTriggerRef = useRef<HTMLButtonElement>(null);
  const {
    MenuComponent: SortMenu,
    opened: sortMenuOpened,
    setOpened: setSortMenuOpened,
    triggerRef: sortTriggerRef,
    openLazyMenu: openSortMenu,
    handleLazyKeyDown: handleSortKeyDown,
    preloadShelfMenu,
  } = useLazyShelfMenu();
  const activeSortLabel = SORT_OPTIONS.find((option) => option.value === sort)?.label ?? '最近阅读';

  useEffect(() => {
    if (!openSearchRef) return;
    openSearchRef.current = () => {
      if (disabled) return;
      setSearchOpen(true);
      requestAnimationFrame(() => inputRef.current?.focus());
    };
    return () => {
      openSearchRef.current = null;
    };
  }, [disabled, openSearchRef]);

  function closeSearch() {
    setSearchOpen(false);
    requestAnimationFrame(() => searchTriggerRef.current?.focus());
  }

  function openSearch() {
    setSearchOpen(true);
    requestAnimationFrame(() => inputRef.current?.focus());
  }

  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1.5 sm:flex-nowrap sm:gap-2 lg:shrink-0">
      <button
        ref={searchTriggerRef}
        type="button"
        onClick={openSearch}
        disabled={disabled}
        aria-label="搜索书架"
        aria-expanded={searchOpen || Boolean(searchText)}
        aria-controls="shelf-search"
        className={`shelf-find-control w-10 shrink-0 cursor-pointer items-center justify-center sm:hidden ${searchOpen || searchText ? 'hidden' : 'inline-flex'}`}
      >
        <Search className="size-[17px]" aria-hidden="true" />
      </button>
      <div
        id="shelf-search"
        className={`shelf-find-control min-w-0 flex-1 items-center px-2.5 sm:flex sm:max-w-[16rem] lg:w-52 lg:flex-none ${searchOpen || searchText ? 'flex basis-full sm:basis-auto' : 'hidden'}`}
      >
        <Search className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        <input
          ref={inputRef}
          type="search"
          aria-label="搜索书名或作者"
          placeholder="搜索书名或作者"
          maxLength={200}
          value={searchText}
          disabled={disabled}
          onChange={(event) => onSearchTextChange(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && !event.nativeEvent.isComposing && searchText) {
              event.preventDefault();
              onSearchTextChange('');
            }
          }}
          className="min-w-0 flex-1 self-stretch bg-transparent px-2 text-base outline-none placeholder:text-muted-foreground sm:text-sm"
        />
        {(searchText || searchOpen) ? (
          <button
            type="button"
            aria-label={searchText ? '清除搜索' : '关闭搜索'}
            disabled={disabled}
            onClick={() => {
              if (!searchText) {
                closeSearch();
                return;
              }
              onSearchTextChange('');
              inputRef.current?.focus();
            }}
            className={`-mr-1.5 flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-secondary hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring ${searchText ? '' : 'sm:hidden'}`}
          >
            <X className="size-4" aria-hidden="true" />
          </button>
        ) : (
          <kbd
            aria-hidden="true"
            className="hidden shrink-0 rounded border border-border bg-surface-subtle px-1.5 py-0.5 font-mono text-[10px] font-medium leading-none text-muted-foreground lg:inline-flex"
          >
            /
          </kbd>
        )}
      </div>

      <div className="ml-auto flex shrink-0 items-center gap-1.5 sm:gap-2">
        {SortMenu ? (
          <SortMenu
            opened={sortMenuOpened}
            onChange={setSortMenuOpened}
            position="bottom-end"
            offset={6}
            width={160}
            radius="lg"
            shadow="md"
            zIndex={60}
            withinPortal
            classNames={{ item: 'shelf-settings-item' }}
          >
            <SortMenu.Target>
              <button
                ref={sortTriggerRef}
                type="button"
                disabled={disabled}
                aria-label={`书库排序：${activeSortLabel}`}
                title="书库排序"
                className="shelf-find-control inline-flex cursor-pointer items-center gap-1 whitespace-nowrap px-2 text-xs font-medium sm:gap-1.5 sm:px-3 sm:text-sm"
                onKeyDown={(event) => {
                  if (!disabled && !sortMenuOpened) handleSortKeyDown(event);
                }}
              >
                <ArrowUpDown className="hidden size-3.5 shrink-0 text-muted-foreground sm:block" strokeWidth={1.75} aria-hidden="true" />
                <span>{activeSortLabel}</span>
                <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />
              </button>
            </SortMenu.Target>
            <SortMenu.Dropdown className="paper-menu max-w-[calc(100vw-1.5rem)] rounded-xl p-1.5">
              {SORT_OPTIONS.map(({ value, label }) => {
                const isSelected = sort === value;
                return (
                  <SortMenu.Item
                    key={value}
                    aria-current={isSelected ? 'true' : undefined}
                    onClick={() => onSortChange(value)}
                    rightSection={
                      isSelected ? (
                        <Check className="size-3.5 text-primary" strokeWidth={2.2} aria-hidden="true" />
                      ) : null
                    }
                    className={cn(isSelected && 'bg-accent text-accent-foreground')}
                  >
                    {label}
                  </SortMenu.Item>
                );
              })}
            </SortMenu.Dropdown>
          </SortMenu>
        ) : (
          <button
            ref={sortTriggerRef}
            type="button"
            disabled={disabled}
            aria-label={`书库排序：${activeSortLabel}`}
            aria-haspopup="menu"
            aria-expanded={false}
            title="书库排序"
            className="shelf-find-control inline-flex cursor-pointer items-center gap-1 whitespace-nowrap px-2 text-xs font-medium sm:gap-1.5 sm:px-3 sm:text-sm"
            onPointerEnter={preloadShelfMenu}
            onFocus={preloadShelfMenu}
            onClick={() => {
              if (!disabled) openSortMenu();
            }}
            onKeyDown={(event) => {
              if (!disabled) handleSortKeyDown(event);
            }}
          >
            <ArrowUpDown className="hidden size-3.5 shrink-0 text-muted-foreground sm:block" strokeWidth={1.75} aria-hidden="true" />
            <span>{activeSortLabel}</span>
            <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />
          </button>
        )}

        <div
          role="group"
          aria-label="视图切换"
          className="shelf-view-toggle inline-flex items-center p-0.5"
        >
          <button
            type="button"
            disabled={disabled}
            aria-label="网格视图"
            title="网格视图"
            aria-pressed={viewMode === 'grid'}
            onClick={() => onViewModeChange('grid')}
            className="shelf-view-toggle-btn"
          >
            <LayoutGrid className="size-4" strokeWidth={1.75} aria-hidden="true" />
          </button>
          <button
            type="button"
            disabled={disabled}
            aria-label="列表视图"
            title="列表视图"
            aria-pressed={viewMode === 'list'}
            onClick={() => onViewModeChange('list')}
            className="shelf-view-toggle-btn"
          >
            <List className="size-4" strokeWidth={1.75} aria-hidden="true" />
          </button>
        </div>

        {trailingAction}
      </div>
    </div>
  );
}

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
    <header className="relative mb-2 flex min-w-0 flex-col gap-2 sm:mb-4 sm:gap-3 lg:flex-row lg:items-center lg:justify-between lg:gap-6">
      <div className="flex min-w-0 items-center justify-between gap-3 lg:contents">
        <div className="flex min-w-0 shrink-0 items-center gap-2.5 lg:order-1">
          <h1 className="font-heading text-2xl font-semibold leading-tight tracking-[-0.02em] text-foreground sm:text-[1.75rem]">
            我的书库
          </h1>
          {!isOffline && !isLoadingBooks && !loadError && (
            <span
              className="inline-flex h-6 items-center rounded-full border border-border bg-card px-2.5 text-xs font-medium whitespace-nowrap tabular-nums text-muted-foreground"
              aria-label={`藏书共 ${totalBookCount} 本`}
            >
              {totalBookCount} 本
            </span>
          )}
        </div>
        {uploadAction && (
          <div className="shrink-0 lg:order-3">{uploadAction}</div>
        )}
      </div>

      {resumeAction && (
        <div className="min-w-0 lg:order-2 lg:flex lg:flex-1 lg:justify-center">
          {resumeAction}
        </div>
      )}
    </header>
  );
}
