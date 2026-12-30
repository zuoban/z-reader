import { lazyComponent } from '@/lib/lazy-component';
import { memo, useState, type CSSProperties, type PointerEvent } from 'react';
import { Check, Loader2, Star } from 'lucide-react';
import { toast } from '@/lib/toast';
import { api, ApiError, type Book, type ReparseMode } from '@/lib/api';
import { getAccessGeneration } from '@/lib/library-access';
import { BookCardDropdown } from '@/components/BookCardDropdown';
import { Badge } from '@/components/ui';
import { cn } from '@/lib/utils';
import {
  automaticReadingStatus, getFallbackCoverPalette, getFallbackCoverVariant, READING_STATUSES,
} from '@/components/shelf/constants';
import { t } from '@/locales';
import type { ReadingStatus } from '@/lib/api';
import { useCoverUrl } from '@/hooks/useCoverUrl';

const ReparseDialog = lazyComponent(() => import('@/components/shelf/ReparseDialog')
  .then((module) => module.ReparseDialog));
const BookMetadataDialog = lazyComponent(() => import('@/components/BookMetadataDialog')
  .then((module) => module.BookMetadataDialog));
const CategorySelector = lazyComponent(() => import('@/components/CategorySelector')
  .then((module) => module.CategorySelector));
const ConfirmDialog = lazyComponent(() => import('@/components/ConfirmDialog')
  .then((module) => module.ConfirmDialog));

interface BookCardProps {
  book: Book;
  index: number;
  categories: string[];
  bookCounts: Record<string, number>;
  onRead: (bookId: string) => void;
  onPrefetch?: (bookId: string) => void;
  onPrefetchImmediate?: (bookId: string) => void;
  onDelete: (bookId: string) => void | Promise<void>;
  onUpdate: () => void;
  onStatusUpdate?: (updated: Book, readingChanged: boolean) => void;
  readingFilter?: ReadingStatus;
  isDeleting: boolean;
  formatSize: (bytes: number) => string;
  progressPercentage?: number | null;
  selectionMode?: boolean;
  selected?: boolean;
  selectionDisabled?: boolean;
  onSelectionToggle?: (bookId: string) => void;
  layout?: 'grid' | 'list';
}

function formatRelativeTime(dateString: string): string {
  const date = new Date(dateString);
  if (Number.isNaN(date.getTime())) return '';
  const now = new Date();
  const diffMs = Math.max(0, now.getTime() - date.getTime());
  const diffSecs = Math.floor(diffMs / 1000);
  const diffMins = Math.floor(diffSecs / 60);
  const diffHours = Math.floor(diffMins / 60);
  const diffDays = Math.floor(diffHours / 24);
  const diffWeeks = Math.floor(diffDays / 7);
  const diffMonths = Math.floor(diffDays / 30);
  const diffYears = Math.floor(diffDays / 365);

  if (diffSecs < 60) return t('刚刚');
  if (diffMins < 60) return t('{0}分钟前', diffMins);
  if (diffHours < 24) return t('{0}小时前', diffHours);
  if (diffDays < 7) return t('{0}天前', diffDays);
  if (diffDays < 30) return t('{0}周前', Math.max(1, diffWeeks));
  if (diffDays < 365) return t('{0}个月前', Math.max(1, Math.min(11, diffMonths)));
  return t('{0}年前', diffYears);
}

/** Prefer eager decode for the first row or two above the fold. */
export const SHELF_COVER_PRIORITY_COUNT = 6;

interface BookCoverFaceProps {
  coverUrl: string | null;
  titleLabel: string;
  author?: string;
  bookId: string;
  formatLabel: string;
  priority?: boolean;
  compact?: boolean;
}

// Pair each fallback cover deterministically with a palette from constants.ts.

