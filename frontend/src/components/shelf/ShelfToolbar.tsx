import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import {
  ArrowRight,
  BookOpen,
  CheckSquare,
  ChevronDown,
  LayoutGrid,
  List,
  ListFilter,
  Settings2,
  SlidersHorizontal,
} from 'lucide-react';
import { getFallbackCoverPalette } from './constants';
import { useShelfActionMenu } from './useShelfActionMenu';
import { Badge, Button, Segmented, SegmentedItem } from '@/components/ui';
import { useCoverUrl } from '@/hooks/useCoverUrl';
import { cn } from '@/lib/utils';
import { locale, t } from '@/locales';
import type { Book, BookSort, ReadingStatus, ResumeBook } from '@/lib/api';
import type { ShelfSortMenuProps } from './ShelfSortMenu';

const SORT_LABELS: Record<BookSort, string> = {
  recent_read: t('最近阅读'),
  recent_added: t('最近添加'),
  title: t('按书名'),
  author: t('按作者'),
  series: t('系列顺序'),
};

type SortMenuComponent = ComponentType<ShelfSortMenuProps>;

let cachedSortMenu: SortMenuComponent | null = null;
let sortMenuPromise: Promise<SortMenuComponent> | null = null;

function loadShelfSortMenu(): Promise<SortMenuComponent> {
  if (cachedSortMenu) return Promise.resolve(cachedSortMenu);
  if (!sortMenuPromise) {
    sortMenuPromise = import('./ShelfSortMenu')
      .then((mod) => {
        cachedSortMenu = mod.ShelfSortMenu;
        return cachedSortMenu;
      })
      .catch((err) => {
        sortMenuPromise = null;
        throw err;
      });
  }
  return sortMenuPromise;
}

function preloadShelfSortMenu(): void {
  void loadShelfSortMenu().catch(() => {});
}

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
  const [SortMenuView, setSortMenuView] = useState<SortMenuComponent | null>(null);
  const [sortMenuOpened, setSortMenuOpened] = useState(false);
  const sortTriggerRef = useRef<HTMLButtonElement>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const ensureSortMenuLoaded = useCallback(() => {
    if (SortMenuView) return;
    if (cachedSortMenu) {
      setSortMenuView(() => cachedSortMenu);
      return;
    }
    void loadShelfSortMenu()
      .then((loaded) => {
        if (mountedRef.current) setSortMenuView(() => loaded);
      })
      .catch(() => {
        if (mountedRef.current) setSortMenuOpened(false);
      });
  }, [SortMenuView]);

  const openSortMenu = useCallback(() => {
    setSortMenuOpened(true);
    ensureSortMenuLoaded();
  }, [ensureSortMenuLoaded]);

  const handleSortKeyDown = useCallback(
    (event: KeyboardEvent<HTMLButtonElement>) => {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        event.stopPropagation();
        openSortMenu();
      }
    },
    [openSortMenu],
  );

  useEffect(() => {
    if (SortMenuView || !sortMenuOpened) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') setSortMenuOpened(false);
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Node && sortTriggerRef.current?.contains(target)) return;
      setSortMenuOpened(false);
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('pointerdown', onPointerDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('pointerdown', onPointerDown);
    };
  }, [SortMenuView, sortMenuOpened]);

  useEffect(() => {
    if (!SortMenuView || !sortMenuOpened) return;
    if (document.activeElement === document.body) {
      sortTriggerRef.current?.focus({ preventScroll: true });
    }
  }, [SortMenuView, sortMenuOpened]);

  const activeSortLabel = SORT_LABELS[sort] ?? t('最近阅读');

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
        {SortMenuView ? (
          <SortMenuView
            opened={sortMenuOpened}
            onOpenedChange={setSortMenuOpened}
            triggerRef={sortTriggerRef}
            sort={sort}
            readingStatus={readingStatus}
            favorite={favorite}
            disabled={disabled}
            activeSortLabel={activeSortLabel}
            sortContent={sortContent}
            onSortChange={onSortChange}
            onReadingStatusChange={onReadingStatusChange}
            onFavoriteChange={onFavoriteChange}
            onLazyKeyDown={handleSortKeyDown}
          />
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
            onPointerEnter={preloadShelfSortMenu}
            onFocus={preloadShelfSortMenu}
            onClick={() => {
              if (!disabled) openSortMenu();
            }}
            onKeyDown={(event) => {
              if (!disabled) handleSortKeyDown(event);
            }}
          >
            {sortContent}
          </Button>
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
