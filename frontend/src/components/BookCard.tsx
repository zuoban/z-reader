'use client';

import Image from 'next/image';
import dynamic from 'next/dynamic';
import { memo, useState, type CSSProperties } from 'react';
import { BookOpen, Check, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import { api, type Book } from '@/lib/api';
import { BookCardDropdown } from '@/components/BookCardDropdown';
import { HighlightedText } from '@/components/HighlightedText';
import { cn } from '@/lib/utils';
import { useCoverUrl } from '@/hooks/useCoverUrl';

const BookMetadataDialog = dynamic(() => import('@/components/BookMetadataDialog')
  .then((module) => module.BookMetadataDialog));
const CategorySelector = dynamic(() => import('@/components/CategorySelector')
  .then((module) => module.CategorySelector));
const ConfirmDialog = dynamic(() => import('@/components/ConfirmDialog')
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
  searchQuery?: string;
  selectionMode?: boolean;
  selected?: boolean;
  onSelectionToggle?: (bookId: string) => void;
  layout?: 'grid' | 'list';
}

function formatRelativeTime(dateString: string): string {
  const date = new Date(dateString);
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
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
  if (diffWeeks < 4) return `${diffWeeks}周前`;
  if (diffMonths < 12) return `${diffMonths}个月前`;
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

/** Match shelf grid density: 2 cols mobile, ~3–4 sm, denser on desktop. */
export const SHELF_COVER_SIZES =
  '(max-width: 640px) 45vw, (max-width: 1024px) 28vw, (max-width: 1536px) 16vw, 200px';

/** Prefer eager decode for the first row or two above the fold. */
export const SHELF_COVER_PRIORITY_COUNT = 6;

interface BookCoverFaceProps {
  coverUrl: string | null;
  titleLabel: string;
  bookId: string;
  formatLabel: string;
  priority?: boolean;
  compact?: boolean;
}

// Pair each cloth color with the same warm paper lettering in both themes.
const fallbackCoverColors = [
  '#2e5249', '#3e5368', '#775035', '#713e49',
  '#505837', '#365c61', '#66513f', '#524665',
];

function BookCoverFace({
  coverUrl,
  titleLabel,
  bookId,
  formatLabel,
  priority = false,
  compact = false,
}: BookCoverFaceProps) {
  const [failedCoverUrl, setFailedCoverUrl] = useState<string | null>(null);

  if (coverUrl && failedCoverUrl !== coverUrl) {
    return (
      <Image
        key={coverUrl}
        src={coverUrl}
        alt={titleLabel}
        fill
        unoptimized
        priority={priority}
        loading={priority ? 'eager' : 'lazy'}
        decoding={priority ? 'sync' : 'async'}
        sizes={SHELF_COVER_SIZES}
        className="shelf-book-cover-media object-cover"
        onError={() => setFailedCoverUrl(coverUrl)}
      />
    );
  }

  // Keep the same binding when a book moves between sorts or filters.
  let hash = 0;
  for (let i = 0; i < bookId.length; i += 1) {
    hash = Math.imul(31, hash) + bookId.charCodeAt(i);
  }
  const coverColor = fallbackCoverColors[(hash >>> 0) % fallbackCoverColors.length];

  if (compact) {
    return (
      <div
        aria-hidden="true"
        data-compact="true"
        className="book-cover-fallback shelf-book-cover-media relative flex h-full w-full items-center justify-center py-1.5 pl-2 pr-1 text-center"
        style={{ '--cover-color': coverColor } as CSSProperties}
      >
        <p className="line-clamp-3 [overflow-wrap:anywhere] font-heading text-[10px] font-medium leading-tight">
          {titleLabel}
        </p>
      </div>
    );
  }

  return (
    <div
      aria-hidden="true"
      className="book-cover-fallback shelf-book-cover-media relative grid h-full w-full grid-rows-[auto_minmax(0,1fr)_auto] items-center gap-1.5 py-4 pl-[calc(11%+6px)] pr-[11%] text-center"
      style={{ '--cover-color': coverColor } as CSSProperties}
    >
      <span className="mx-auto h-px w-5 bg-current/35" />
      <p className="line-clamp-4 min-h-0 max-h-full [overflow-wrap:anywhere] text-balance font-heading text-base font-normal leading-[1.38] sm:text-lg">
        {titleLabel}
      </p>
      <span className="mx-auto max-w-full truncate border-t border-current/20 px-2 pt-1 text-[11px] leading-4 opacity-80">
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
  searchQuery,
  selectionMode = false,
  selected = false,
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
  const readActionLabel = progressValue > 0 ? '继续阅读' : '开始阅读';

  function activateCard() {
    if (isDeleting) return;
    if (selectionMode) {
      onSelectionToggle?.(book.id);
      return;
    }

    onRead(book.id);
  }

  function handleRead() {
    if (isDeleting) return;
    onRead(book.id);
  }

  function handlePrefetch() {
    if (isDeleting || selectionMode) return;
    onPrefetch?.(book.id);
  }

  function handleSelectionToggle() {
    if (isDeleting) return;
    onSelectionToggle?.(book.id);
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

  const highlightedTitle = (
    <HighlightedText
      text={titleLabel}
      query={searchQuery}
      markClassName="rounded-[4px] bg-primary/14 px-0.5 text-inherit"
    />
  );

  const highlightedAuthor = (
    <HighlightedText
      text={authorLabel}
      query={searchQuery}
      markClassName="rounded-[4px] bg-primary/14 px-0.5 text-inherit"
    />
  );

  const actionButton = selectionMode ? (
    <button
      type="button"
      disabled={isDeleting}
      onClick={handleSelectionToggle}
      aria-pressed={selected}
      className="shelf-book-action"
    >
      <Check
        aria-hidden="true"
        strokeWidth={1.5}
        className={cn(
          'size-4 shrink-0',
          selected ? 'text-primary' : 'opacity-50'
        )}
      />
      <span className="truncate">{selected ? '已选择' : '选择图书'}</span>
    </button>
  ) : (
    <button
      type="button"
      disabled={isDeleting}
      aria-busy={isDeleting || undefined}
      onClick={handleRead}
      aria-label={isDeleting ? `正在删除：${titleLabel}` : `${readActionLabel}：${titleLabel}`}
      className="shelf-book-action"
    >
      {isDeleting ? (
        <Loader2
          className="size-4 shrink-0 animate-spin motion-reduce:animate-none"
          strokeWidth={1.5}
          aria-hidden="true"
        />
      ) : (
        <BookOpen className="size-4 shrink-0" strokeWidth={1.5} aria-hidden="true" />
      )}
      <span className="truncate">{isDeleting ? '删除中…' : readActionLabel}</span>
    </button>
  );

  const dropdownMenu = !selectionMode && (
    <BookCardDropdown
      bookTitle={titleLabel}
      categoryLabel={categoryLabel}
      formatLabel={formatLabel}
      sizeLabel={sizeLabel}
      uploadedAtLabel={uploadedAtLabel}
      isDeleting={isDeleting}
      isReparsing={isReparsing}
      onEditClick={() => setEditDialogOpen(true)}
      onCategoryClick={() => setCategoryDialogOpen(true)}
      onReparseClick={() => {
        void handleReparse();
      }}
      onDeleteClick={() => setDeleteConfirmOpen(true)}
      triggerClassName={isListLayout ? 'size-10 sm:size-8' : 'size-11 sm:size-9'}
    />
  );

  const hasAuthor = Boolean(book.author?.trim());
  const hasCategory = Boolean(book.category?.trim());

  return (
    <div className="flex h-full w-full items-stretch" ref={coverRef}>
      {isListLayout ? (
        <article
          className="shelf-book-row group/article flex min-w-0 flex-1 items-center gap-2 px-3 py-2.5 sm:gap-3 sm:px-4"
          data-selected={selected}
          data-deleting={isDeleting || undefined}
          aria-busy={isDeleting || isReparsing || undefined}
        >
          <button
            type="button"
            disabled={isDeleting}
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
              <div className="shelf-book-row-cover book-cover-spine h-16 w-11 shrink-0">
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
                    className="absolute left-1 top-1 z-10 inline-flex h-4 w-4 items-center justify-center rounded-full bg-primary text-primary-foreground shadow-xs"
                  >
                    <Check className="h-3 w-3" strokeWidth={2.5} />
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
                  {highlightedTitle}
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
                {highlightedAuthor}
              </p>
            </div>

            <div className="flex min-w-0 items-center" style={{ gridArea: 'category' }}>
              <span
                data-categorized={hasCategory ? 'true' : 'false'}
                className={cn(
                  'inline-flex max-w-full truncate rounded-md border px-2 py-0.5 text-[11px] font-medium leading-4',
                  hasCategory
                    ? 'border-primary/20 bg-accent/70 text-accent-foreground'
                    : 'border-border/80 bg-surface-subtle/80 text-muted-foreground'
                )}
                title={categoryLabel}
              >
                {categoryLabel}
              </span>
            </div>

            <div
              className="flex min-w-0 items-center gap-1.5 text-[11px] leading-4 text-muted-foreground"
              style={{ gridArea: 'format' }}
            >
              {book.processing_state !== 'pending' && (
                <span className="shrink-0 rounded border border-border/80 bg-surface-subtle px-1.5 py-0.5 font-mono text-[10px] font-medium uppercase leading-none tracking-wide text-subtle-foreground">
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
                    'h-1 flex-1 overflow-hidden rounded-full',
                    progressValue > 0 ? 'bg-border/80' : 'bg-secondary'
                  )}
                  aria-hidden="true"
                  data-book-progress=""
                >
                  <div
                    className="h-full w-full origin-left rounded-full bg-gradient-to-r from-primary to-primary/80 transition-transform duration-300 motion-reduce:transition-none"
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
                  <span className="w-9 shrink-0 text-right text-xs text-muted-foreground">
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
            disabled={isDeleting}
            onClick={activateCard}
            onPointerEnter={handlePrefetch}
            onFocus={handlePrefetch}
            aria-label={cardAriaLabel}
            aria-pressed={selectionMode ? selected : undefined}
            className="shelf-book-open group/card flex min-w-0 cursor-pointer flex-col rounded-t-2xl text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:cursor-not-allowed"
          >
            <div className="shelf-book-cover book-cover-spine">
              <BookCoverFace
                coverUrl={coverUrl}
                titleLabel={titleLabel}
                bookId={book.id}
                formatLabel={formatLabel}
                priority={index < SHELF_COVER_PRIORITY_COUNT}
              />
              {selectionMode && (
                <div className="shelf-book-selection" aria-hidden="true">
                  {selected && <Check className="h-4 w-4" strokeWidth={1.75} />}
                </div>
              )}
              {!selectionMode && progressValue > 0 && progressValue < 100 && (
                <span aria-hidden="true" className="shelf-book-ribbon" />
              )}
              {!selectionMode && progressValue === 100 && book.processing_state !== 'pending' && (
                <span
                  aria-hidden="true"
                  data-finished-badge="true"
                  className="absolute left-2 top-2 z-10 inline-flex h-5 w-5 items-center justify-center rounded-full bg-primary text-primary-foreground shadow-xs"
                >
                  <Check className="h-3 w-3" strokeWidth={2.5} />
                </span>
              )}
              {!selectionMode && book.processing_state !== 'pending' && (
                <span aria-hidden="true" className="shelf-book-format-badge">
                  {formatLabel}
                </span>
              )}
              {book.processing_state === 'pending' && (
                <span className="absolute left-2 top-2 z-10 inline-flex max-w-[calc(100%-3rem)] items-center gap-1 rounded-md border border-border/80 bg-card/92 px-2 py-1 text-[11px] font-medium text-foreground shadow-xs backdrop-blur-xs">
                  <Loader2
                    className="h-3 w-3 shrink-0 animate-spin text-primary motion-reduce:animate-none"
                    strokeWidth={1.5}
                    aria-hidden="true"
                  />
                  <span className="truncate">正在生成封面</span>
                </span>
              )}
            </div>

            <div className="shelf-book-details">
              <div className="min-w-0">
                <h2
                  className="line-clamp-2 wrap-anywhere font-sans text-sm font-medium leading-snug text-foreground transition-colors group-hover/card:text-primary sm:text-[15px]"
                  title={titleLabel}
                >
                  {highlightedTitle}
                </h2>
                <p
                  className={cn(
                    'mt-1.5 truncate text-xs leading-4',
                    hasAuthor ? 'text-subtle-foreground' : 'text-muted-foreground'
                  )}
                  title={authorLabel}
                >
                  {highlightedAuthor}
                </p>
              </div>

              <div className="min-w-0 space-y-1.5" title={progressMetaLabel}>
                <div className="flex h-5 items-center justify-between gap-2 text-xs leading-4 text-muted-foreground">
                  <span className="min-w-0 flex-1 truncate">
                    <span
                      className={cn(
                        'inline-flex max-w-full items-center truncate rounded-md px-1.5 py-0.5 text-[11px] font-medium leading-3',
                        hasCategory
                          ? 'border border-primary/20 bg-accent/70 text-accent-foreground'
                          : 'bg-secondary/80 text-muted-foreground'
                      )}
                      title={categoryLabel}
                    >
                      {categoryLabel}
                    </span>
                  </span>
                  {progressValue > 0 && progressStatus && (
                    <span className="flex max-w-[65%] shrink-0 items-center gap-1 text-[11px]">
                      {progressValue === 100 && (
                        <Check
                          aria-hidden="true"
                          className="size-3 shrink-0 text-primary"
                          strokeWidth={2.2}
                        />
                      )}
                      <span className="truncate">{progressStatus}</span>
                    </span>
                  )}
                </div>
                <div className="flex h-3 items-center gap-2">
                  <div
                    className={cn(
                      'h-1 flex-1 overflow-hidden rounded-full',
                      progressValue > 0 ? 'bg-border/80' : 'bg-secondary'
                    )}
                    aria-hidden="true"
                    data-book-progress=""
                  >
                    <div
                      className="h-full w-full origin-left rounded-full bg-gradient-to-r from-primary to-primary/80 transition-transform duration-300 motion-reduce:transition-none"
                      style={{
                        transform: `scaleX(${progressValue > 0 ? Math.max(progressValue, 3) / 100 : 0})`,
                      }}
                    />
                  </div>
                  {progressValue > 0 ? (
                    <span className="shrink-0 font-mono text-[11px] font-medium leading-none tabular-nums text-primary">
                      {progressDisplay}
                    </span>
                  ) : (
                    <span className="shrink-0 text-[11px] leading-none text-muted-foreground">
                      {progressStatus || '未读'}
                    </span>
                  )}
                </div>
              </div>
            </div>
          </button>

          <div className="shelf-book-actions">
            {actionButton}
            {dropdownMenu}
          </div>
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