function BookCoverFace({
  coverUrl,
  titleLabel,
  author,
  bookId,
  formatLabel,
  priority = false,
  compact = false,
}: BookCoverFaceProps) {
  const [failedCoverUrl, setFailedCoverUrl] = useState<string | null>(null);

  if (coverUrl && failedCoverUrl !== coverUrl) {
    return (
      <img
        key={coverUrl}
        src={coverUrl}
        alt={titleLabel}
        fetchPriority={priority ? 'high' : undefined}
        loading={priority ? 'eager' : 'lazy'}
        decoding="async"
        className="absolute inset-0 size-full object-cover"
        onError={() => setFailedCoverUrl(coverUrl)}
      />
    );
  }

  // Keep the same color and layout pairing when a book moves between sorts or filters.
  const palette = getFallbackCoverPalette(bookId);
  const variant = getFallbackCoverVariant(bookId);
  const coverStyle = {
    '--cover-color': palette.bg,
    '--cover-ink': palette.fg,
    '--cover-dark-color': palette.darkBg,
    '--cover-dark-ink': palette.darkFg,
    '--cover-bar': palette.bar,
  } as CSSProperties;

  if (compact) {
    return (
      <div
        aria-hidden="true"
        data-compact="true"
        className="book-cover-fallback relative flex h-full w-full flex-col items-center justify-center gap-1 p-1.5 text-center"
        style={coverStyle}
      >
        <span className="book-cover-compact-accent" aria-hidden="true" />
        <p className="line-clamp-3 [overflow-wrap:anywhere] font-sans text-[10px] font-semibold leading-tight">
          {titleLabel}
        </p>
      </div>
    );
  }

  return (
    <div
      aria-hidden="true"
      data-variant={variant}
      className="book-cover-fallback relative flex size-full flex-col justify-between overflow-hidden text-left"
      style={coverStyle}
    >
      {variant === 'editorial' && <div className="book-cover-frame" aria-hidden="true" />}
      {variant === 'band' && <div className="book-cover-motif" aria-hidden="true" />}
      <div className="book-cover-accent" />
      <div className="book-cover-type relative z-[1] min-h-0 overflow-hidden font-sans">
        <p className="line-clamp-4 wrap-anywhere font-semibold text-pretty leading-snug tracking-[-0.015em]">
          {titleLabel}
        </p>
        {author && <p className="mt-1.5 truncate text-xs font-medium opacity-85">{author}</p>}
      </div>
      <div className="book-cover-footer relative z-[1] shrink-0">
        {variant === 'ruled' && <span className="book-cover-footer-tick" aria-hidden="true" />}
        <span className="book-cover-format shrink-0 truncate font-mono text-[10px] font-semibold leading-4">
          {formatLabel}
        </span>
      </div>
    </div>
  );
}

