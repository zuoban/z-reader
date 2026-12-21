import { lazyComponent } from '@/lib/lazy-component';
import { memo, useState, type CSSProperties } from 'react';
import { Check, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { api, type Book } from '@/lib/api';
import { BookCardDropdown } from '@/components/BookCardDropdown';
import { cn } from '@/lib/utils';
import { useCoverUrl } from '@/hooks/useCoverUrl';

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
  onDelete: (bookId: string) => void | Promise<void>;
  onUpdate: () => void;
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

  if (diffSecs < 60) return '刚刚';
  if (diffMins < 60) return `${diffMins}分钟前`;
  if (diffHours < 24) return `${diffHours}小时前`;
  if (diffDays < 7) return `${diffDays}天前`;
  if (diffDays < 30) return `${Math.max(1, diffWeeks)}周前`;
  if (diffDays < 365) return `${Math.max(1, Math.min(11, diffMonths))}个月前`;
  return `${diffYears}年前`;
}

const BOOK_DATE_TIME_FORMATTER = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

function formatDateTime(dateString: string): string {
  const date = new Date(dateString);
  if (Number.isNaN(date.getTime())) return '未知';
  return BOOK_DATE_TIME_FORMATTER.format(date);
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

// Clean modern geometric palettes for books without cover art.
const fallbackCoverPalettes = [
  { bg: '#eef2ff', fg: '#312e81', darkBg: '#232849', darkFg: '#e0e7ff', bar: '#6366f1' },
  { bg: '#1e293b', fg: '#f8fafc', darkBg: '#1e293b', darkFg: '#f1f5f9', bar: '#818cf8' },
  { bg: '#f1f5f9', fg: '#0f172a', darkBg: '#222834', darkFg: '#e2e8f0', bar: '#64748b' },
  { bg: '#ecfdf5', fg: '#064e3b', darkBg: '#152e27', darkFg: '#d1fae5', bar: '#10b981' },
  { bg: '#312e81', fg: '#eef2ff', darkBg: '#2e2b6b', darkFg: '#e0e7ff', bar: '#a5b4fc' },
  { bg: '#fef2f2', fg: '#7f1d1d', darkBg: '#361f24', darkFg: '#fee2e2', bar: '#f87171' },
  { bg: '#f0f9ff', fg: '#0c4a6e', darkBg: '#172b3d', darkFg: '#e0f2fe', bar: '#38bdf8' },
  { bg: '#18181b', fg: '#f4f4f5', darkBg: '#242730', darkFg: '#f4f4f5', bar: '#a1a1aa' },
];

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
        decoding={priority ? 'sync' : 'async'}
        className="absolute inset-0 size-full object-cover"
        onError={() => setFailedCoverUrl(coverUrl)}
      />
    );
  }

  // Keep the same color pairing when a book moves between sorts or filters.
  let hash = 0;
  for (let i = 0; i < bookId.length; i += 1) {
    hash = Math.imul(31, hash) + bookId.charCodeAt(i);
  }
  const palette = fallbackCoverPalettes[(hash >>> 0) % fallbackCoverPalettes.length];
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
        className="book-cover-fallback relative flex h-full w-full items-center justify-center p-1.5 text-center"
        style={coverStyle}
      >
        <p className="line-clamp-3 [overflow-wrap:anywhere] font-sans text-[10px] font-semibold leading-tight">
          {titleLabel}
        </p>
      </div>
    );
  }

  return (
    <div
      aria-hidden="true"
      className="book-cover-fallback relative flex size-full flex-col justify-between text-left"
      style={coverStyle}
    >
      <div className="book-cover-accent" />
      <div className="book-cover-type min-h-0 overflow-hidden font-sans">
        <p className="line-clamp-4 wrap-anywhere font-semibold text-pretty leading-snug tracking-[-0.015em]">
          {titleLabel}
        </p>
        {author && <p className="mt-1.5 truncate text-xs font-medium opacity-70">{author}</p>}
      </div>
      <span className="book-cover-format shrink-0 truncate font-mono text-[10px] font-semibold leading-4">
        {formatLabel}
      </span>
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
  onDelete,
  onUpdate,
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
  const [isReparsing, setIsReparsing] = useState(false);
  const hasPotentialCover = Boolean(
    book.cover_thumb_path
    || book.cover_path
    || (
      !book.cover_missing
      && !book.processing_state
      && (!book.format || ['epub', 'mobi', 'azw3'].includes(book.format.toLowerCase()))
    )
  );
  const { coverUrl, ref: coverRef } = useCoverUrl(
    book.id,
    book.cover_thumb_path || book.cover_path,
    'thumb',
    hasPotentialCover
  );

  const formatLabel = book.format ? book.format.toUpperCase() : '电子书';
  const authorLabel = book.author?.trim() || '未知作者';
  const sizeLabel = book.size ? formatSize(book.size) : '';
  const titleLabel = book.title?.trim() || '未命名';
  const progressValue = Math.max(0, Math.min(progressPercentage ?? 0, 100));
  const progressDisplay = progressValue > 0 && progressValue < 1
    ? '<1%'
    : `${Math.min(Math.round(progressValue), progressValue === 100 ? 100 : 99)}%`;
  const progressStatus = progressValue === 100
    ? '已读完'
    : book.last_read_at ? formatRelativeTime(book.last_read_at) : progressValue > 0 ? '' : '未读';
  const progressMetaLabel = [progressStatus, progressValue > 0 && progressDisplay]
    .filter(Boolean).join(' · ');
  const uploadedAtLabel = formatDateTime(book.created_at);
  const categoryLabel = book.category?.trim() || '未分类';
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

  async function handleConfirmDelete() {
    if (isDeleting) return;
    try {
      await onDelete(book.id);
    } finally {
      setDeleteConfirmOpen(false);
    }
  }

  async function handleReparse() {
    if (isDeleting || isReparsing) return;
    setIsReparsing(true);
    try {
      await api.reparseBook(book.id);
      toast.success('已重新解析元数据');
      onUpdate();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '重新解析元数据失败');
    } finally {
      setIsReparsing(false);
    }
  }

  const isListLayout = layout === 'list';

  const cardAriaLabel = selectionMode
    ? `${selected ? '取消选择' : '选择'}《${titleLabel}》`
    : `阅读《${titleLabel}》`;

  const dropdownMenu = !selectionMode && (
    <BookCardDropdown
      bookTitle={titleLabel}
      categoryLabel={categoryLabel}
      formatLabel={formatLabel}
      sizeLabel={sizeLabel}
      uploadedAtLabel={uploadedAtLabel}
      downloadUrl={api.getBookDownloadUrl(book.id)}
      downloadFilename={downloadFilename}
      isDeleting={isDeleting}
      isReparsing={isReparsing}
      onEditClick={() => setEditDialogOpen(true)}
      onCategoryClick={() => setCategoryDialogOpen(true)}
      onReparseClick={() => {
        void handleReparse();
      }}
      onDeleteClick={() => setDeleteConfirmOpen(true)}
      triggerClassName={isListLayout ? 'size-11 sm:size-8' : 'size-11'}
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
            onPointerEnter={handlePrefetch}
            onFocus={handlePrefetch}
            aria-label={cardAriaLabel}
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
                {!selectionMode && progressValue === 100 && book.processing_state !== 'pending' && (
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
                <h2
                  className="truncate font-sans text-sm font-medium leading-5 text-foreground transition-colors group-hover/card:text-primary sm:text-[15px]"
                  title={titleLabel}
                >
                  {titleLabel}
                </h2>
                {book.processing_state === 'pending' && (
                  <span className="inline-flex shrink-0 items-center gap-1 rounded-md border border-border/80 bg-secondary/80 px-1.5 py-0.5 text-[11px] font-medium text-foreground">
                    <Loader2
                      className="h-3 w-3 shrink-0 animate-spin text-primary motion-reduce:animate-none"
                      strokeWidth={1.5}
                      aria-hidden="true"
                    />
                    <span>生成封面</span>
                  </span>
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
                    'h-0.5 flex-1 overflow-hidden rounded-full',
                    progressValue > 0 ? 'bg-border/80' : 'bg-secondary'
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
                    {progressStatus || '未读'}
                  </span>
                )}
              </div>
              {progressValue > 0 && progressStatus && (
                <div className="flex min-w-0 items-center gap-1 text-[11px] leading-4 text-muted-foreground">
                  {progressValue === 100 && (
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
            onPointerEnter={handlePrefetch}
            onFocus={handlePrefetch}
            aria-label={cardAriaLabel}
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
              {!selectionMode && progressValue > 0 && progressValue < 100 && book.processing_state !== 'pending' && (
                <span
                  aria-hidden="true"
                  data-reading-badge="true"
                  className="shelf-book-progress-badge"
                >
                  {progressDisplay}
                </span>
              )}
              {!selectionMode && progressValue === 100 && book.processing_state !== 'pending' && (
                <span
                  aria-hidden="true"
                  data-finished-badge="true"
                  className="absolute left-2 top-2 z-10 inline-flex size-5 items-center justify-center rounded-full bg-primary text-primary-foreground shadow-sm"
                >
                  <Check className="size-3" strokeWidth={2.5} />
                </span>
              )}
              {(isDeleting || book.processing_state === 'pending') && (
                <span
                  role={isDeleting ? 'status' : undefined}
                  aria-label={isDeleting ? `正在删除：${titleLabel}` : undefined}
                  className="absolute left-2 top-2 z-10 inline-flex max-w-[calc(100%-3rem)] items-center gap-1 rounded-md border border-border bg-card px-2 py-1 text-xs font-medium text-foreground"
                >
                  <Loader2
                    className="h-3 w-3 shrink-0 animate-spin text-primary motion-reduce:animate-none"
                    strokeWidth={1.5}
                    aria-hidden="true"
                  />
                  <span className="truncate">{isDeleting ? '删除中…' : '正在生成封面'}</span>
                </span>
              )}
            </div>

            <div className="shelf-book-details">
              <div className={cn('min-w-0', !selectionMode && 'pr-10')}>
                <h2
                  className="line-clamp-2 wrap-anywhere font-sans text-sm font-semibold leading-5 text-foreground transition-colors group-hover/card:text-primary sm:text-base"
                  title={titleLabel}
                >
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
              </div>

              <div className="min-w-0" title={progressMetaLabel}>
                <div className="grid h-5 grid-cols-[minmax(0,1fr)_auto] content-end gap-x-2 gap-y-0.5 text-xs leading-4 text-muted-foreground">
                  <span className="truncate" title={book.category}>{book.category?.trim()}</span>
                  <span className="shrink-0 text-right tabular-nums">
                    {progressValue > 0 ? progressDisplay : progressStatus || '未读'}
                  </span>
                  <div
                    className={cn(
                      'col-span-2 h-0.5 overflow-hidden rounded-full',
                      progressValue > 0 && progressValue < 100 ? 'bg-border' : 'invisible'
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
      {editDialogOpen && <BookMetadataDialog
        bookId={book.id}
        currentTitle={book.title}
        currentAuthor={book.author}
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
        title="删除图书"
        description={`确定删除《${titleLabel}》吗？删除后将无法恢复。`}
        confirmLabel={isDeleting ? '删除中…' : '确认删除'}
        confirmDisabled={isDeleting}
        loading={isDeleting}
        onConfirm={() => {
          void handleConfirmDelete();
        }}
      />}
    </div>
  );
});
