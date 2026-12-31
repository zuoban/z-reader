import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { lazyComponent } from '@/lib/lazy-component';
import { useLocation, useParams } from "react-router";
import { useAppNavigation } from "@/lib/navigation";
import { toast } from "@/lib/toast";
import { useAuth } from "@/hooks/useAuth";
import { useAuthRetry } from "@/hooks/useAuthRetry";
import { useProgress } from "@/hooks/useProgress";
import { useReadingStats } from "@/hooks/useReadingStats";
import { getOfflineBook } from "@/lib/offline-books-index";
import { isConstrainedNetwork } from "@/lib/api";
import { useReaderThemeState } from "@/hooks/useReaderThemeState";
import { useReaderControls } from "@/hooks/useReaderControls";
import { useReaderChrome } from "@/hooks/useReaderChrome";
import { useReaderHistory } from "@/hooks/useReaderHistory";
import { useReaderBookmarks } from "@/hooks/useReaderBookmarks";
import { bookmarkJumpTarget } from "@/lib/reader-annotations";
import { useReaderImagePreview } from "@/hooks/useReaderImagePreview";
import { useReaderSheets } from "@/hooks/useReaderSheets";
import { useReaderTTSBridge } from "@/hooks/useReaderTTSBridge";
import { useServerReader } from "@/hooks/useServerReader";
import {
  ReaderStatusBar,
  type ReaderStatusQuickAction,
} from "@/components/reader/ReaderStatusBar";
import { ReaderAuthLoading } from "@/components/reader/ReaderStateViews";
import { ReaderErrorState } from "@/components/reader/ReaderErrorState";
import { ReaderJumpBackPill } from "@/components/reader/ReaderJumpBackPill";
import { ReaderToolbar } from "@/components/reader/ReaderToolbar";
import { ReaderTTSControlTrigger } from "@/components/reader/ReaderTTSControlTrigger";
import { ReaderViewport } from "@/components/reader/ReaderViewport";
import "../../styles/app-surfaces.css";
import "../../styles/reader.css";
import { t } from '@/locales';
import type { Bookmark } from "@/lib/api";
import type { ReaderPosition } from "@/hooks/useReaderHistory";
import { isAbortLikeError } from "@/lib/config";
import { PRESET_STYLES, type ReaderThemePreset } from "@/lib/reader-theme-presets";
import { ensureReaderFontPack } from "@/lib/reader-font-packs";
import { getReaderPanelThemeVars } from "@/lib/reader-ui";
import type { ReaderViewHandle } from "@/lib/types";

const PRESET_CYCLE: ReadonlyArray<{ key: ReaderThemePreset; label: string }> = [
  { key: "light", label: t('净白纸面') },
  { key: "sepia", label: t('旧书纸面') },
  { key: "green", label: t('苔纸纸面') },
  { key: "dark", label: t('夜读纸面') },
];

const ReaderTTSMiniPlayer = lazyComponent(
  () =>
    import("@/components/reader/ReaderTTSMiniPlayer").then(
      (module) => module.ReaderTTSMiniPlayer,
    ),
);

const ReaderSelectionActions = lazyComponent(
  () => import("@/components/reader/ReaderSelectionActions").then(
    (module) => module.ReaderSelectionActions,
  ),
);

const ReaderBookmarksSheet = lazyComponent(
  () =>
    import("@/components/reader/ReaderBookmarksSheet").then(
      (module) => module.ReaderBookmarksSheet,
    ),
);

const ReaderHistorySheet = lazyComponent(() =>
  import("@/components/reader/ReaderHistorySheet").then(module => module.ReaderHistorySheet),
);
const ReaderConflictSheet = lazyComponent(() =>
  import("@/components/reader/ReaderConflictSheet").then(module => module.ReaderConflictSheet),
);

const ReaderTTSRuntime = lazyComponent(
  () =>
    import("@/components/reader/ReaderTTSRuntime").then(
      (module) => module.ReaderTTSRuntime,
    ),
);

const ReaderSearchSheet = lazyComponent(
  () =>
    import("@/components/reader/ReaderSearchSheet").then(
      (module) => module.ReaderSearchSheet,
    ),
);

const ReaderTOCSheet = lazyComponent(
  () =>
    import("@/components/reader/ReaderTOCSheet").then(
      (module) => module.ReaderTOCSheet,
    ),
);

const ThemeSettings = lazyComponent(
  () =>
    import("@/components/ThemeSettings").then(
      (module) => module.ThemeSettings,
    ),
);

const CHROME_HINT_KEY = "z-reader-chrome-hint";

function markChromeHintSeen() {
  try {
    window.localStorage.setItem(CHROME_HINT_KEY, "seen");
  } catch {
    // The hint is optional.
  }
}

