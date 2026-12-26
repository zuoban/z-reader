import { useEffect, useRef, useState, type RefObject } from 'react';
import { Search, X } from 'lucide-react';
import { IconButton } from '@/components/ui';
import { t } from '@/locales';

export interface ShelfSearchProps {
  searchText: string;
  disabled?: boolean;
  /** Filled with a function that opens and focuses the search box (the "/" shortcut). */
  openSearchRef?: RefObject<(() => void) | null>;
  onSearchTextChange: (value: string) => void;
  onSearchContent?: () => void;
}

/**
 * Global shelf search. Always visible from the `sm` breakpoint up; on phones it
 * collapses into an icon button and expands over the header while active.
 */
export function ShelfSearch({
  searchText,
  disabled = false,
  openSearchRef,
  onSearchTextChange,
  onSearchContent,
}: ShelfSearchProps) {
  const [searchOpen, setSearchOpen] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const expanded = searchOpen || Boolean(searchText);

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

  function openSearch() {
    setSearchOpen(true);
    requestAnimationFrame(() => inputRef.current?.focus());
  }

  function closeSearch() {
    setSearchOpen(false);
    requestAnimationFrame(() => triggerRef.current?.focus());
  }

  return (
    <div className="shelf-search" data-open={expanded || undefined}>
      <IconButton
        ref={triggerRef}
        label={t('搜索书架')}
        icon={<Search className="size-[18px]" strokeWidth={1.75} aria-hidden="true" />}
        disabled={disabled}
        aria-expanded={expanded}
        aria-controls="shelf-search"
        className="shelf-search-trigger sm:hidden"
        data-hidden={expanded || undefined}
        onClick={openSearch}
      />
      <div id="shelf-search" className="shelf-search-field" data-expanded={expanded || undefined}>
        <Search
          className="size-4 shrink-0 text-muted-foreground"
          strokeWidth={1.75}
          aria-hidden="true"
        />
        <input
          ref={inputRef}
          type="search"
          aria-label={t('搜索书名或作者')}
          placeholder={t('搜索书名或作者')}
          maxLength={200}
          value={searchText}
          disabled={disabled}
          onChange={(event) => onSearchTextChange(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
            if (searchText) {
              event.preventDefault();
              onSearchTextChange('');
            } else if (searchOpen) {
              event.preventDefault();
              closeSearch();
            }
          }}
          className="shelf-search-input"
        />
        {onSearchContent && (
          <button type="button" className="min-h-11 shrink-0 cursor-pointer rounded-sm px-1 text-sm font-medium text-primary hover:underline focus-visible:outline-ring sm:min-h-9"
            disabled={disabled} onClick={onSearchContent} aria-label={t('跨书全文搜索')}>
            {t('搜全文')}
          </button>
        )}
        {expanded ? (
          <button
            type="button"
            aria-label={searchText ? t('清除搜索') : t('关闭搜索')}
            disabled={disabled}
            onClick={() => {
              if (!searchText) {
                closeSearch();
                return;
              }
              onSearchTextChange('');
              inputRef.current?.focus();
            }}
            className="shelf-search-clear"
            data-mobile-only={searchText ? undefined : 'true'}
          >
            <X className="size-4" strokeWidth={1.75} aria-hidden="true" />
          </button>
        ) : (
          <kbd aria-hidden="true" className="shelf-search-kbd">
            /
          </kbd>
        )}
      </div>
    </div>
  );
}
