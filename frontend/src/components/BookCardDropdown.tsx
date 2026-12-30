import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ComponentType,
  type KeyboardEvent,
} from 'react';
import { Loader2, MoreVertical } from 'lucide-react';
import { cn } from '@/lib/utils';
import { t } from '@/locales';
import type { ReadingStatus } from '@/lib/api';
import type { BookCardDropdownMenuProps } from './BookCardDropdownMenu';

export interface BookCardDropdownProps {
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

type BookCardMenuComponent = ComponentType<BookCardDropdownMenuProps>;

let cachedMenu: BookCardMenuComponent | null = null;
let menuPromise: Promise<BookCardMenuComponent> | null = null;

function loadBookCardDropdownMenu(): Promise<BookCardMenuComponent> {
  if (cachedMenu) return Promise.resolve(cachedMenu);
  if (!menuPromise) {
    menuPromise = import('./BookCardDropdownMenu')
      .then((mod) => {
        cachedMenu = mod.BookCardDropdownMenu;
        return cachedMenu;
      })
      .catch((err) => {
        menuPromise = null;
        throw err;
      });
  }
  return menuPromise;
}

function preloadBookCardDropdownMenu(): void {
  void loadBookCardDropdownMenu().catch(() => {});
}

export function BookCardDropdown(props: BookCardDropdownProps) {
  const {
    bookTitle,
    savingStatus,
    isDeleting,
    isReparsing = false,
    triggerClassName,
    triggerVariant = 'ghost',
  } = props;

  // A cached module must not mount a Mantine provider for every newly visible book card.
  const [MenuView, setMenuView] = useState<BookCardMenuComponent | null>(null);
  const [opened, setOpened] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const isBusy = isDeleting || isReparsing || savingStatus;
  const triggerLabel = bookTitle ? t('更多操作：《{0}》', bookTitle) : t('更多操作');

  const ensureLoaded = useCallback(() => {
    if (MenuView) return;
    if (cachedMenu) {
      setMenuView(() => cachedMenu);
      return;
    }
    void loadBookCardDropdownMenu()
      .then((loaded) => {
        if (mountedRef.current) setMenuView(() => loaded);
      })
      .catch(() => {
        if (mountedRef.current) setOpened(false);
      });
  }, [MenuView]);

  const openLazyMenu = useCallback(() => {
    if (isBusy) return;
    setOpened(true);
    ensureLoaded();
  }, [ensureLoaded, isBusy]);

  const handleLazyKeyDown = useCallback(
    (event: KeyboardEvent<HTMLButtonElement>) => {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        event.stopPropagation();
        openLazyMenu();
      }
    },
    [openLazyMenu],
  );

  useEffect(() => {
    if (MenuView || !opened) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') setOpened(false);
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Node && triggerRef.current?.contains(target)) return;
      setOpened(false);
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('pointerdown', onPointerDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('pointerdown', onPointerDown);
    };
  }, [MenuView, opened]);

  useEffect(() => {
    if (!MenuView || !opened) return;
    if (document.activeElement === document.body) {
      triggerRef.current?.focus({ preventScroll: true });
    }
  }, [MenuView, opened]);

  const triggerClasses = cn(
    'flex h-10 w-10 min-h-0 min-w-0 shrink-0 cursor-pointer items-center justify-center rounded-[var(--radius-control)] border transition-[background-color,border-color,color,box-shadow,transform] duration-150 focus-visible:outline-2 focus-visible:outline-ring active:scale-95 motion-reduce:active:scale-100 disabled:cursor-not-allowed disabled:opacity-45 sm:h-8 sm:w-8',
    triggerVariant === 'overlay'
      ? 'shelf-book-menu-trigger border-border bg-card text-foreground shadow-[var(--shadow-1)] hover:bg-secondary data-[expanded]:border-primary/40 data-[expanded]:bg-secondary'
      : 'border-transparent bg-transparent text-muted-foreground hover:bg-secondary hover:text-foreground data-[expanded]:bg-secondary data-[expanded]:text-foreground',
    triggerClassName,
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

  if (!MenuView) {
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
        onPointerEnter={preloadBookCardDropdownMenu}
        onFocus={preloadBookCardDropdownMenu}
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

  return (
    <MenuView
      {...props}
      opened={opened}
      onOpenedChange={setOpened}
      triggerRef={triggerRef}
      triggerLabel={triggerLabel}
      triggerClasses={triggerClasses}
      triggerIcon={triggerIcon}
      isBusy={isBusy}
      onLazyKeyDown={handleLazyKeyDown}
    />
  );
}
