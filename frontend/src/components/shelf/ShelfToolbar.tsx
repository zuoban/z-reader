import { useMemo, useState, type CSSProperties, type ReactNode } from 'react';
import {
  ArrowRight,
  BookOpen,
  Check,
  CheckSquare,
  ChevronDown,
  LayoutGrid,
  List,
  ListFilter,
  Settings2,
  SlidersHorizontal,
  Star,
} from 'lucide-react';
import { getFallbackCoverPalette, READING_STATUSES } from './constants';
import { useLazyShelfMenu } from './loadShelfMenu';
import { useShelfActionMenu } from './useShelfActionMenu';
import { Badge, Button, Segmented, SegmentedItem } from '@/components/ui';
import { useCoverUrl } from '@/hooks/useCoverUrl';
import { cn } from '@/lib/utils';
import { locale, t } from '@/locales';
import type { Book, BookSort, ReadingStatus, ResumeBook } from '@/lib/api';

const SORT_OPTIONS: ReadonlyArray<{ value: BookSort; label: string }> = [
  { value: 'recent_read', label: t('最近阅读') },
  { value: 'recent_added', label: t('最近添加') },
  { value: 'title', label: t('按书名') },
  { value: 'author', label: t('按作者') },
  { value: 'series', label: t('系列顺序') },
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
  const coverThumbPath = matchedBook?.cover_thumb_path || resumeBook.cover_thumb_path;
  const coverPath = matchedBook?.cover_path || resumeBook.cover_path;
  const coverMissing = matchedBook ? matchedBook.cover_missing : resumeBook.cover_missing;
  const coverFormat = matchedBook?.format || resumeBook.format;
  const hasPotentialCover = Boolean(
    coverThumbPath
    || coverPath
    || (
      !coverMissing
      && !(matchedBook && matchedBook.processing_state)
      && (!coverFormat || ['epub', 'mobi', 'azw3', 'cbz'].includes(coverFormat.toLowerCase()))
    )
  );
  const { coverUrl, ref: coverRef } = useCoverUrl(
    resumeBook.id,
    coverThumbPath || coverPath,
    'thumb',
    hasPotentialCover
  );
  const palette = getFallbackCoverPalette(resumeBook.id);

  return (
    <button
      type="button"
      onClick={() => onRead(resumeBook.id)}
      onPointerDown={() => onPrefetch(resumeBook.id)}
      onPointerEnter={() => onPrefetch(resumeBook.id)}
      onFocus={() => onPrefetch(resumeBook.id)}
      aria-label={t('继续阅读：{0}（{1}）', resumeBook.title, resumeLabel)}
      title={resumeBook.title}
      className="shelf-resume"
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
            <BookOpen className="size-4 opacity-80" strokeWidth={1.75} />
          </div>
        )}
      </div>

      <span className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="flex min-w-0 items-baseline gap-2">
          <span className="shrink-0 text-xs font-medium text-primary">{t('继续阅读')}</span>
          <span className="truncate text-sm font-semibold text-foreground">
            {resumeBook.title}
          </span>
        </span>
        <span className="flex items-center gap-2" aria-hidden="true">
          <span className="shelf-progress-track">
            <span className="shelf-progress-bar" style={{ width: `${resumePercentage}%` }} />
          </span>
          <span className="shrink-0 text-xs font-medium tabular-nums text-muted-foreground">
            {resumeLabel}
          </span>
        </span>
      </span>

      <ArrowRight
        className="shelf-resume-arrow size-4 shrink-0 text-muted-foreground"
        strokeWidth={1.75}
        aria-hidden="true"
      />
    </button>
  );
}