const HEADER_SAFE_AREA_PADDING_TOP = "env(safe-area-inset-top, 0px)";
const READER_CONTENT_INSET_TOP =
  "calc(env(safe-area-inset-top, 0px) + var(--reader-toolbar-height))";
const STATUS_BAR_RESERVED_SPACE =
  "var(--reader-frame-bottom-space, var(--status-bar-reserved))";
const STATUS_BAR_SAFE_AREA_PADDING_BOTTOM = "env(safe-area-inset-bottom, 0px)";

export default function ReadPage() {
  const { id } = useParams<{ id: string }>();
  return id ? <Reader key={id} bookId={id} /> : null;
}

function Reader({ bookId }: { bookId: string }) {
  const router = useAppNavigation();
  const location = useLocation();
  const fromShelf = location.state?.fromShelf === true;
  const searchLocator = location.state?.searchLocator;
  const [initialSearchLocator] = useState(() =>
    typeof searchLocator === "string" ? searchLocator : undefined,
  );
  const {
    isLoading: authLoading,
    isAuthenticated,
    isOffline,
    ttsProvider,
    checkAuth,
  } = useAuth();
  const { isRetryingAuth, handleRetryConnection } = useAuthRetry(checkAuth);
  const hasCopy = isOffline && Boolean(getOfflineBook(bookId));
  const {
    progress,
    isLoading: progressLoading,
    emptyProgressConfirmed,
    syncStatus,
    conflict,
    resolveConflict,
    updateProgress,
    saveNow,
  } = useProgress({ bookId, remoteSyncEnabled: isAuthenticated });
  const { theme, setTheme, uiScheme } = useReaderThemeState({
    loadFontPack: false,
  });

  const [overlayContainer, setOverlayContainer] = useState<HTMLDivElement | null>(
    null,
  );
  const pageRef = useRef<HTMLDivElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<ReaderViewHandle | null>(null);
  const cleanupReaderRef = useRef<() => void>(() => {});
  const captureJumpBackRef = useRef<(origin: ReaderPosition) => void>(() => {});

  const handlePageRef = useCallback((node: HTMLDivElement | null) => {
    pageRef.current = node;
    setOverlayContainer(node);
  }, []);

  const [listeningViewOpen, setListeningViewOpen] = useState(false);
  const sheets = useReaderSheets();
  const chrome = useReaderChrome();
  const { closeAll: closeAllSheets } = sheets;
  const handleListeningViewChange = useCallback(
    (open: boolean) => {
      if (open) {
        closeAllSheets();
      }
      setListeningViewOpen(open);
    },
    [closeAllSheets],
  );
  const tts = useReaderTTSBridge({
    hideHeader: chrome.hideHeader,
    ttsOpen: listeningViewOpen,
    onTtsOpenChange: handleListeningViewChange,
  });

  useEffect(() => {
    if (!isOffline || isRetryingAuth) return;
    const handleOnline = () => {
      void checkAuth();
    };
    window.addEventListener("online", handleOnline);
    return () => window.removeEventListener("online", handleOnline);
  }, [checkAuth, isOffline, isRetryingAuth]);

  useEffect(() => {
    if (!authLoading && !isAuthenticated && !isOffline) {
      router.push("/login");
    }
  }, [authLoading, isAuthenticated, isOffline, router]);

  const handlePrev = useCallback(() => {
    void viewRef.current?.prev?.();
  }, []);

  const handleNext = useCallback(() => {
    void viewRef.current?.next?.();
  }, []);

  const imageZoom = useReaderImagePreview(pageRef);

  const handleBack = useCallback(() => {
    saveNow();
    cleanupReaderRef.current();

    if (document.fullscreenElement === pageRef.current) {
      void document.exitFullscreen()?.catch(() => {});
    }

    if (fromShelf) router.back();
    else router.replace("/shelf");
  }, [fromShelf, saveNow, router]);

  const [hudMessage, setHudMessage] = useState<string | null>(null);
  const hudTimerRef = useRef<number | null>(null);
  const createBookmarkRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      if (hudTimerRef.current !== null) {
        window.clearTimeout(hudTimerRef.current);
      }
    };
  }, []);

  const showReaderHud = useCallback((message: string, duration = 1100) => {
    setHudMessage(message);
    if (hudTimerRef.current !== null) {
      window.clearTimeout(hudTimerRef.current);
    }
    hudTimerRef.current = window.setTimeout(() => {
      setHudMessage(null);
      hudTimerRef.current = null;
    }, duration);
  }, []);

  const { toggleHeader } = chrome;
  const handleToggleChrome = useCallback(() => {
    markChromeHintSeen();
    toggleHeader();
  }, [toggleHeader]);

  const handleCyclePreset = useCallback(() => {
    const currentIdx = PRESET_CYCLE.findIndex((item) => item.key === theme.preset);
    const next = PRESET_CYCLE[(currentIdx + 1) % PRESET_CYCLE.length];
    setTheme({ preset: next.key });
    showReaderHud(next.label);
  }, [setTheme, showReaderHud, theme.preset]);

  const handleStepFontSize = useCallback(
    (delta: -1 | 1) => {
      const nextSize = Math.min(32, Math.max(12, theme.fontSize + delta));
      if (nextSize !== theme.fontSize) {
        setTheme({ fontSize: nextSize });
      }
      showReaderHud(t('字号 {0}px', nextSize));
    },
    [setTheme, showReaderHud, theme.fontSize],
  );

  const controls = useReaderControls({
    pageRef,
    onPrev: handlePrev,
    onNext: handleNext,
    onBack: handleBack,
    overlayOpen: sheets.hasSheetOpen || listeningViewOpen,
    shortcutsOpen: sheets.shortcutsOpen,
    onToggleShortcuts: sheets.handleToggleShortcuts,
    onCloseShortcuts: sheets.handleCloseShortcuts,
    onOpenSearch: isAuthenticated ? () => {
      if (!reader.loading && !reader.isComic) sheets.openSearch();
    } : undefined,
    onOpenTOC: () => sheets.setTocOpen(true),
    onOpenBookmarks: isAuthenticated ? () => sheets.setBookmarksOpen(true) : undefined,
    onCreateBookmark: isAuthenticated ? () => createBookmarkRef.current?.() : undefined,
    onOpenThemeSettings: () => sheets.setThemeSettingsOpen(true),
    onCyclePreset: handleCyclePreset,
    onStepFontSize: handleStepFontSize,
    onToggleChrome: () => {
      markChromeHintSeen();
      chrome.toggleHeader();
      showReaderHud(chrome.isHeaderVisible ? t('沉浸模式 · 按 H 恢复') : t('已显示操作栏'));
    },
  });

  const handleInternalJump = useCallback((origin: ReaderPosition) => {
    captureJumpBackRef.current(origin);
  }, []);

  const reader = useServerReader({
    bookId,
    containerRef,
    viewRef,
    isAuthenticated: isAuthenticated || hasCopy,
    offline: isOffline,
    initialLocator: initialSearchLocator,
    progressLoading,
    emptyProgressConfirmed,
    progress,
    theme,
    updateProgress,
    bindReaderDocument: controls.bindReaderDocument,
    onImageOpen: imageZoom.handleImageOpen,
    onInternalJump: handleInternalJump,
  });

  const openSearch = isAuthenticated && !reader.loading && !reader.isComic
    ? sheets.openSearch : undefined;
  const shouldLoadFontPack =
    isAuthenticated &&
    !isOffline &&
    !reader.error &&
    (reader.renderMode === "reflow" || reader.pdfTextMode || sheets.themeSettingsOpen);
  useEffect(() => {
    if (shouldLoadFontPack) {
      void ensureReaderFontPack(theme.fontFamily);
    }
  }, [shouldLoadFontPack, theme.fontFamily]);

  const showTTS = isAuthenticated && ttsProvider !== "disabled" && reader.isTtsSupported;
  const sawHiddenHeaderRef = useRef(false);

  useEffect(() => {
    if (!chrome.isHeaderVisible) {
      sawHiddenHeaderRef.current = true;
      return;
    }
    if (
      !sawHiddenHeaderRef.current ||
      isOffline ||
      reader.loading ||
      isConstrainedNetwork() ||
      !showTTS
    ) {
      return;
    }
    void import("@/components/reader/ReaderTTSRuntime").catch(() => {});
    void import("@/hooks/reader/ttsSentences").catch(() => {});
  }, [chrome.isHeaderVisible, isOffline, reader.loading, showTTS]);

  useEffect(() => {
    if (
      isOffline ||
      reader.loading ||
      isConstrainedNetwork() ||
      sheets.hasSheetOpen ||
      tts.ttsRequested
    ) {
      return;
    }
    const prefetch = () => {
      void import("@/components/reader/ReaderTOCSheet").catch(() => {});
      void import("@/components/reader/ReaderBookmarksSheet").catch(() => {});
      if (openSearch) void import("@/components/reader/ReaderSearchSheet").catch(() => {});
      void import("@/components/ThemeSettings").catch(() => {});
    };
    let idleId: number | null = null;
    const timer = window.setTimeout(() => {
      if (typeof window.requestIdleCallback === "function") {
        idleId = window.requestIdleCallback(prefetch, { timeout: 1500 });
      } else {
        prefetch();
      }
    }, 800);
    return () => {
      window.clearTimeout(timer);
      if (idleId !== null && typeof window.cancelIdleCallback === "function") {
        window.cancelIdleCallback(idleId);
      }
    };
  }, [
    isOffline,
    openSearch,
    reader.loading,
    sheets.hasSheetOpen,
    tts.ttsRequested,
  ]);

  const {
    bookmarks,
    isSavingBookmark,
    handleCreateBookmark,
    handleCreateAnnotation,
    handleDeleteBookmark,
    handleUpdateBookmarkNote,
  } = useReaderBookmarks({
    bookId,
    isAuthenticated,
    deferLoad: reader.loading && !sheets.bookmarksOpen,
    currentCFI: reader.currentCFI,
    percentage: reader.percentage,
    currentChapter: reader.currentChapter,
    viewRef,
  });

  const { goToFraction, currentCFI, percentage } = reader;
  const {
    capture: captureJumpBackLocation, previous: jumpBackLocation,
    pop: popHistory, dismiss: handleDismissJumpBack, entries, temporary, clear,
  } = useReaderHistory(bookId, {
    cfi: reader.loading || reader.error || progressLoading ? "" : currentCFI,
    percentage,
    chapter: reader.currentChapter,
  });

  useEffect(() => {
    captureJumpBackRef.current = captureJumpBackLocation;
  }, [captureJumpBackLocation]);

  const { jumpToTTSLocation, ttsState } = tts;
  const { goToAdjacentChapter } = reader;

  const handleSheetJump = useCallback(async (target: string, signal: AbortSignal) => {
    const goToTarget = viewRef.current?.goTo;
    if (!goToTarget) throw new Error(t('阅读器尚未就绪'));
    await goToTarget(target, signal);
    if (signal.aborted) return;
    const nextCfi = viewRef.current?.lastLocation?.cfi;
    if (nextCfi && nextCfi !== currentCFI) {
      captureJumpBackLocation();
    }
    if (nextCfi && (listeningViewOpen || ttsState === "playing")) {
      void jumpToTTSLocation(nextCfi, { autoPlay: ttsState === "playing" });
    }
  }, [captureJumpBackLocation, currentCFI, jumpToTTSLocation, listeningViewOpen, ttsState]);

  const handleJumpToLocation = useCallback((target: string) => {
    void handleSheetJump(target, new AbortController().signal).catch((error) => {
      if (!isAbortLikeError(error)) toast.error(t('章节跳转失败，请重试'));
    });
  }, [handleSheetJump]);

  const handleJumpToBookmark = useCallback(
    (bookmark: Bookmark, signal: AbortSignal) => handleSheetJump(bookmarkJumpTarget(bookmark), signal),
    [handleSheetJump],
  );

  const handleGoToFraction = useCallback(
    (fraction: number) => {
      void goToFraction(fraction)?.then(() => {
        const nextCfi = viewRef.current?.lastLocation?.cfi;
        if (nextCfi && nextCfi !== currentCFI) captureJumpBackLocation();
        if (nextCfi && (listeningViewOpen || ttsState === "playing")) {
          void jumpToTTSLocation(nextCfi, { autoPlay: ttsState === "playing" });
        }
      }).catch((error) => {
        if (!isAbortLikeError(error)) toast.error(t('章节跳转失败，请重试'));
      });
    },
    [captureJumpBackLocation, currentCFI, goToFraction, jumpToTTSLocation, listeningViewOpen, ttsState],
  );

  const handleReturnToPreviousLocation = useCallback(() => {
    if (!jumpBackLocation) return;
    void viewRef.current?.goTo?.(jumpBackLocation.cfi, new AbortController().signal)
      ?.then(() => popHistory(jumpBackLocation))
      .catch((error) => {
        if (!isAbortLikeError(error)) toast.error(t('无法返回原位，请重试'));
      });
  }, [jumpBackLocation, popHistory]);

  const handleListeningAdjacentChapter = useCallback(
    async (delta: -1 | 1) => {
      try {
        const nextCfi = await goToAdjacentChapter(delta);
        if (nextCfi) {
          await jumpToTTSLocation(nextCfi, { autoPlay: ttsState === "playing" });
        }
      } catch (error) {
        if (!isAbortLikeError(error)) toast.error(t('章节跳转失败，请重试'));
      }
    },
    [goToAdjacentChapter, jumpToTTSLocation, ttsState],
  );

  useEffect(() => {
    cleanupReaderRef.current = reader.cleanupReader;
  }, [reader.cleanupReader]);

  useEffect(() => {
    createBookmarkRef.current =
      isAuthenticated && Boolean(reader.currentCFI) && !isSavingBookmark
        ? () => {
            void handleCreateBookmark();
          }
        : null;
  }, [handleCreateBookmark, isAuthenticated, isSavingBookmark, reader.currentCFI]);

  // Explain once how to bring the toolbar back after the reader starts immersive.
  const chromeHidden = !chrome.isHeaderVisible;
  const readerReady = !reader.loading && !reader.error;
  useReadingStats(bookId, readerReady && (isAuthenticated || hasCopy), isAuthenticated);
  const openedListenModeRef = useRef(false);
  useEffect(() => {
    if (!readerReady || !showTTS || openedListenModeRef.current) return;
    const params = new URLSearchParams(location.search);
    if (params.get("mode") !== "listen") return;
    openedListenModeRef.current = true;
    tts.requestTTS();
    params.delete("mode");
    const nextSearch = params.toString();
    router.replace(nextSearch ? `${location.pathname}?${nextSearch}` : location.pathname, {
      fromShelf,
    });
  }, [fromShelf, location.pathname, location.search, readerReady, router, showTTS, tts]);
  const openedResult = useRef(false);
  useEffect(() => {
    if (!readerReady || typeof searchLocator !== 'string') return;
    if (searchLocator === initialSearchLocator) {
      if (openedResult.current) return;
      openedResult.current = true;
      router.replace(location.pathname, { fromShelf });
      return;
    }
    if (progressLoading || openedResult.current) return;
    openedResult.current = true;
    handleJumpToLocation(searchLocator);
    router.replace(location.pathname, { fromShelf });
  }, [
    readerReady,
    progressLoading,
    searchLocator,
    initialSearchLocator,
    handleJumpToLocation,
    router,
    location.pathname,
    fromShelf,
  ]);
  useEffect(() => {
    if (!chromeHidden || !readerReady) return;
    const timer = window.setTimeout(() => {
      try {
        if (window.localStorage.getItem(CHROME_HINT_KEY)) return;
      } catch {
        return;
      }
      markChromeHintSeen();
      showReaderHud(t('点击页面中部可显示操作栏'), 3200);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [chromeHidden, readerReady, showReaderHud]);

  const { syncChromeState } = chrome;
  const keepHeaderVisible = sheets.hasSheetOpen && !listeningViewOpen;
  useEffect(() => {
    syncChromeState({
      loading: reader.loading,
      tocOpen: sheets.tocOpen,
      keepHeaderVisible,
      currentChapter: reader.currentChapter,
      currentChapterHref: reader.currentChapterHref,
    });
  }, [
    keepHeaderVisible,
    reader.currentChapter,
    reader.currentChapterHref,
    reader.loading,
    sheets.tocOpen,
    syncChromeState,
  ]);

  const { setHistoryOpen, setConflictOpen } = sheets;
  const { scrollToCurrentChapter } = chrome;
  const handleOpenHistory = useCallback(() => setHistoryOpen(true), [setHistoryOpen]);
  const handleOpenConflict = useCallback(() => setConflictOpen(true), [setConflictOpen]);
  const handleLocateCurrent = useCallback(
    () => scrollToCurrentChapter("smooth"),
    [scrollToCurrentChapter],
  );

  const ttsLoading = tts.ttsOpen && !tts.runtimeReady;
  const miniPlayerActive = tts.ttsState !== "stopped";
  const showMiniPlayer = showTTS && miniPlayerActive && !sheets.hasSheetOpen && !listeningViewOpen;

  const desktopTtsControls = useMemo(
    () =>
      showTTS ? (
        <ReaderTTSControlTrigger
          slot="desktop-toolbar"
          expanded={tts.ttsOpen}
          state={tts.ttsState}
          isLoading={ttsLoading}
          uiScheme={uiScheme}
          onClick={tts.requestTTS}
        />
      ) : undefined,
    [showTTS, tts.ttsOpen, tts.ttsState, ttsLoading, uiScheme, tts.requestTTS],
  );

  const mobileTtsControls = useMemo(
    () =>
      showTTS ? (
        <ReaderTTSControlTrigger
          slot="mobile-menu"
          expanded={tts.ttsOpen}
          state={tts.ttsState}
          isLoading={ttsLoading}
          uiScheme={uiScheme}
          onClick={tts.requestTTS}
        />
      ) : undefined,
    [showTTS, tts.ttsOpen, tts.ttsState, ttsLoading, uiScheme, tts.requestTTS],
  );

  const statusBarTtsAction = useMemo(
    () =>
      showTTS && !miniPlayerActive ? (
        <ReaderTTSControlTrigger
          slot="status-bar"
          expanded={tts.ttsOpen}
          state={tts.ttsState}
          isLoading={ttsLoading}
          uiScheme={uiScheme}
          onClick={tts.requestTTS}
          onTogglePlayback={tts.toggleTTSPlayback}
        />
      ) : undefined,
    [showTTS, miniPlayerActive, tts.ttsOpen, tts.ttsState, ttsLoading, uiScheme, tts.requestTTS, tts.toggleTTSPlayback],
  );

  const mobileQuickActions = useMemo<ReadonlyArray<ReaderStatusQuickAction>>(() => {
    if (reader.loading || reader.error) return [];
    const actions: ReaderStatusQuickAction[] = [
      {
        id: "toc",
        label: t('目录'),
        ariaLabel: t('快捷目录'),
        icon: "toc",
        active: sheets.tocOpen,
        hasPopup: "dialog",
        onClick: () => sheets.setTocOpen(!sheets.tocOpen),
      },
      {
        id: "typography",
        label: t('排版'),
        ariaLabel: t('快捷排版'),
        icon: "typography",
        active: sheets.themeSettingsOpen,
        hasPopup: "dialog",
        onClick: () => sheets.setThemeSettingsOpen(!sheets.themeSettingsOpen),
      },
    ];
    if (openSearch) {
      actions.push({
        id: "search",
        label: t('搜索'),
        ariaLabel: t('快捷搜索'),
        icon: "search",
        active: sheets.showSearch,
        hasPopup: "dialog",
        onClick: openSearch,
      });
    }
    if (showTTS) {
      actions.push({
        id: "tts",
        label: t('朗读'),
        ariaLabel: t('快捷朗读'),
        icon: "tts",
        active: tts.ttsOpen || tts.ttsState !== "stopped",
        hasPopup: "dialog",
        onIntent: () => {
          if (isOffline || isConstrainedNetwork()) return;
          void import("@/components/reader/ReaderTTSRuntime").catch(() => {});
          void import("@/hooks/reader/ttsSentences").catch(() => {});
        },
        onClick: tts.requestTTS,
      });
    }
    return actions;
  }, [
    isOffline,
    openSearch,
    reader.error,
    reader.loading,
    sheets,
    showTTS,
    tts.requestTTS,
    tts.ttsOpen,
    tts.ttsState,
  ]);
  const mobileQuickDockVisible = mobileQuickActions.length > 0;

  if (authLoading || (!isAuthenticated && !isOffline)) {
    return <ReaderAuthLoading uiScheme={uiScheme} />;
  }

  if (isOffline && !hasCopy) {
    return (
      <ReaderErrorState
        error={t('当前处于离线状态，无法连接服务器加载本书')}
        uiScheme={uiScheme}
        onBack={handleBack}
        onRetry={() => void handleRetryConnection()}
        isRetrying={isRetryingAuth}
      />
    );
  }

  if (reader.error) {
    return (
      <ReaderErrorState
        error={reader.error}
        uiScheme={uiScheme}
        onBack={handleBack}
        onRetry={reader.retry}
        retryLabel={t('重新加载')}
      />
    );
  }

  const isCurrentBookmarked = Boolean(
    reader.currentCFI && bookmarks.some((item) => item.cfi === reader.currentCFI),
  );

  return (
    <div
      id="main-content"
      ref={handlePageRef}
      tabIndex={-1}
      data-mobile-quick-dock-open={
        chrome.isHeaderVisible && mobileQuickDockVisible ? "true" : undefined
      }
      className="fixed inset-0 overflow-hidden overscroll-none"
      style={{
        background: PRESET_STYLES[theme.preset].bg,
      }}
    >
      <div className="relative flex h-full min-h-0 flex-col">
        {showTTS && tts.ttsRequested && (
          <ReaderTTSRuntime
            provider={ttsProvider}
            viewRef={viewRef}
            bookId={bookId}
            bookTitle={reader.bookTitle}
            bookAuthor={reader.bookAuthor}
            bookFormat={reader.bookFormat}
            chapterTitle={reader.currentChapter}
            percentage={reader.percentage}
            currentCFI={reader.currentCFI}
            sectionIndex={reader.sectionIndex}
            sectionCount={reader.sectionCount}
            preset={theme.preset}
            fontFamily={theme.fontFamily}
            fontSize={theme.fontSize}
            lineHeight={theme.lineHeight}
            expanded={tts.ttsOpen}
            onExpandedChange={tts.handleTTSExpandedChange}
            uiScheme={uiScheme}
            overlayContainer={overlayContainer}
            hasParentSheetOpen={sheets.hasSheetOpen}
            isCurrentBookmarked={isCurrentBookmarked}
            canCreateBookmark={isAuthenticated && Boolean(reader.currentCFI)}
            isSavingBookmark={isSavingBookmark}
            onCreateBookmark={handleCreateBookmark}
            onOpenTOC={() => sheets.setTocOpen(true)}
            onOpenThemeSettings={() => sheets.setThemeSettingsOpen(true)}
            onCyclePreset={handleCyclePreset}
            onToggleShortcuts={sheets.handleToggleShortcuts}
            onPrevChapter={() => handleListeningAdjacentChapter(-1)}
            onNextChapter={() => handleListeningAdjacentChapter(1)}
            onSyncSummary={tts.handleSyncSummary}
            actionsRef={tts.actionsRef}
          />
        )}
        <ReaderToolbar
          visible={chrome.isHeaderVisible}
          bookTitle={reader.bookTitle}
          bookAuthor={reader.bookAuthor}
          tocOpen={sheets.tocOpen}
          onTocOpenChange={sheets.setTocOpen}
          bookmarksOpen={sheets.bookmarksOpen}
          onBookmarksOpenChange={sheets.setBookmarksOpen}
          showBookmarks={isAuthenticated}
          bookmarkCount={bookmarks.length}
          isCurrentBookmarked={isCurrentBookmarked}
          canCreateBookmark={isAuthenticated && Boolean(reader.currentCFI)}
          isSavingBookmark={isSavingBookmark}
          onCreateBookmark={handleCreateBookmark}
          onBack={handleBack}
          uiScheme={uiScheme}
          headerSafeAreaPaddingTop={HEADER_SAFE_AREA_PADDING_TOP}
          themeSettingsOpen={sheets.themeSettingsOpen}
          onThemeSettingsOpenChange={sheets.setThemeSettingsOpen}
          isFullscreenSupported={controls.isFullscreenSupported}
          isFullscreen={controls.isFullscreen}
          onToggleFullscreen={controls.toggleFullscreen}
          onOpenShortcuts={sheets.handleOpenShortcuts}
          onOpenHistory={handleOpenHistory}
          searchOpen={sheets.showSearch}
          onOpenSearch={openSearch}
          ttsOpen={tts.ttsOpen}
          ttsControls={desktopTtsControls}
          mobileTtsControls={mobileTtsControls}
        />

        {sheets.tocMounted && (
          <ReaderTOCSheet
            open={sheets.tocOpen}
            onOpenChange={sheets.setTocOpen}
            toc={reader.toc}
            bookTitle={reader.bookTitle}
            bookAuthor={reader.bookAuthor}
            tocListRef={chrome.tocListRef}
            currentChapter={reader.currentChapter}
            currentChapterHref={reader.currentChapterHref}
            uiScheme={uiScheme}
            overlayContainer={overlayContainer}
            onLocateCurrent={handleLocateCurrent}
            onGoTo={handleJumpToLocation}
            percentage={reader.percentage}
            onGoToFraction={handleGoToFraction}
            jumpBackPercentage={jumpBackLocation?.percentage ?? null}
            onReturnToPreviousLocation={
              jumpBackLocation ? handleReturnToPreviousLocation : undefined
            }
          />
        )}

        {isAuthenticated && readerReady && (
          <ReaderSelectionActions
            containerRef={containerRef}
            bookmarks={bookmarks}
            chapter={reader.currentChapter}
            percentage={reader.percentage}
            uiScheme={uiScheme}
            paused={sheets.hasSheetOpen || listeningViewOpen || Boolean(imageZoom.zoomedImage)}
            saving={isSavingBookmark}
            onSave={handleCreateAnnotation}
          />
        )}

        {isAuthenticated && sheets.bookmarksMounted && (
          <ReaderBookmarksSheet
            open={sheets.bookmarksOpen}
            onOpenChange={sheets.setBookmarksOpen}
            bookmarks={bookmarks}
            currentCFI={reader.currentCFI}
            bookTitle={reader.bookTitle}
            bookAuthor={reader.bookAuthor}
            uiScheme={uiScheme}
            overlayContainer={overlayContainer}
            canCreate={Boolean(reader.currentCFI)}
            isSaving={isSavingBookmark}
            onCreate={handleCreateBookmark}
            onGoTo={handleJumpToBookmark}
            onDelete={handleDeleteBookmark}
            onUpdateNote={handleUpdateBookmarkNote}
          />
        )}

        {sheets.historyOpen && (
          <ReaderHistorySheet entries={entries} temporary={temporary} currentCFI={currentCFI}
            onClose={() => sheets.setHistoryOpen(false)} onClear={clear} onGoTo={handleSheetJump}
            uiScheme={uiScheme} overlayContainer={overlayContainer} />
        )}
        {sheets.conflictOpen && conflict && (
          <ReaderConflictSheet conflict={conflict} onResolve={resolveConflict}
            localError={syncStatus === "local-error"} onClose={() => sheets.setConflictOpen(false)}
            uiScheme={uiScheme} overlayContainer={overlayContainer} />
        )}

        {sheets.themeSettingsMounted && (
          <ThemeSettings
            theme={theme}
            setTheme={setTheme}
            uiScheme={uiScheme}
            open={sheets.themeSettingsOpen}
            onOpenChange={sheets.setThemeSettingsOpen}
            overlayContainer={overlayContainer}
          />
        )}

        {sheets.searchMounted && (
          <ReaderSearchSheet
            open={sheets.showSearch}
            onOpenChange={sheets.setSearchOpen}
            bookTitle={reader.bookTitle}
            uiScheme={uiScheme}
            overlayContainer={overlayContainer}
            onSearch={reader.searchBook}
            onClearSearch={reader.clearSearch}
            onSelectResult={handleSheetJump}
          />
        )}

        {hudMessage && (
          <div
            className="pointer-events-none fixed inset-x-0 z-50 flex justify-center px-3"
            style={{
              top: chrome.isHeaderVisible
                ? "calc(env(safe-area-inset-top, 0px) + var(--reader-toolbar-height) + 0.75rem)"
                : "calc(env(safe-area-inset-top, 0px) + 0.75rem)",
            }}
          >
            <div
              role="status"
              aria-live="polite"
              className="reader-jump-back-pill paper-reveal-soft rounded-full px-3.5 py-1.5 text-xs font-medium backdrop-blur-md"
              style={getReaderPanelThemeVars(uiScheme)}
            >
              {hudMessage}
            </div>
          </div>
        )}

        <main className="flex min-h-0 flex-1 flex-col">
          <ReaderViewport
            containerRef={containerRef}
            loading={reader.loading}
            loadingMsg={reader.loadingMsg}
            loadingDetail={reader.loadingDetail}
            readerContentInsetTop={READER_CONTENT_INSET_TOP}
            statusBarReservedSpace={STATUS_BAR_RESERVED_SPACE}
            uiScheme={uiScheme}
            isTouchReader={controls.isTouchReader}
            resumePromptVisible={!listeningViewOpen && tts.resumePromptVisible}
            resumePromptMessage={tts.resumePromptMessage}
            onResumeTTS={tts.resumeTTS}
            imageZoom={imageZoom}
            shortcutsOpen={sheets.shortcutsOpen}
            onShortcutsOpenChange={sheets.setShortcutsOpen}
            overlayContainer={overlayContainer}
            isFullscreenSupported={controls.isFullscreenSupported}
            showBookmarksShortcut={isAuthenticated}
            flow={theme.flow}
            isRtl={reader.dir === "rtl"}
            onPrev={handlePrev}
            onNext={handleNext}
            chromeVisible={chrome.isHeaderVisible}
            onToggleChrome={handleToggleChrome}
            onRevealChrome={chrome.showHeader}
            wasRecentSwipe={controls.wasRecentSwipe}
          />

          {!reader.loading && !reader.error && !sheets.hasSheetOpen && !listeningViewOpen && jumpBackLocation && (
            <ReaderJumpBackPill
              percentage={jumpBackLocation.percentage}
              uiScheme={uiScheme}
              safeAreaPaddingBottom={STATUS_BAR_SAFE_AREA_PADDING_BOTTOM}
              isToolbarVisible={chrome.isHeaderVisible}
              mobileQuickDockVisible={mobileQuickDockVisible}
              stackedAbovePlayer={showMiniPlayer}
              onReturn={handleReturnToPreviousLocation}
              onDismiss={handleDismissJumpBack}
            />
          )}

          {showMiniPlayer && (
            <ReaderTTSMiniPlayer
              state={tts.ttsState}
              isLoading={ttsLoading}
              uiScheme={uiScheme}
              safeAreaPaddingBottom={STATUS_BAR_SAFE_AREA_PADDING_BOTTOM}
              isToolbarVisible={chrome.isHeaderVisible}
              mobileQuickDockVisible={mobileQuickDockVisible}
              onTogglePlayback={tts.toggleTTSPlayback}
              onStop={tts.stopTTS}
              onExpand={tts.requestTTS}
            />
          )}

          <ReaderStatusBar
            percentage={reader.percentage}
            currentChapter={reader.currentChapter}
            currentPageLabel={reader.currentPageLabel}
            safeAreaPaddingBottom={STATUS_BAR_SAFE_AREA_PADDING_BOTTOM}
            uiScheme={uiScheme}
            isToolbarVisible={chrome.isHeaderVisible}
            syncStatus={syncStatus}
            onOpenConflict={conflict ? handleOpenConflict : undefined}
            onToggleToolbar={handleToggleChrome}
            onGoToFraction={!reader.loading && !reader.error ? handleGoToFraction : undefined}
            getChapterAtFraction={reader.getChapterAtFraction}
            compactTrailingAction={statusBarTtsAction}
            mobileQuickActions={mobileQuickActions}
          />
        </main>
      </div>
    </div>
  );
}
