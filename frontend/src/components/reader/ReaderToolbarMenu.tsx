import {
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useSyncExternalStore,
} from "react";
import {
  Bookmark as BookmarkIcon,
  BookmarkCheck,
  BookmarkPlus,
  History,
  Keyboard as KeyboardIcon,
  Loader2,
  Maximize,
  Minimize,
  Search,
} from "lucide-react";

import { t } from "@/locales";

function useMatchMedia(query: string): boolean {
  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
        return () => {};
      }
      const mql = window.matchMedia(query);
      if (typeof mql.addEventListener === "function") {
        mql.addEventListener("change", onStoreChange);
        return () => mql.removeEventListener("change", onStoreChange);
      }
      mql.addListener?.(onStoreChange);
      return () => mql.removeListener?.(onStoreChange);
    },
    [query],
  );
  const getSnapshot = useCallback(
    () =>
      typeof window !== "undefined" && typeof window.matchMedia === "function"
        ? window.matchMedia(query).matches
        : false,
    [query],
  );
  return useSyncExternalStore(subscribe, getSnapshot, () => false);
}

export interface ReaderToolbarMenuProps {
  menuRef: RefObject<HTMLDivElement | null>;
  showBookmarks: boolean;
  canCreateBookmark: boolean;
  isSavingBookmark: boolean;
  isCurrentBookmarked: boolean;
  onBookmarksOpenChange: (open: boolean) => void;
  onCreateBookmark: () => void;
  mobileTtsControls?: ReactNode;
  isFullscreenSupported: boolean;
  isFullscreen: boolean;
  onToggleFullscreen: () => void;
  onOpenShortcuts?: () => void;
  onOpenHistory?: () => void;
  onOpenSearch?: () => void;
  onCloseActions: (returnFocus?: boolean) => void;
}

export function ReaderToolbarMenu({
  menuRef,
  showBookmarks,
  canCreateBookmark,
  isSavingBookmark,
  isCurrentBookmarked,
  onBookmarksOpenChange,
  onCreateBookmark,
  mobileTtsControls,
  isFullscreenSupported,
  isFullscreen,
  onToggleFullscreen,
  onOpenShortcuts,
  onOpenHistory,
  onOpenSearch,
  onCloseActions,
}: ReaderToolbarMenuProps) {
  const isDesktop = useMatchMedia("(min-width: 64rem)");
  const isSm = useMatchMedia("(min-width: 40rem)");

  useEffect(() => {
    menuRef.current
      ?.querySelector<HTMLButtonElement>("button:not(:disabled)")
      ?.focus();
  }, [menuRef, isDesktop, isSm]);

  function renderMenuItem({
    label,
    icon,
    onAction,
    disabled,
    busy,
    pressed,
  }: {
    label: string;
    icon: ReactNode;
    onAction: () => void;
    disabled?: boolean;
    busy?: boolean;
    pressed?: boolean;
  }) {
    return (
      <button
        className="reader-mobile-menu-item touch-manipulation select-none"
        disabled={disabled}
        aria-busy={busy || undefined}
        aria-pressed={pressed}
        onClick={() => {
          onCloseActions(false);
          onAction();
        }}
        type="button"
      >
        {icon}
        <span>{label}</span>
      </button>
    );
  }

  const hasCompactItems =
    (!isSm && Boolean(onOpenSearch)) || showBookmarks || Boolean(mobileTtsControls);
  const hasLowerItems =
    Boolean(onOpenHistory) || isFullscreenSupported || Boolean(onOpenShortcuts);

  return (
    <>
      {!isDesktop && (
        <>
          {!isSm &&
            onOpenSearch &&
            renderMenuItem({
              label: t("书内搜索"),
              icon: <Search className="size-4" strokeWidth={1.5} aria-hidden="true" />,
              onAction: onOpenSearch,
            })}
          {showBookmarks && (
            <>
              {renderMenuItem({
                label: t("书签"),
                icon: <BookmarkIcon className="size-4" strokeWidth={1.5} aria-hidden="true" />,
                onAction: () => onBookmarksOpenChange(true),
              })}
              {renderMenuItem({
                label: isSavingBookmark ? t("添加中...") : t("添加书签"),
                disabled: !canCreateBookmark || isSavingBookmark,
                busy: isSavingBookmark,
                icon: isSavingBookmark ? (
                  <Loader2
                    className="size-4 animate-spin motion-reduce:animate-none"
                    strokeWidth={1.5}
                    aria-hidden="true"
                  />
                ) : isCurrentBookmarked ? (
                  <BookmarkCheck className="size-4" strokeWidth={1.75} aria-hidden="true" />
                ) : (
                  <BookmarkPlus className="size-4" strokeWidth={1.5} aria-hidden="true" />
                ),
                onAction: onCreateBookmark,
              })}
            </>
          )}
          {mobileTtsControls}
          {hasCompactItems && hasLowerItems && (
            <div className="reader-toolbar-menu-divider" role="separator" />
          )}
        </>
      )}
      {onOpenHistory &&
        renderMenuItem({
          label: t("阅读历史"),
          icon: <History className="size-4" strokeWidth={1.5} aria-hidden="true" />,
          onAction: onOpenHistory,
        })}
      {isFullscreenSupported &&
        renderMenuItem({
          label: isFullscreen ? t("退出全屏") : t("全屏"),
          pressed: isFullscreen,
          icon: isFullscreen ? (
            <Minimize className="size-4" strokeWidth={1.5} aria-hidden="true" />
          ) : (
            <Maximize className="size-4" strokeWidth={1.5} aria-hidden="true" />
          ),
          onAction: onToggleFullscreen,
        })}
      {onOpenShortcuts &&
        renderMenuItem({
          label: t("快捷键"),
          icon: <KeyboardIcon className="size-4" strokeWidth={1.5} aria-hidden="true" />,
          onAction: onOpenShortcuts,
        })}
    </>
  );
}