function CollectionFilter({ label, value, counts, disabled, onChange }: {
  label: string;
  value: string;
  counts?: Record<string, number>;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  const options = useMemo(() => {
    if (!counts) return [];
    return Object.keys(counts).sort((a, b) => a.localeCompare(b, locale)).map((name) => (
      <option key={name} value={name}>{name}（{counts[name]}）</option>
    ));
  }, [counts]);
  if (!value && !options.length) return null;

  return (
    <select
      aria-label={t('{0}筛选', label)}
      title={value ? `${label}「${value}」` : t('全部{0}', label)}
      value={value}
      disabled={disabled}
      onChange={(event) => onChange(event.currentTarget.value)}
      className={cn('ui-input min-w-0 flex-1 cursor-pointer truncate sm:max-w-44',
        value && 'border-primary text-primary')}
    >
      <option value="">{t('全部{0}', label)}</option>
      {value && (!counts || !Object.hasOwn(counts, value)) && <option value={value}>{value}</option>}
      {options}
    </select>
  );
}

interface ShelfListControlsProps {
  sort: BookSort;
  viewMode: 'grid' | 'list';
  readingStatus?: ReadingStatus;
  favorite: boolean;
  series: string;
  tag: string;
  seriesCounts?: Record<string, number>;
  tagCounts?: Record<string, number>;
  onCollectionChange: (key: 'series' | 'tag', value: string) => void;
  onReadingStatusChange: (status: ReadingStatus | null) => void;
  onFavoriteChange: (favorite: boolean) => void;
  /** Locks every control while a batch operation is running. */
  disabled: boolean;
  selectionMode: boolean;
  onSortChange: (sort: BookSort) => void;
  onViewModeChange: (mode: 'grid' | 'list') => void;
  onOpenCategoryManager: () => void;
  onToggleSelectionMode: () => void;
}

function ShelfManageMenu({
  disabled, selectionMode, onOpenCategoryManager, onToggleSelectionMode,
}: Pick<ShelfListControlsProps,
  'disabled' | 'selectionMode' | 'onOpenCategoryManager' | 'onToggleSelectionMode'>) {
  const { open, close, rootRef, triggerProps, menuProps } = useShelfActionMenu();
  return (
    <div ref={rootRef} className="relative flex">
      <Button
        {...triggerProps}
        size="sm"
        variant={selectionMode ? 'soft' : 'secondary'}
        disabled={disabled}
        aria-label={t('更多书库操作')}
        title={t('书库操作')}
        data-selection-mode={selectionMode}
        className="shelf-toolbar-btn"
      >
        <SlidersHorizontal className="size-3.5 shrink-0" strokeWidth={1.75} aria-hidden="true" />
        <span>
          {locale === 'zh-CN' && <span className="hidden sm:inline">{t('书库')}</span>}{t('管理')}
        </span>
      </Button>
      {open && (
        <div {...menuProps} aria-label={t('书库操作')} className="shelf-menu min-w-44">
          <button type="button" role="menuitem" tabIndex={-1} disabled={disabled}
            className="shelf-menu-item" onClick={() => { close(true); onOpenCategoryManager(); }}>
            <Settings2 className="size-4" strokeWidth={1.6} aria-hidden="true" />{t('管理分类')}
          </button>
          <button type="button" role="menuitem" tabIndex={-1} disabled={disabled}
            className="shelf-menu-item" onClick={() => { close(true); onToggleSelectionMode(); }}>
            <CheckSquare className="size-4" strokeWidth={1.6} aria-hidden="true" />
            {selectionMode ? t('取消选择') : t('批量操作')}
          </button>
        </div>
      )}
    </div>
  );
}

/** Secondary toolbar row: sort, view mode and library management. */
export function ShelfListControls({
  sort,
  readingStatus,
  favorite,
  series,
  tag,
  seriesCounts,
  tagCounts,
  onCollectionChange,
  onReadingStatusChange,
  onFavoriteChange,
  viewMode,
  disabled,
  selectionMode,
  onSortChange,
  onViewModeChange,
  onOpenCategoryManager,
  onToggleSelectionMode,
}: ShelfListControlsProps) {
  const {
    MenuComponent: SortMenu,
    opened: sortMenuOpened,
    setOpened: setSortMenuOpened,
    triggerRef: sortTriggerRef,
    openLazyMenu: openSortMenu,
    handleLazyKeyDown: handleSortKeyDown,
    preloadShelfMenu: preloadSortMenu,
  } = useLazyShelfMenu();
  const activeSortLabel = SORT_OPTIONS.find((option) => option.value === sort)?.label ?? t('最近阅读');

  const sortContent = (
    <>
      <ListFilter
        className={cn('size-3.5 shrink-0',
          readingStatus || favorite ? 'text-primary' : 'text-muted-foreground')}
        strokeWidth={1.75}
        aria-hidden="true"
      />
      <span>{activeSortLabel}</span>
      <ChevronDown
        className="hidden size-3.5 shrink-0 text-muted-foreground sm:block"
        strokeWidth={1.75}
        aria-hidden="true"
      />
    </>
  );

  const sortTrigger = SortMenu ? (
    <SortMenu.Target>
      <Button
        ref={sortTriggerRef}
        size="sm"
        disabled={disabled}
        aria-label={t('书库排序：{0}', activeSortLabel)}
        title={t('书库排序与筛选')}
        aria-description={t('可按阅读状态和收藏筛选')}
        className="shelf-toolbar-btn"
        onKeyDown={(event) => {
          if (!disabled && !sortMenuOpened) handleSortKeyDown(event);
        }}
      >
        {sortContent}
      </Button>
    </SortMenu.Target>
  ) : (
    <Button
      ref={sortTriggerRef}
      size="sm"
      disabled={disabled}
      aria-label={t('书库排序：{0}', activeSortLabel)}
      aria-haspopup="menu"
      aria-expanded={false}
      title={t('书库排序与筛选')}
      aria-description={t('可按阅读状态和收藏筛选')}
      className="shelf-toolbar-btn"
      onPointerEnter={preloadSortMenu}
      onFocus={preloadSortMenu}
      onClick={() => {
        if (!disabled) openSortMenu();
      }}
      onKeyDown={(event) => {
        if (!disabled) handleSortKeyDown(event);
      }}
    >
      {sortContent}
    </Button>
  );

  const menuProps = {
    position: 'bottom-end' as const,
    offset: 6,
    radius: 'lg' as const,
    shadow: 'md' as const,
    zIndex: 60,
    withinPortal: true,
    classNames: { item: 'shelf-settings-item' },
  };

  return (
    <div className="shelf-list-controls flex-wrap">
      <div className="flex min-w-0 basis-full gap-2 empty:hidden sm:flex-1 sm:basis-60">
        <CollectionFilter label={t('系列')} value={series} counts={seriesCounts} disabled={disabled}
          onChange={(value) => onCollectionChange('series', value)} />
        <CollectionFilter label={t('标签')} value={tag} counts={tagCounts} disabled={disabled}
          onChange={(value) => onCollectionChange('tag', value)} />
      </div>
      {selectionMode && (
        <Badge tone="primary" className="max-sm:sr-only">
          {t('批量选择中')}
        </Badge>
      )}

      <div className="shelf-list-actions">
        {SortMenu ? (
          <SortMenu
            opened={sortMenuOpened}
            onChange={setSortMenuOpened}
            width={176}
            middlewares={{ flip: { fallbackStrategy: 'bestFit', padding: 8 }, size: { padding: 8 } }}
            {...menuProps}
          >
            {sortTrigger}
            <SortMenu.Dropdown className="paper-menu custom-scrollbar max-w-[calc(100vw-1.5rem)] overflow-y-auto overscroll-contain rounded-xl p-1.5">
              <SortMenu.Label>{t('排序')}</SortMenu.Label>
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
              <SortMenu.Divider />
              <SortMenu.Label>{t('阅读状态')}</SortMenu.Label>
              {[{ value: null, label: t('全部状态') }, ...READING_STATUSES].map(({ value, label }) => {
                const selected = (readingStatus ?? null) === value;
                return (
                  <SortMenu.RadioItem
                    key={value ?? 'all'}
                    value={value ?? 'all'}
                    checked={selected}
                    closeMenuOnClick
                    onChange={() => onReadingStatusChange(value)}
                    checkIcon={<Check strokeWidth={2.2} aria-hidden="true" />}
                    className={cn(selected && 'bg-accent text-accent-foreground')}
                  >
                    {label}
                  </SortMenu.RadioItem>
                );
              })}
              <SortMenu.Divider />
              <SortMenu.CheckboxItem
                checked={favorite}
                closeMenuOnClick
                onChange={onFavoriteChange}
                checkIcon={<Check strokeWidth={2.2} aria-hidden="true" />}
                rightSection={<Star fill={favorite ? 'currentColor' : 'none'} aria-hidden="true" />}
              >
                {t('只看收藏')}
              </SortMenu.CheckboxItem>
            </SortMenu.Dropdown>
          </SortMenu>
        ) : (
          sortTrigger
        )}

        <Segmented role="group" aria-label={t('视图切换')} className="shelf-view-toggle">
          <SegmentedItem
            disabled={disabled}
            aria-label={t('网格视图')}
            title={t('网格视图')}
            selected={viewMode === 'grid'}
            onClick={() => onViewModeChange('grid')}
          >
            <LayoutGrid className="size-4" strokeWidth={1.75} aria-hidden="true" />
          </SegmentedItem>
          <SegmentedItem
            disabled={disabled}
            aria-label={t('列表视图')}
            title={t('列表视图')}
            selected={viewMode === 'list'}
            onClick={() => onViewModeChange('list')}
          >
            <List className="size-4" strokeWidth={1.75} aria-hidden="true" />
          </SegmentedItem>
        </Segmented>

        {import.meta.env.MODE !== 'demo' && <ShelfManageMenu
          disabled={disabled}
          selectionMode={selectionMode}
          onOpenCategoryManager={onOpenCategoryManager}
          onToggleSelectionMode={onToggleSelectionMode}
        />}
      </div>
    </div>
  );
}

export interface ShelfToolbarProps {
  isOffline: boolean;
  isLoadingBooks: boolean;
  loadError: string | null;
  totalBookCount: number;
  resumeAction?: ReactNode;
}

/** Page heading: title with library size and the continue-reading card. */
export function ShelfToolbar({
  isOffline,
  isLoadingBooks,
  loadError,
  totalBookCount,
  resumeAction,
}: ShelfToolbarProps) {
  return (
    <div className="shelf-page-head">
      <div className="flex min-w-0 shrink-0 items-center gap-2.5">
        <h1 className="shelf-page-title">{t('我的书库')}</h1>
        {!isOffline && !isLoadingBooks && !loadError && (
          <Badge className="tabular-nums" aria-label={t('藏书共 {0} 本', totalBookCount)}>
            {totalBookCount} {t('本')}
          </Badge>
        )}
      </div>
      {resumeAction && <div className="shelf-page-head-resume">{resumeAction}</div>}
    </div>
  );
}
