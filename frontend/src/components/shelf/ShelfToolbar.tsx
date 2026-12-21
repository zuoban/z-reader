import { useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Menu } from '@mantine/core';
import { ArrowUpDown, Check, ChevronDown, LayoutGrid, List, Search, X } from 'lucide-react';
import { cn } from '@/lib/utils';
import type { BookSort } from '@/lib/api';

const SORT_OPTIONS: ReadonlyArray<{ value: BookSort; label: string }> = [
  { value: 'recent_read', label: '最近阅读' },
  { value: 'recent_added', label: '最近添加' },
  { value: 'title', label: '按书名' },
  { value: 'author', label: '按作者' },
];

interface ShelfFindControlsProps {
  searchText: string;
  sort: BookSort;
  viewMode: 'grid' | 'list';
  disabled: boolean;
  onSearchTextChange: (value: string) => void;
  onSortChange: (sort: BookSort) => void;
  onViewModeChange: (mode: 'grid' | 'list') => void;
}

export function ShelfFindControls({
  searchText,
  sort,
  viewMode,
  disabled,
  onSearchTextChange,
  onSortChange,
  onViewModeChange,
}: ShelfFindControlsProps) {
  const [searchOpen, setSearchOpen] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const searchTriggerRef = useRef<HTMLButtonElement>(null);
  const activeSortLabel = SORT_OPTIONS.find((option) => option.value === sort)?.label ?? '最近阅读';

  function closeSearch() {
    setSearchOpen(false);
    requestAnimationFrame(() => searchTriggerRef.current?.focus());
  }

  function openSearch() {
    setSearchOpen(true);
    requestAnimationFrame(() => inputRef.current?.focus());
  }

  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2 sm:flex-nowrap">
      <button
        ref={searchTriggerRef}
        type="button"
        onClick={openSearch}
        disabled={disabled}
        aria-label="搜索书架"
        aria-expanded={searchOpen || Boolean(searchText)}
        aria-controls="shelf-search"
        className={`shelf-find-control w-11 cursor-pointer items-center justify-center sm:hidden ${searchOpen || searchText ? 'hidden' : 'inline-flex'}`}
      >
        <Search className="size-[17px]" aria-hidden="true" />
      </button>
      <div
        id="shelf-search"
        className={`shelf-find-control min-w-0 flex-1 items-center px-3 sm:flex sm:max-w-sm ${searchOpen || searchText ? 'flex' : 'hidden'}`}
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
        {(searchText || searchOpen) && (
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
            className={`-mr-2 flex size-9 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground hover:bg-secondary hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring ${searchText ? '' : 'sm:hidden'}`}
          >
            <X className="size-4" aria-hidden="true" />
          </button>
        )}
      </div>

      <div className="ml-auto flex shrink-0 items-center gap-2">
        <Menu
          position="bottom-end"
          offset={6}
          width={168}
          radius="lg"
          shadow="md"
          zIndex={60}
          withinPortal
          classNames={{ item: 'shelf-settings-item' }}
        >
          <Menu.Target>
            <button
              type="button"
              disabled={disabled}
              aria-label={`书库排序：${activeSortLabel}`}
              title="书库排序"
              className="shelf-find-control inline-flex cursor-pointer items-center gap-1.5 whitespace-nowrap px-3 text-xs font-medium sm:text-sm"
            >
              <ArrowUpDown className="size-3.5 shrink-0 text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />
              <span>{activeSortLabel}</span>
              <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />
            </button>
          </Menu.Target>
          <Menu.Dropdown className="paper-menu max-w-[calc(100vw-1.5rem)] rounded-xl p-1.5">
            {SORT_OPTIONS.map(({ value, label }) => {
              const isSelected = sort === value;
              return (
                <Menu.Item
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
                </Menu.Item>
              );
            })}
          </Menu.Dropdown>
        </Menu>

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
    <div className="shelf-masthead relative mb-3 flex min-w-0 flex-col gap-3 sm:mb-4">
      <header className="flex min-w-0 items-center justify-between gap-3">
        <div className="flex min-w-0 flex-wrap items-center gap-2.5">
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
        {uploadAction}
      </header>

      {resumeAction}
    </div>
  );
}
