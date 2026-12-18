import { useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Search, X } from 'lucide-react';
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
  disabled: boolean;
  onSearchTextChange: (value: string) => void;
  onSortChange: (sort: BookSort) => void;
}

export function ShelfFindControls({
  searchText, sort, disabled, onSearchTextChange, onSortChange,
}: ShelfFindControlsProps) {
  const [searchOpen, setSearchOpen] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const searchTriggerRef = useRef<HTMLButtonElement>(null);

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
        <Search className="size-[18px]" aria-hidden="true" />
      </button>
      <div id="shelf-search" className={`shelf-find-control min-w-0 flex-1 items-center px-3 sm:flex sm:max-w-sm ${searchOpen || searchText ? 'flex' : 'hidden'}`}>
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
            className={`-mr-3 flex size-11 shrink-0 items-center justify-center rounded-lg focus-visible:outline-2 focus-visible:outline-ring ${searchText ? '' : 'sm:hidden'}`}
          >
            <X className="size-4" aria-hidden="true" />
          </button>
        )}
      </div>
      <select
        aria-label="书库排序"
        value={sort}
        disabled={disabled}
        onChange={(event) => {
          const option = SORT_OPTIONS.find(({ value }) => value === event.currentTarget.value);
          if (option) onSortChange(option.value);
        }}
        className="shelf-find-control max-w-full px-2.5 text-sm"
      >
        {SORT_OPTIONS.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
      </select>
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
    <div className="shelf-masthead relative mb-2 flex min-w-0 flex-col gap-2 sm:mb-5 sm:gap-4">
      <header className="flex min-w-0 items-center justify-between gap-3">
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
          <h1 className="font-display text-2xl font-semibold leading-tight text-foreground sm:text-[2rem]">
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
