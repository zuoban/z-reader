import { useEffect } from 'react';
import { ActionIcon } from '@mantine/core';
import { Download, Loader2, MoreVertical, Pencil, RefreshCw, Tag, Trash2 } from 'lucide-react';
import { useLazyShelfMenu } from '@/components/shelf/loadShelfMenu';
import { cn } from '@/lib/utils';

const BOOK_DATE_TIME_FORMATTER = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

function formatUploadedAt(dateString: string): string {
  const date = new Date(dateString);
  if (Number.isNaN(date.getTime())) return '未知';
  return BOOK_DATE_TIME_FORMATTER.format(date);
}

interface BookCardDropdownProps {
  bookTitle?: string;
  categoryLabel?: string;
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
  bookTitle,
  categoryLabel,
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
  const isBusy = isDeleting || isReparsing;
  const triggerLabel = bookTitle ? `更多操作：《${bookTitle}》` : '更多操作';
  const currentCategoryText = categoryLabel || '未分类';
  const displayUploadedAt =
    opened ? (uploadedAtLabel ?? (uploadedAt ? formatUploadedAt(uploadedAt) : '未知')) : '';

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
    'flex h-10 w-10 min-h-0 min-w-0 shrink-0 cursor-pointer items-center justify-center rounded-md border transition-[background-color,border-color,color,box-shadow,transform] duration-150 focus-visible:outline-2 focus-visible:outline-ring active:scale-95 motion-reduce:active:scale-100 disabled:cursor-not-allowed disabled:opacity-45 sm:h-8 sm:w-8',
    triggerVariant === 'overlay'
      ? 'shelf-book-menu-trigger border-foreground/10 bg-card/95 text-foreground shadow-sm hover:border-foreground/15 hover:bg-card data-[expanded]:border-primary/35 data-[expanded]:bg-card dark:border-white/15 dark:bg-popover/95 dark:hover:bg-popover'
      : 'border-transparent bg-transparent text-muted-foreground hover:bg-secondary hover:text-foreground data-[expanded]:bg-secondary data-[expanded]:text-foreground',
    triggerClassName
  );
  const triggerIcon = isReparsing ? (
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
      <ActionIcon
        ref={triggerRef}
        variant="subtle"
        color="gray"
        size="sm"
        radius="md"
        disabled={isBusy}
        aria-busy={isBusy || undefined}
        aria-label={triggerLabel}
        aria-haspopup="menu"
        aria-expanded={false}
        title="更多操作"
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
      </ActionIcon>
    );
  }

  const Menu = MenuComponent;

  return (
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
        <ActionIcon
          ref={triggerRef}
          variant="subtle"
          color="gray"
          size="sm"
          radius="md"
          disabled={isBusy}
          aria-busy={isBusy || undefined}
          aria-label={triggerLabel}
          title="更多操作"
          className={triggerClasses}
          onClick={(e) => e.stopPropagation()}
          onKeyDown={(event) => {
            if (!isBusy && !opened) handleLazyKeyDown(event);
          }}
        >
          {triggerIcon}
        </ActionIcon>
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
              title={bookTitle || '书籍信息'}
            >
              {bookTitle || '书籍信息'}
            </p>
            <span className="shrink-0 text-xs leading-5 text-muted-foreground">
              {formatLabel}
            </span>
          </div>

          <dl
            aria-label="书籍信息"
            className="mt-2.5 space-y-1.5 text-xs leading-4"
          >
            <DetailRow label="大小" value={sizeLabel || '未知'} />
            <DetailRow label="上传日期" value={displayUploadedAt} />
          </dl>
        </div>

        <div className="p-1.5">
          <Menu.Item
            onClick={(e) => {
              e.stopPropagation();
              onEditClick();
            }}
            disabled={isBusy}
            leftSection={<Pencil strokeWidth={1.5} aria-hidden="true" />}
          >
            <span className="shrink-0">编辑信息</span>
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
            <span className="shrink-0">设置分类</span>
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
            <span className="shrink-0">{isReparsing ? '解析中…' : '重新解析元数据'}</span>
          </Menu.Item>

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
              <span className="shrink-0">下载原书</span>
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
            {isDeleting ? '删除中…' : '删除图书'}
          </Menu.Item>
        </div>
      </Menu.Dropdown>
    </Menu>
  );
}
