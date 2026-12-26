import { useEffect, useState } from 'react';
import { BookDown } from 'lucide-react';
import { lazyComponent } from '@/lib/lazy-component';
import { Check, Download, Loader2, MoreVertical, Pencil, RefreshCw, Star, Tag, Trash2 } from 'lucide-react';
import { READING_STATUSES } from '@/components/shelf/constants';
import { locale, t } from '@/locales';
import type { ReadingStatus } from '@/lib/api';
import { useLazyShelfMenu } from '@/components/shelf/loadShelfMenu';
import { cn } from '@/lib/utils';

const SaveOfflineDialog = lazyComponent(() => import('@/components/shelf/OfflineBooks')
  .then(module => module.SaveOfflineDialog));

const BOOK_DATE_TIME_FORMATTER = new Intl.DateTimeFormat(locale, {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

function formatUploadedAt(dateString: string): string {
  const date = new Date(dateString);
  if (Number.isNaN(date.getTime())) return t('未知');
  return BOOK_DATE_TIME_FORMATTER.format(date);
}

interface BookCardDropdownProps {
  bookId?: string;
  bookTitle?: string;
  categoryLabel?: string;
  favorite: boolean;
  readingStatus?: ReadingStatus;
  progressLabel?: string;
  savingStatus: boolean;
  onFavoriteChange: () => void;
  onReadingStatusChange: (value: ReadingStatus | null) => void;
  formatLabel: string;
  sizeLabel: string;
  uploadedAtLabel?: string;
  uploadedAt?: string;
  downloadUrl?: string;
  downloadFilename?: string;
  isDeleting: boolean;
  isReparsing?: boolean;
  onEditClick: () => void;
  onCategoryClick: () => void;
  onReparseClick: () => void;
  onDeleteClick: () => void;
  triggerClassName?: string;
  triggerVariant?: 'ghost' | 'overlay';
}

function DetailRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <dt className="shrink-0 text-muted-foreground">{label}</dt>
      <dd className="min-w-0 truncate text-right font-medium tabular-nums text-foreground/85">
        {value}
      </dd>
    </div>
  );
}