export const BookCard = memo(function BookCard({
  book,
  index,
  categories,
  bookCounts,
  onRead,
  onPrefetch,
  onPrefetchImmediate,
  onDelete,
  onUpdate,
  onStatusUpdate,
  readingFilter,
  isDeleting,
  formatSize,
  progressPercentage = null,
  selectionMode = false,
  selected = false,
  selectionDisabled = false,
  onSelectionToggle,
  layout = 'grid',
}: BookCardProps) {
  const [editDialogOpen, setEditDialogOpen] = useState(false);
  const [categoryDialogOpen, setCategoryDialogOpen] = useState(false);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const [savingStatus, setSavingStatus] = useState(false);
  const [reparseOpen, setReparseOpen] = useState(false);
  const [isReparsing, setIsReparsing] = useState(false);
  const hasPotentialCover = Boolean(
    book.cover_thumb_path
    || book.cover_path
    || (
      !book.cover_missing
      && !book.processing_state
      && (!book.format || ['epub', 'mobi', 'azw3', 'cbz'].includes(book.format.toLowerCase()))
    )
  );
  const { coverUrl, ref: coverRef } = useCoverUrl(
    book.id,
    book.cover_thumb_path || book.cover_path,
    'thumb',
    hasPotentialCover
  );

  const formatLabel = book.format ? book.format.toUpperCase() : t('电子书');
  const authorLabel = book.author?.trim() || t('未知作者');
  const sizeLabel = book.size ? formatSize(book.size) : '';
  const titleLabel = book.title?.trim() || t('未命名');
  const percentage = Math.max(0, Math.min(progressPercentage ?? 0, 100));
  const automatic = automaticReadingStatus(percentage);
  const pendingStatus = progressPercentage == null ? readingFilter : undefined;
  const status = book.reading_status ?? pendingStatus ?? automatic;
  const statusLabel = READING_STATUSES.find(({ value }) => value === status)!.label;
  const progressDisplay = percentage > 0 && percentage < 1
    ? '<1%'
    : `${Math.min(Math.round(percentage), percentage === 100 ? 100 : 99)}%`;
  // Manual labels do not change the saved position or imply a synthetic percentage.
  const progressValue = status === automatic ? percentage : 0;
  const progressStatus = status === 'reading' && book.last_read_at && !book.reading_status
    ? formatRelativeTime(book.last_read_at) : statusLabel;
  const seriesLabel = book.series && (book.series_index
    ? t('{0} 第 {1} 册', book.series, book.series_index) : book.series);
  const tagLabel = book.tags?.length ? `#${book.tags.join(' #')}` : '';
  const collections = [seriesLabel, tagLabel].filter(Boolean).join(' · ');
  const collectionDetails = collections && (
    <p className="mt-0.5 truncate text-xs leading-4 text-muted-foreground" title={collections}>
      {collections}
    </p>
  );
  const progressMetaLabel = [
    book.favorite && t('已收藏'), statusLabel, progressPercentage != null && t('进度 {0}', progressDisplay),
    progressStatus !== statusLabel && progressStatus,
    seriesLabel && t('系列「{0}」', seriesLabel), tagLabel && t('标签 {0}', tagLabel),
  ].filter(Boolean).join(' · ');
  const favoriteIcon = book.favorite && (
    <Star className="inline-block size-3.5 shrink-0 fill-current text-primary" aria-hidden="true" />
  );
  const categoryLabel = book.category?.trim() || t('未分类');
  const safeDownloadStem = titleLabel.replace(/[\\/\0<>:"|?*]+/g, '_').trim() || book.id;
  const downloadFilename = `${safeDownloadStem}.${(book.format || 'epub').toLowerCase()}`;
  function activateCard() {
    if (isDeleting) return;
    if (selectionMode) {
      onSelectionToggle?.(book.id);
      return;
    }

    onRead(book.id);
  }

  function handlePrefetch() {
    if (isDeleting || selectionMode) return;
    onPrefetch?.(book.id);
  }

  function handlePointerDown(event: PointerEvent<HTMLButtonElement>) {
    if (isDeleting || selectionMode) return;
    if (event.pointerType === 'touch' || event.button === 0) {
      onPrefetchImmediate?.(book.id);
    }
  }

  async function saveStatus(change: { reading_status: ReadingStatus | null } | { favorite: boolean }) {
    if (savingStatus || isDeleting) return;
    setSavingStatus(true);
    try {
      const updated = await api.updateBook(book.id, change);
      if (onStatusUpdate) onStatusUpdate(updated, 'reading_status' in change);
      else onUpdate();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : t('保存书籍状态失败，请重试'));
    } finally {
      setSavingStatus(false);
    }
  }

  async function handleConfirmDelete() {
    if (isDeleting) return;
    try {
      await onDelete(book.id);
    } finally {
      setDeleteConfirmOpen(false);
    }
  }

  async function handleReparse(mode: ReparseMode) {
    if (isDeleting || isReparsing) return;
    const generation = getAccessGeneration();
    setReparseOpen(false);
    setIsReparsing(true);
    try {
      await api.reparseBook(book.id, mode);
      if (generation !== getAccessGeneration()) return;
      toast.success(t('已重新解析元数据'));
      onUpdate();
    } catch (err) {
      if (generation !== getAccessGeneration()) return;
      if (err instanceof ApiError && err.status === 409) {
        toast.error(t('已有解析任务在运行，请稍后再试。'));
      } else if (err instanceof ApiError && err.status >= 400 && err.status < 500 && err.status !== 408) {
        toast.error(err.message);
      } else {
        toast.error(t('无法确认解析结果，请稍后刷新书架查看，避免重复提交。'));
        onUpdate();
      }
    } finally {
      setIsReparsing(false);
    }
  }

  const isListLayout = layout === 'list';

  const cardAriaLabel = selectionMode
    ? `${selected ? t('取消选择') : t('选择')}《${titleLabel}》`
    : t('阅读《{0}》', titleLabel);

  const dropdownMenu = import.meta.env.MODE !== 'demo' && !selectionMode && (
    <BookCardDropdown
      bookId={book.id}
      bookTitle={titleLabel}
      categoryLabel={categoryLabel}
      favorite={Boolean(book.favorite)}
      readingStatus={book.reading_status}
      progressLabel={progressPercentage != null ? progressDisplay : undefined}
      savingStatus={savingStatus}
      onFavoriteChange={() => void saveStatus({ favorite: !book.favorite })}
      onReadingStatusChange={(value) => void saveStatus({ reading_status: value })}
      formatLabel={formatLabel}
      sizeLabel={sizeLabel}
      uploadedAt={book.created_at}
      downloadUrl={api.getBookDownloadUrl(book.id)}
      downloadFilename={downloadFilename}
      isDeleting={isDeleting}
      isReparsing={isReparsing}
      onEditClick={() => setEditDialogOpen(true)}
      onCategoryClick={() => setCategoryDialogOpen(true)}
      onReparseClick={() => setReparseOpen(true)}
      onDeleteClick={() => setDeleteConfirmOpen(true)}
      triggerVariant={isListLayout ? 'ghost' : 'overlay'}
      triggerClassName={isListLayout ? 'size-11 sm:size-8' : 'size-9 sm:size-8'}
    />
  );

  const hasAuthor = Boolean(book.author?.trim());
  const hasCategory = Boolean(book.category?.trim());

  return (
    <div className="flex h-full w-full items-stretch" ref={coverRef}>
      {isListLayout ? (
        <article
          className="shelf-book-row group/article flex min-w-0 flex-1 items-center gap-2 px-3 py-3 sm:gap-3 sm:px-4"
          data-selected={selected}
          data-deleting={isDeleting || undefined}
          aria-busy={isDeleting || isReparsing || undefined}
        >
          <button
            type="button"
            disabled={isDeleting || (selectionMode && selectionDisabled)}
            onClick={activateCard}
            onPointerDown={handlePointerDown}
            onPointerEnter={handlePrefetch}
            onFocus={handlePrefetch}
            aria-label={cardAriaLabel}
            aria-description={progressMetaLabel}
            aria-pressed={selectionMode ? selected : undefined}
            className="shelf-book-row-main group/card min-w-0 flex-1 cursor-pointer rounded-lg text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:cursor-not-allowed"
          >
            <div
              className="flex shrink-0 items-center gap-2.5 pr-0.5"
              style={{ gridArea: 'cover' }}
            >
              {selectionMode && (
                <span
                  aria-hidden="true"
                  data-list-checkbox="true"
                  className={cn(
                    'grid h-4 w-4 shrink-0 place-items-center rounded-sm border transition-colors',
                    selected
                      ? 'border-primary bg-primary text-primary-foreground'
                      : 'border-input bg-card text-transparent group-hover/card:border-primary/40'
                  )}
                >
                  <Check className="size-3" strokeWidth={2.5} />
                </span>
              )}
              <div className="shelf-book-row-cover h-16 w-11 shrink-0">
                <BookCoverFace
                  coverUrl={coverUrl}
                  titleLabel={titleLabel}
                  bookId={book.id}
                  formatLabel={formatLabel}
                  priority={index < SHELF_COVER_PRIORITY_COUNT}
                  compact
                />
                {!selectionMode && status === 'finished' && book.processing_state !== 'pending' && (
                  <span
                    aria-hidden="true"
                    data-finished-badge="true"
                    className="absolute left-1 top-1 z-10 inline-flex size-4 items-center justify-center rounded-sm bg-card text-foreground"
                  >
                    <Check className="size-3" strokeWidth={1.5} />
                  </span>
                )}
              </div>
            </div>

            <div className="min-w-0" style={{ gridArea: 'identity' }}>
              <div className="flex min-w-0 items-center gap-2">
                {favoriteIcon}
                <h2
                  className="truncate font-sans text-sm font-medium leading-5 text-foreground transition-colors group-hover/card:text-primary sm:text-[15px]"
                  title={titleLabel}
                >
                  {titleLabel}
                </h2>
                {book.processing_state === 'pending' && (
                  <Badge className="shrink-0">
                    <Loader2
                      className="size-3 shrink-0 animate-spin text-primary motion-reduce:animate-none"
                      strokeWidth={1.75}
                      aria-hidden="true"
                    />
                    <span>{t('生成封面')}</span>
                  </Badge>
                )}
              </div>
              <p
                className={cn(
                  'mt-0.5 truncate text-xs leading-4',
                  hasAuthor ? 'text-subtle-foreground' : 'text-muted-foreground'
                )}
                title={authorLabel}
              >
                {authorLabel}
              </p>
              {collectionDetails}
            </div>

            <div className="flex min-w-0 items-center" style={{ gridArea: 'category' }}>
              <span
                data-categorized={hasCategory ? 'true' : 'false'}
                className={cn(
                  'truncate text-xs leading-4',
                  hasCategory ? 'text-subtle-foreground' : 'text-muted-foreground'
                )}
                title={categoryLabel}
              >
                {categoryLabel}
              </span>
            </div>

            <div
              className="flex min-w-0 items-center gap-2 text-xs leading-4 text-muted-foreground"
              style={{ gridArea: 'format' }}
            >
              {book.processing_state !== 'pending' && (
                <span className="shrink-0 font-mono text-xs text-subtle-foreground">
                  {formatLabel}
                </span>
              )}
              {sizeLabel && (
                <span className="truncate font-mono text-[11px] tabular-nums text-muted-foreground">
                  {sizeLabel}
                </span>
              )}
            </div>

            <div
              className="w-full min-w-0 space-y-1"
              style={{ gridArea: 'progress' }}
              title={progressMetaLabel}
            >
              <div className="flex items-center gap-2">
                <div
                  className={cn(
                    'h-[3px] flex-1 overflow-hidden rounded-full',
                    status !== automatic && 'invisible',
                    progressValue > 0 ? 'bg-border/80' : 'bg-border/45'
                  )}
                  aria-hidden="true"
                  data-book-progress=""
                >
                  <div
                    className="h-full w-full origin-left rounded-full bg-primary transition-transform duration-150 ease-[var(--paper-ease-soft)] motion-reduce:transition-none"
                    style={{
                      transform: `scaleX(${progressValue > 0 ? Math.max(progressValue, 3) / 100 : 0})`,
                    }}
                  />
                </div>
                {progressValue > 0 ? (
                  <span className="w-9 shrink-0 text-right font-mono text-xs font-medium tabular-nums text-primary">
                    {progressDisplay}
                  </span>
                ) : (
                  <span className="min-w-9 shrink-0 whitespace-nowrap text-right text-xs text-muted-foreground">
                    {progressStatus || t('未读')}
                  </span>
                )}
              </div>
              {progressValue > 0 && progressStatus && (
                <div className="flex min-w-0 items-center gap-1 text-[11px] leading-4 text-muted-foreground">
                  {status === 'finished' && (
                    <Check
                      aria-hidden="true"
                      className="size-3 shrink-0 text-primary"
                      strokeWidth={2.2}
                    />
                  )}
                  <span className="truncate">{progressStatus}</span>
                </div>
              )}
            </div>
          </button>

          {!selectionMode ? (
            <div className="flex shrink-0 items-center justify-end sm:w-8">
              {dropdownMenu}
            </div>
          ) : (
            <div className="hidden shrink-0 sm:block sm:w-8" aria-hidden="true" />
          )}
        </article>
      ) : (
        <article
          className="shelf-book-card group/article flex min-w-0 flex-1 flex-col"
          data-selected={selected}
          data-deleting={isDeleting || undefined}
          aria-busy={isDeleting || isReparsing || undefined}
        >
          <button
            type="button"
            disabled={isDeleting || (selectionMode && selectionDisabled)}
            onClick={activateCard}
            onPointerDown={handlePointerDown}
            onPointerEnter={handlePrefetch}
            onFocus={handlePrefetch}
            aria-label={cardAriaLabel}
            aria-description={progressMetaLabel}
            aria-pressed={selectionMode ? selected : undefined}
            className="group/card flex min-w-0 cursor-pointer flex-col rounded-xl text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:cursor-not-allowed"
          >
            <div className="shelf-book-cover">
              <BookCoverFace
                coverUrl={coverUrl}
                titleLabel={titleLabel}
                author={book.author?.trim()}
                bookId={book.id}
                formatLabel={formatLabel}
                priority={index < SHELF_COVER_PRIORITY_COUNT}
              />
              {selectionMode && (
                <div className="shelf-book-selection" aria-hidden="true">
                  {selected && <Check className="h-4 w-4" strokeWidth={2} />}
                </div>
              )}
              {!selectionMode && status === 'finished' && book.processing_state !== 'pending' && (
                <span
                  aria-hidden="true"
                  data-finished-badge="true"
                  className="absolute left-2.5 top-2 z-10 inline-flex size-5 items-center justify-center rounded-full bg-primary text-primary-foreground shadow-sm"
                >
                  <Check className="size-3" strokeWidth={2.5} />
                </span>
              )}
              {(isDeleting || book.processing_state === 'pending') && (
                <span
                  role={isDeleting ? 'status' : undefined}
                  aria-label={isDeleting ? t('正在删除：{0}', titleLabel) : undefined}
                  className="ui-badge absolute left-2.5 top-2 z-10 max-w-[calc(100%-3rem)] border border-border bg-card text-foreground shadow-[var(--shadow-1)]"
                >
                  <Loader2
                    className="h-3 w-3 shrink-0 animate-spin text-primary motion-reduce:animate-none"
                    strokeWidth={1.5}
                    aria-hidden="true"
                  />
                  <span className="truncate">{isDeleting ? t('删除中…') : t('正在生成封面')}</span>
                </span>
              )}
            </div>

            <div className="shelf-book-details">
              <div className="min-w-0">
                <h2
                  className={cn(
                    'wrap-anywhere font-sans text-sm font-semibold leading-5 transition-colors sm:text-[15px]',
                    collections ? 'truncate' : 'line-clamp-2',
                    selected ? 'text-primary' : 'text-foreground group-hover/card:text-primary'
                  )}
                  title={titleLabel}
                >
                  {favoriteIcon && <span className="mr-1">{favoriteIcon}</span>}
                  {titleLabel}
                </h2>
                <p
                  className={cn(
                    'mt-1 truncate text-xs leading-4',
                    hasAuthor ? 'text-subtle-foreground' : 'text-muted-foreground'
                  )}
                  title={authorLabel}
                >
                  {authorLabel}
                </p>
                {collectionDetails}
              </div>

              <div className="min-w-0" title={progressMetaLabel}>
                <div className="grid h-5 grid-cols-[minmax(0,1fr)_auto] content-end gap-x-2 gap-y-1 text-xs leading-4 text-muted-foreground">
                  <span className="truncate" title={book.category}>{book.category?.trim()}</span>
                  <span
                    className={cn(
                      'shrink-0 text-right tabular-nums',
                      progressValue > 0 && 'font-medium text-primary'
                    )}
                  >
                    {progressValue > 0 ? progressDisplay : progressStatus || t('未读')}
                  </span>
                  <div
                    className={cn(
                      'col-span-2 h-[3px] overflow-hidden rounded-full',
                      status !== automatic && 'invisible',
                      progressValue > 0 ? 'bg-border' : 'bg-border/45'
                    )}
                    aria-hidden="true"
                    data-book-progress=""
                  >
                    <div
                      className="h-full w-full origin-left rounded-full bg-primary transition-transform duration-150 ease-[var(--paper-ease-soft)] motion-reduce:transition-none"
                      style={{
                        transform: `scaleX(${progressValue / 100})`,
                      }}
                    />
                  </div>
                </div>
              </div>
            </div>
          </button>

          {dropdownMenu && <div className="shelf-book-menu">{dropdownMenu}</div>}
        </article>
      )}
      {reparseOpen && <ReparseDialog
        titles={[titleLabel]}
        onClose={() => setReparseOpen(false)}
        onConfirm={handleReparse}
      />}
      {editDialogOpen && <BookMetadataDialog
        bookId={book.id}
        currentTitle={book.title}
        currentAuthor={book.author}
        currentSeries={book.series}
        currentSeriesIndex={book.series_index}
        currentTags={book.tags}
        currentCoverUrl={coverUrl}
        onUpdate={onUpdate}
        open={editDialogOpen}
        onOpenChange={setEditDialogOpen}
      />}
      {categoryDialogOpen && <CategorySelector
        bookId={book.id}
        currentCategory={book.category}
        categories={categories}
        bookCounts={bookCounts}
        onUpdate={onUpdate}
        open={categoryDialogOpen}
        onOpenChange={setCategoryDialogOpen}
      />}
      {deleteConfirmOpen && <ConfirmDialog
        open={deleteConfirmOpen}
        onOpenChange={setDeleteConfirmOpen}
        title={t('删除图书')}
        description={t('确定删除《{0}》吗？删除后将无法恢复。', titleLabel)}
        confirmLabel={isDeleting ? t('删除中…') : t('确认删除')}
        confirmDisabled={isDeleting}
        loading={isDeleting}
        onConfirm={() => {
          void handleConfirmDelete();
        }}
      />}
    </div>
  );
});
