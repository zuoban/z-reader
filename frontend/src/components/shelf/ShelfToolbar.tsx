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
import { Badge, Button, Segmented, SegmentedItem } from '@/components/ui';
import { useCoverUrl } from '@/hooks/useCoverUrl';
import { cn } from '@/lib/utils';
import type { Book, BookSort, ReadingStatus, ResumeBook } from '@/lib/api';

const SORT_OPTIONS: ReadonlyArray<{ value: BookSort; label: string }> = [
  { value: 'recent_read', label: '最近阅读' },
  { value: 'recent_added', label: '最近添加' },
  { value: 'title', label: '按书名' },
  { value: 'author', label: '按作者' },
  { value: 'series', label: '系列顺序' },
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
          <span className="shrink-0 text-xs font-medium text-primary">继续阅读</span>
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
    return Object.keys(counts).sort((a, b) => a.localeCompare(b, 'zh-CN')).map((name) => (
      <option key={name} value={name}>{name}（{counts[name]}）</option>
    ));
  }, [counts]);
  if (!value && !options.length) return null;

  return (
    <select
      aria-label={`${label}筛选`}
      title={value ? `${label}「${value}」` : `全部${label}`}
      value={value}
      disabled={disabled}
      onChange={(event) => onChange(event.currentTarget.value)}
      className={cn('ui-input min-w-0 flex-1 cursor-pointer truncate sm:max-w-44',
        value && 'border-primary text-primary')}
    >
      <option value="">全部{label}</option>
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
  const {
    MenuComponent: ManageMenu,
    opened: manageMenuOpened,
    setOpened: setManageMenuOpened,
    triggerRef: manageTriggerRef,
    openLazyMenu: openManageMenu,
    handleLazyKeyDown: handleManageKeyDown,
    preloadShelfMenu: preloadManageMenu,
  } = useLazyShelfMenu();
  const activeSortLabel = SORT_OPTIONS.find((option) => option.value === sort)?.label ?? '最近阅读';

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
  const manageContent = (
    <>
      <SlidersHorizontal className="size-3.5 shrink-0" strokeWidth={1.75} aria-hidden="true" />
      <span>
        <span className="hidden sm:inline">书库</span>管理
      </span>
    </>
  );

  const sortTrigger = SortMenu ? (
    <SortMenu.Target>
      <Button
        ref={sortTriggerRef}
        size="sm"
        disabled={disabled}
        aria-label={`书库排序：${activeSortLabel}`}
        title="书库排序与筛选"
        aria-description="可按阅读状态和收藏筛选"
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
      aria-label={`书库排序：${activeSortLabel}`}
      aria-haspopup="menu"
      aria-expanded={false}
      title="书库排序与筛选"
      aria-description="可按阅读状态和收藏筛选"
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

  const manageTrigger = ManageMenu ? (
    <ManageMenu.Target>
      <Button
        ref={manageTriggerRef}
        size="sm"
        variant={selectionMode ? 'soft' : 'secondary'}
        disabled={disabled}
        aria-label="更多书库操作"
        title="书库操作"
        data-selection-mode={selectionMode}
        className="shelf-toolbar-btn"
        onKeyDown={(event) => {
          if (!disabled && !manageMenuOpened) handleManageKeyDown(event);
        }}
      >
        {manageContent}
      </Button>
    </ManageMenu.Target>
  ) : (
    <Button
      ref={manageTriggerRef}
      size="sm"
      variant={selectionMode ? 'soft' : 'secondary'}
      disabled={disabled}
      aria-label="更多书库操作"
      aria-haspopup="menu"
      aria-expanded={false}
      title="书库操作"
      data-selection-mode={selectionMode}
      className="shelf-toolbar-btn"
      onPointerEnter={preloadManageMenu}
      onFocus={preloadManageMenu}
      onClick={() => {
        if (!disabled) openManageMenu();
      }}
      onKeyDown={(event) => {
        if (!disabled) handleManageKeyDown(event);
      }}
    >
      {manageContent}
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
        <CollectionFilter label="系列" value={series} counts={seriesCounts} disabled={disabled}
          onChange={(value) => onCollectionChange('series', value)} />
        <CollectionFilter label="标签" value={tag} counts={tagCounts} disabled={disabled}
          onChange={(value) => onCollectionChange('tag', value)} />
      </div>
      {selectionMode && (
        <Badge tone="primary" className="max-sm:sr-only">
          批量选择中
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
              <SortMenu.Label>排序</SortMenu.Label>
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
              <SortMenu.Label>阅读状态</SortMenu.Label>
              {[{ value: null, label: '全部状态' }, ...READING_STATUSES].map(({ value, label }) => {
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
                只看收藏
              </SortMenu.CheckboxItem>
            </SortMenu.Dropdown>
          </SortMenu>
        ) : (
          sortTrigger
        )}

        <Segmented role="group" aria-label="视图切换" className="shelf-view-toggle">
          <SegmentedItem
            disabled={disabled}
            aria-label="网格视图"
            title="网格视图"
            selected={viewMode === 'grid'}
            onClick={() => onViewModeChange('grid')}
          >
            <LayoutGrid className="size-4" strokeWidth={1.75} aria-hidden="true" />
          </SegmentedItem>
          <SegmentedItem
            disabled={disabled}
            aria-label="列表视图"
            title="列表视图"
            selected={viewMode === 'list'}
            onClick={() => onViewModeChange('list')}
          >
            <List className="size-4" strokeWidth={1.75} aria-hidden="true" />
          </SegmentedItem>
        </Segmented>

        {ManageMenu ? (
          <ManageMenu
            opened={manageMenuOpened}
            onChange={setManageMenuOpened}
            width={176}
            {...menuProps}
          >
            {manageTrigger}
            <ManageMenu.Dropdown className="paper-menu max-w-[calc(100vw-1.5rem)] rounded-xl p-1.5">
              <ManageMenu.Item
                disabled={disabled}
                leftSection={<Settings2 strokeWidth={1.6} aria-hidden="true" />}
                onClick={onOpenCategoryManager}
              >
                管理分类
              </ManageMenu.Item>
              <ManageMenu.Item
                disabled={disabled}
                leftSection={<CheckSquare strokeWidth={1.6} aria-hidden="true" />}
                onClick={onToggleSelectionMode}
              >
                {selectionMode ? '取消选择' : '批量操作'}
              </ManageMenu.Item>
            </ManageMenu.Dropdown>
          </ManageMenu>
        ) : (
          manageTrigger
        )}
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
        <h1 className="shelf-page-title">我的书库</h1>
        {!isOffline && !isLoadingBooks && !loadError && (
          <Badge className="tabular-nums" aria-label={`藏书共 ${totalBookCount} 本`}>
            {totalBookCount} 本
          </Badge>
        )}
      </div>
      {resumeAction && <div className="shelf-page-head-resume">{resumeAction}</div>}
    </div>
  );
}