export function BookCardDropdown({
  bookId,
  bookTitle,
  categoryLabel,
  favorite,
  readingStatus,
  progressLabel,
  savingStatus,
  onFavoriteChange,
  onReadingStatusChange,
  formatLabel,
  sizeLabel,
  uploadedAtLabel,
  uploadedAt,
  downloadUrl,
  downloadFilename,
  isDeleting,
  isReparsing = false,
  onEditClick,
  onCategoryClick,
  onReparseClick,
  onDeleteClick,
  triggerClassName,
  triggerVariant = 'ghost',
}: BookCardDropdownProps) {
  const {
    MenuComponent,
    opened,
    setOpened,
    triggerRef,
    openLazyMenu: openMenu,
    handleLazyKeyDown,
    preloadShelfMenu,
  } = useLazyShelfMenu();
  const [savingOffline, setSavingOffline] = useState(false);
  const isBusy = isDeleting || isReparsing || savingStatus;
  const triggerLabel = bookTitle ? t('更多操作：《{0}》', bookTitle) : t('更多操作');
  const currentCategoryText = categoryLabel || t('未分类');
  const displayUploadedAt =
    opened ? (uploadedAtLabel ?? (uploadedAt ? formatUploadedAt(uploadedAt) : t('未知'))) : '';

  useEffect(() => {
    if (!opened) return;
    const handleWindowKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      setOpened(false);
      triggerRef.current?.focus({ preventScroll: true });
    };
    window.addEventListener('keydown', handleWindowKeyDown, true);
    return () => window.removeEventListener('keydown', handleWindowKeyDown, true);
  }, [opened, setOpened, triggerRef]);
  const triggerClasses = cn(
    'flex h-10 w-10 min-h-0 min-w-0 shrink-0 cursor-pointer items-center justify-center rounded-[var(--radius-control)] border transition-[background-color,border-color,color,box-shadow,transform] duration-150 focus-visible:outline-2 focus-visible:outline-ring active:scale-95 motion-reduce:active:scale-100 disabled:cursor-not-allowed disabled:opacity-45 sm:h-8 sm:w-8',
    triggerVariant === 'overlay'
      ? 'shelf-book-menu-trigger border-border bg-card text-foreground shadow-[var(--shadow-1)] hover:bg-secondary data-[expanded]:border-primary/40 data-[expanded]:bg-secondary'
      : 'border-transparent bg-transparent text-muted-foreground hover:bg-secondary hover:text-foreground data-[expanded]:bg-secondary data-[expanded]:text-foreground',
    triggerClassName
  );
  const triggerIcon = isReparsing || savingStatus ? (
    <Loader2
      className="size-4 animate-spin motion-reduce:animate-none"
      strokeWidth={1.5}
      aria-hidden="true"
    />
  ) : (
    <MoreVertical className="size-4" strokeWidth={1.5} aria-hidden="true" />
  );

  const openLazyMenu = () => {
    if (isBusy) return;
    openMenu();
  };

  if (!MenuComponent) {
    return (
      <button
        ref={triggerRef}
        type="button"
        disabled={isBusy}
        aria-busy={isBusy || undefined}
        aria-label={triggerLabel}
        aria-haspopup="menu"
        aria-expanded={false}
        title={t('更多操作')}
        className={triggerClasses}
        onPointerEnter={preloadShelfMenu}
        onFocus={preloadShelfMenu}
        onClick={(e) => {
          e.stopPropagation();
          openLazyMenu();
        }}
        onKeyDown={(event) => {
          if (isBusy) return;
          handleLazyKeyDown(event);
        }}
      >
        {triggerIcon}
      </button>
    );
  }

  const Menu = MenuComponent;

  return (
    <>
    {savingOffline && bookId && (
      <SaveOfflineDialog bookId={bookId} onClose={() => setSavingOffline(false)} />
    )}
    <Menu
      opened={opened}
      onChange={setOpened}
      position="bottom-end"
      offset={8}
      width="16rem"
      middlewares={{ flip: { fallbackStrategy: 'bestFit', padding: 8 }, size: { padding: 8 } }}
      closeOnEscape={false}
      radius="lg"
      shadow="md"
      zIndex={60}
      withinPortal
      classNames={{ item: 'shelf-settings-item' }}
    >
      <Menu.Target>
        <button
          ref={triggerRef}
          type="button"
          disabled={isBusy}
          aria-busy={isBusy || undefined}
          aria-label={triggerLabel}
          title={t('更多操作')}
          className={triggerClasses}
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(event) => {
            if (!isBusy && !opened) handleLazyKeyDown(event);
          }}
        >
          {triggerIcon}
        </button>
      </Menu.Target>
      <Menu.Dropdown
        onClick={(e) => e.stopPropagation()}
        onKeyDownCapture={(event) => {
          if (event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing) return;
          event.preventDefault();
          event.stopPropagation();
          setOpened(false);
          triggerRef.current?.focus({ preventScroll: true });
        }}
        className="paper-menu custom-scrollbar overflow-x-hidden overflow-y-auto overscroll-contain rounded-xl p-0 font-sans"
      >
        <div className="border-b border-border bg-surface-subtle px-4 py-2.5">
          <div className="flex items-start justify-between gap-2">
            <p
              className="line-clamp-2 min-w-0 wrap-anywhere text-sm font-medium leading-snug text-foreground"
              title={bookTitle || t('书籍信息')}
            >
              {bookTitle || t('书籍信息')}
            </p>
            <span className="shrink-0 text-xs leading-5 text-muted-foreground">
              {formatLabel}
            </span>
          </div>

          <dl
            aria-label={t('书籍信息')}
            className="mt-2.5 space-y-1.5 text-xs leading-4"
          >
            <DetailRow label={t('大小')} value={sizeLabel || t('未知')} />
            <DetailRow label={t('上传日期')} value={displayUploadedAt} />
          </dl>
        </div>

        <div className="p-1.5">
          <Menu.Item
            disabled={isBusy}
            onClick={onFavoriteChange}
            leftSection={<Star strokeWidth={1.5} fill={favorite ? 'currentColor' : 'none'} aria-hidden="true" />}
          >
            {favorite ? t('取消收藏') : t('加入收藏')}
          </Menu.Item>
          <Menu.Divider />
          <Menu.Label>{t('阅读状态')}{progressLabel && t(' · 进度 {0}', progressLabel)}</Menu.Label>
          {[{ value: null, label: t('跟随阅读进度') }, ...READING_STATUSES].map(({ value, label }) => {
            const selected = (readingStatus ?? null) === value;
            return (
              <Menu.RadioItem
                key={value ?? 'auto'}
                value={value ?? 'auto'}
                checked={selected}
                disabled={isBusy}
                closeMenuOnClick
                onChange={() => {
                  if (!selected) onReadingStatusChange(value);
                }}
                checkIcon={<Check strokeWidth={2.2} aria-hidden="true" />}
                className={cn(selected && 'bg-accent text-accent-foreground')}
              >
                {value ? t('标为{0}', label) : label}
              </Menu.RadioItem>
            );
          })}
          <Menu.Divider />
          <Menu.Item
            onClick={(e) => {
              e.stopPropagation();
              onEditClick();
            }}
            disabled={isBusy}
            leftSection={<Pencil strokeWidth={1.5} aria-hidden="true" />}
          >
            <span className="shrink-0">{t('编辑信息')}</span>
          </Menu.Item>

          <Menu.Item
            onClick={(e) => {
              e.stopPropagation();
              onCategoryClick();
            }}
            disabled={isBusy}
            leftSection={<Tag strokeWidth={1.5} aria-hidden="true" />}
            rightSection={
              <span
                className="max-w-[5.75rem] truncate text-xs font-normal text-muted-foreground"
                title={currentCategoryText}
              >
                {currentCategoryText}
              </span>
            }
          >
            <span className="shrink-0">{t('设置分类')}</span>
          </Menu.Item>

          <Menu.Item
            onClick={(e) => {
              e.stopPropagation();
              onReparseClick();
            }}
            disabled={isBusy}
            aria-busy={isReparsing || undefined}
            leftSection={
              isReparsing ? (
                <Loader2
                  className="animate-spin motion-reduce:animate-none"
                  strokeWidth={1.5}
                  aria-hidden="true"
                />
              ) : (
                <RefreshCw strokeWidth={1.5} aria-hidden="true" />
              )
            }
          >
            <span className="shrink-0">{isReparsing ? t('解析中…') : t('重新解析元数据')}</span>
          </Menu.Item>

          {bookId && <Menu.Item disabled={isBusy} onClick={() => setSavingOffline(true)}
            leftSection={<BookDown strokeWidth={1.5} aria-hidden="true" />}>
            {t('保存到本机')}
          </Menu.Item>}
          {downloadUrl && (
            <Menu.Item
              component="a"
              href={isBusy ? undefined : downloadUrl}
              download={isBusy ? undefined : downloadFilename}
              disabled={isBusy}
              onClick={(e) => {
                e.stopPropagation();
                if (isBusy) e.preventDefault();
              }}
              leftSection={<Download strokeWidth={1.5} aria-hidden="true" />}
            >
              <span className="shrink-0">{t('下载原书')}</span>
            </Menu.Item>
          )}

          <Menu.Divider className="mx-1.5 my-1 border-border/65" />

          <Menu.Item
            onClick={(e) => {
              e.stopPropagation();
              onDeleteClick();
            }}
            disabled={isBusy}
            aria-busy={isDeleting || undefined}
            leftSection={
              isDeleting ? (
                <Loader2
                  className="animate-spin motion-reduce:animate-none"
                  strokeWidth={1.5}
                  aria-hidden="true"
                />
              ) : (
                <Trash2 strokeWidth={1.5} aria-hidden="true" />
              )
            }
            className="shelf-settings-item-danger"
          >
            {isDeleting ? t('删除中…') : t('删除图书')}
          </Menu.Item>
        </div>
      </Menu.Dropdown>
    </Menu>
    </>
  );
}
