import {
  memo,
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  ArrowLeft,
  Bookmark as BookmarkIcon,
  BookmarkCheck,
  BookmarkPlus,
  List,
  Loader2,
  MoreHorizontal,
  Search,
} from "lucide-react";

import { lazyComponent } from "@/lib/lazy-component";
import { getReaderChromeThemeVars, handleRovingListKeyDown } from "@/lib/reader-ui";
import { cn } from "@/lib/utils";
import { t } from "@/locales";
import type { ThemeColors } from "@/hooks/useReaderTheme";

function loadToolbarMenu() {
  return import("@/components/reader/ReaderToolbarMenu").then(
    (module) => module.ReaderToolbarMenu,
  );
}

const ReaderToolbarMenu = lazyComponent(loadToolbarMenu);

function preloadToolbarMenu() {
  if (
    typeof navigator !== "undefined" &&
    (!navigator.onLine ||
      (navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData)
  ) {
    return;
  }
  void loadToolbarMenu().catch(() => {});
}

interface ReaderToolbarProps {
  visible: boolean;
  bookTitle: string;
  bookAuthor: string;
  tocOpen: boolean;
  onTocOpenChange: (open: boolean) => void;
  bookmarksOpen: boolean;
  onBookmarksOpenChange: (open: boolean) => void;
  showBookmarks?: boolean;
  bookmarkCount?: number;
  isCurrentBookmarked?: boolean;
  canCreateBookmark: boolean;
  isSavingBookmark: boolean;
  onCreateBookmark: () => void;
  ttsControls?: ReactNode;
  mobileTtsControls?: ReactNode;
  ttsOpen?: boolean;
  onBack: () => void;
  uiScheme: ThemeColors;
  headerSafeAreaPaddingTop: string;
  themeSettingsOpen: boolean;
  onThemeSettingsOpenChange: (open: boolean) => void;
  isFullscreenSupported?: boolean;
  isFullscreen: boolean;
  onToggleFullscreen: () => void;
  onOpenShortcuts?: () => void;
  onOpenHistory?: () => void;
  searchOpen?: boolean;
  onOpenSearch?: () => void;
}

export const ReaderToolbar = memo(function ReaderToolbar({
  visible,
  bookTitle,
  bookAuthor,
  tocOpen,
  onTocOpenChange,
  bookmarksOpen,
  onBookmarksOpenChange,
  showBookmarks = true,
  bookmarkCount = 0,
  isCurrentBookmarked = false,
  canCreateBookmark,
  isSavingBookmark,
  onCreateBookmark,
  ttsControls,
  mobileTtsControls,
  ttsOpen = false,
  onBack,
  uiScheme,
  headerSafeAreaPaddingTop,
  themeSettingsOpen,
  onThemeSettingsOpenChange,
  isFullscreenSupported = true,
  isFullscreen,
  onToggleFullscreen,
  onOpenShortcuts,
  onOpenHistory,
  searchOpen = false,
  onOpenSearch,
}: ReaderToolbarProps) {
  const [actionsOpen, setActionsOpen] = useState(false);
  const [prevVisible, setPrevVisible] = useState(visible);
  const anySheetOpen =
    tocOpen || bookmarksOpen || themeSettingsOpen || ttsOpen || searchOpen;
  const [prevAnySheetOpen, setPrevAnySheetOpen] = useState(anySheetOpen);
  const actionsButtonRef = useRef<HTMLButtonElement>(null);
  const actionsMenuRef = useRef<HTMLDivElement>(null);
  const anySheetOpenRef = useRef(anySheetOpen);
  const visibleRef = useRef(visible);
  const actionsMenuId = useId();

  useLayoutEffect(() => {
    anySheetOpenRef.current = anySheetOpen;
    visibleRef.current = visible;
  }, [anySheetOpen, visible]);

  if (visible !== prevVisible) {
    setPrevVisible(visible);
    if (!visible && actionsOpen) {
      setActionsOpen(false);
    }
  }

  if (anySheetOpen !== prevAnySheetOpen) {
    setPrevAnySheetOpen(anySheetOpen);
    if (anySheetOpen && actionsOpen) {
      setActionsOpen(false);
    }
  }

  const closeActions = useCallback((returnFocus = true) => {
    setActionsOpen(false);
    if (!returnFocus || !visibleRef.current || anySheetOpenRef.current) return;
    const button = actionsButtonRef.current;
    if (!button?.isConnected) return;
    const active = document.activeElement;
    if (
      active === null ||
      active === document.body ||
      active === button ||
      actionsMenuRef.current?.contains(active)
    ) {
      button.focus({ preventScroll: true });
    }
  }, []);

  useEffect(() => {
    if (!actionsOpen) return;

    function handlePointerDown(event: PointerEvent) {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (
        !actionsMenuRef.current?.contains(target) &&
        !actionsButtonRef.current?.contains(target)
      ) {
        closeActions(false);
      }
    }

    function handleKeyDown(event: globalThis.KeyboardEvent) {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      closeActions();
    }

    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [actionsOpen, closeActions]);

  function handleActionsKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    handleRovingListKeyDown(event, actionsMenuRef.current, {
      stopPropagation: true,
    });
  }

  const chromeBtnClass = "reader-chrome-btn touch-manipulation select-none";
  const author = bookAuthor.trim();

  function renderToolbarButton({
    title,
    ariaLabel,
    srLabel,
    expanded,
    hasPopup,
    pressed,
    disabled,
    busy,
    dataBookmarked,
    className,
    onClick,
    children,
  }: {
    title: string;
    ariaLabel?: string;
    srLabel?: string;
    expanded?: boolean;
    hasPopup?: "dialog";
    pressed?: boolean;
    disabled?: boolean;
    busy?: boolean;
    dataBookmarked?: boolean;
    className?: string;
    onClick: () => void;
    children: ReactNode;
  }) {
    return (
      <button
        type="button"
        title={title}
        aria-label={ariaLabel}
        aria-expanded={expanded}
        aria-haspopup={hasPopup}
        aria-pressed={pressed}
        disabled={disabled}
        aria-busy={busy || undefined}
        data-bookmarked={dataBookmarked ? "true" : undefined}
        className={cn(chromeBtnClass, className)}
        onClick={(event) => {
          if (hasPopup) event.currentTarget.focus({ preventScroll: true });
          onClick();
        }}
      >
        {children}
        {srLabel && <span className="sr-only">{srLabel}</span>}
      </button>
    );
  }

  return (
    <header
      id="reader-toolbar"
      data-reader-interactive="true"
      aria-hidden={!visible || undefined}
      inert={!visible || undefined}
      className={`reader-chrome reader-chrome-surface pointer-events-none select-none border-b absolute inset-x-0 top-0 z-50 transition-[transform,opacity] duration-[var(--duration-base)] ease-[var(--ease-out)] ${
        visible
          ? "translate-y-0 opacity-100"
          : "-translate-y-[calc(100%+env(safe-area-inset-top,0px))] opacity-0"
      }`}
      style={{
        ...getReaderChromeThemeVars(uiScheme),
        paddingTop: headerSafeAreaPaddingTop,
      } as React.CSSProperties}
    >
      <div
        className={cn(
          "mx-auto flex h-[calc(var(--reader-toolbar-height)-1px)] max-w-6xl items-center pl-[max(0.25rem,env(safe-area-inset-left,0px))] pr-[max(0.25rem,env(safe-area-inset-right,0px))] sm:pl-[max(1.5rem,env(safe-area-inset-left,0px))] sm:pr-[max(1.5rem,env(safe-area-inset-right,0px))]",
          visible ? "pointer-events-auto" : "pointer-events-none"
        )}
      >
        <div className="flex min-w-0 flex-1 items-center gap-1 pr-1 sm:gap-2 sm:pr-4">
          <button
            type="button"
            onClick={onBack}
            title={t('返回书库')}
            aria-label={t('返回书库')}
            className="reader-chrome-icon reader-toolbar-edge touch-manipulation select-none"
          >
            <ArrowLeft className="size-4" strokeWidth={1.5} aria-hidden="true" />
          </button>
          <div className="flex min-w-0 items-baseline gap-2">
            <h1
              className="reader-toolbar-title min-w-0 truncate text-sm leading-5 font-medium"
              title={bookTitle || undefined}
            >
              {bookTitle || t('阅读中')}
            </h1>
            {author && (
              <span className="reader-toolbar-author hidden max-w-[10rem] shrink-0 truncate text-xs leading-4 xl:inline">
                · {author}
              </span>
            )}
          </div>
        </div>

        <div className="relative flex shrink-0 items-center gap-0.5 sm:gap-1">
          {onOpenSearch && (
            <button
              type="button"
              title={t('书内搜索 (Ctrl/⌘+F)')}
              aria-label={t('书内搜索')}
              aria-expanded={searchOpen}
              aria-haspopup="dialog"
              className="reader-chrome-icon reader-toolbar-edge hidden touch-manipulation select-none sm:flex"
              onClick={(event) => {
                event.currentTarget.focus({ preventScroll: true });
                onOpenSearch();
              }}
            >
              <Search className="size-4" strokeWidth={1.5} aria-hidden="true" />
            </button>
          )}
          {renderToolbarButton({
            title: t('目录'),
            ariaLabel: t('目录'),
            expanded: tocOpen,
            hasPopup: "dialog",
            className: "reader-toolbar-toc",
            onClick: () => onTocOpenChange(!tocOpen),
            children: <List className="size-4" strokeWidth={1.5} aria-hidden="true" />,
          })}
          <div
            data-reader-toolbar-actions="desktop"
            className="hidden items-center gap-0.5 lg:flex"
          >
            {showBookmarks && (
              <>
                <span aria-hidden="true" className="reader-toolbar-divider" />
                {renderToolbarButton({
                  title: t('书签'),
                  srLabel: t('书签'),
                  expanded: bookmarksOpen,
                  hasPopup: "dialog",
                  className: "relative",
                  onClick: () => onBookmarksOpenChange(!bookmarksOpen),
                  children: (
                    <>
                      <BookmarkIcon className="size-4" strokeWidth={1.5} aria-hidden="true" />
                      {bookmarkCount > 0 && (
                        <span
                          aria-hidden="true"
                          data-bookmark-count={bookmarkCount}
                          className="reader-bookmark-count pointer-events-none absolute right-0 top-0 flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[10px] leading-none tabular-nums"
                        >
                          {bookmarkCount > 99 ? "99+" : bookmarkCount}
                        </span>
                      )}
                    </>
                  ),
                })}
                {renderToolbarButton({
                  title: canCreateBookmark ? t('添加当前位置为书签') : t('当前位置尚未就绪'),
                  srLabel: isSavingBookmark ? t('添加中...') : t('添加书签'),
                  disabled: !canCreateBookmark || isSavingBookmark,
                  busy: isSavingBookmark,
                  dataBookmarked: isCurrentBookmarked,
                  onClick: onCreateBookmark,
                  children: isSavingBookmark ? (
                    <Loader2 className="size-4 animate-spin motion-reduce:animate-none" strokeWidth={1.5} aria-hidden="true" />
                  ) : isCurrentBookmarked ? (
                    <BookmarkCheck
                      className="size-4"
                      strokeWidth={1.75}
                      aria-hidden="true"
                      style={{ color: "var(--reader-chrome-accent)" }}
                    />
                  ) : (
                    <BookmarkPlus
                      className="size-4"
                      strokeWidth={1.5}
                      aria-hidden="true"
                    />
                  ),
                })}
              </>
            )}

            {ttsControls && (
              <>
                <span aria-hidden="true" className="reader-toolbar-divider" />
                {ttsControls}
              </>
            )}
          </div>
          {renderToolbarButton({
            title: t('字号与排版'),
            ariaLabel: t('字号与排版'),
            expanded: themeSettingsOpen,
            hasPopup: "dialog",
            className: "reader-toolbar-aa",
            onClick: () => onThemeSettingsOpenChange(!themeSettingsOpen),
            children: <span className="font-sans text-[13px] font-semibold leading-none tracking-tight" aria-hidden="true">Aa</span>,
          })}
          <div>
            <button
              ref={actionsButtonRef}
              aria-expanded={actionsOpen}
              aria-haspopup="dialog"
              aria-label={t('更多阅读操作')}
              aria-controls={actionsOpen ? actionsMenuId : undefined}
              className="reader-chrome-icon reader-toolbar-edge touch-manipulation select-none"
              onPointerEnter={preloadToolbarMenu}
              onFocus={preloadToolbarMenu}
              onClick={() => setActionsOpen((open) => !open)}
              title={t('更多阅读操作')}
              type="button"
            >
              <MoreHorizontal className="size-4" strokeWidth={1.5} aria-hidden="true" />
            </button>
            <div
              ref={actionsMenuRef}
              id={actionsMenuId}
              aria-hidden={!actionsOpen}
              inert={!actionsOpen || undefined}
              aria-label={t('阅读操作')}
              className={cn(
                "reader-toolbar-menu absolute right-0 top-[calc(100%+0.5rem)] z-[60] max-h-[calc(100dvh-var(--reader-toolbar-height)-env(safe-area-inset-top,0px)-1rem)] w-52 max-w-[calc(100vw-2rem-env(safe-area-inset-left,0px)-env(safe-area-inset-right,0px))] overflow-y-auto overscroll-contain p-1 text-sm transition-[opacity,transform] duration-[var(--duration-fast)] ease-[var(--ease-out)] scrollbar-none",
                actionsOpen
                  ? "visible translate-y-0 opacity-100"
                  : "pointer-events-none invisible -translate-y-1 opacity-0"
              )}
              data-reader-interactive="true"
              onClickCapture={(event) => {
                if (event.target instanceof Element && event.target.closest("button")) {
                  actionsButtonRef.current?.focus({ preventScroll: true });
                }
              }}
              onKeyDown={handleActionsKeyDown}
              role="dialog"
            >
              {actionsOpen && (
                <ReaderToolbarMenu
                  menuRef={actionsMenuRef}
                  showBookmarks={showBookmarks}
                  canCreateBookmark={canCreateBookmark}
                  isSavingBookmark={isSavingBookmark}
                  isCurrentBookmarked={isCurrentBookmarked}
                  onBookmarksOpenChange={onBookmarksOpenChange}
                  onCreateBookmark={onCreateBookmark}
                  mobileTtsControls={mobileTtsControls}
                  isFullscreenSupported={isFullscreenSupported}
                  isFullscreen={isFullscreen}
                  onToggleFullscreen={onToggleFullscreen}
                  onOpenShortcuts={onOpenShortcuts}
                  onOpenHistory={onOpenHistory}
                  onOpenSearch={onOpenSearch}
                  onCloseActions={closeActions}
                />
              )}
            </div>
          </div>
        </div>
      </div>
    </header>
  );
});
