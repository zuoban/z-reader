import { useRef, type MouseEvent, type PointerEvent, type RefObject } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";

import { ReaderLoadingOverlay } from "@/components/reader/ReaderStateViews";
import { lazyComponent } from "@/lib/lazy-component";
import { getReaderChromeThemeVars } from "@/lib/reader-ui";
import { cn } from "@/lib/utils";
import { t } from "@/locales";
import type { useReaderImagePreview } from "@/hooks/useReaderImagePreview";
import type { ThemeColors } from "@/hooks/useReaderTheme";

/** Elements inside the reading surface that own their own click behavior. */
const CHROME_TAP_IGNORE_SELECTOR = [
  "a",
  "button",
  "input",
  "select",
  "textarea",
  "summary",
  "label",
  "img",
  "svg",
  "video",
  "audio",
  "table",
  "pre",
  '[role="button"]',
  '[role="link"]',
  '[data-reader-interactive="true"]',
].join(", ");

/** Horizontal share of the surface (centered) where a tap toggles the chrome. */
const CHROME_TAP_CENTER_START = 0.25;
const CHROME_TAP_CENTER_END = 0.75;
const SWIPE_CLICK_SUPPRESS_MS = 350;

function hasTextSelection(target: Element): boolean {
  const root = target.getRootNode();
  if (root instanceof ShadowRoot && "getSelection" in root) {
    const shadowSelection = (
      root as unknown as { getSelection(): Selection | null }
    ).getSelection();
    if ((shadowSelection?.toString().length ?? 0) > 0) return true;
  }
  return (window.getSelection()?.toString().length ?? 0) > 0;
}

function hasRecentSwipeTimestamp(element: Element): boolean {
  const host = element.closest<HTMLElement>("[data-reader-last-swipe-at]");
  const raw = host?.dataset.readerLastSwipeAt;
  if (!raw) return false;
  const timestamp = Number(raw);
  if (!Number.isFinite(timestamp)) return false;
  const elapsed = Date.now() - timestamp;
  return elapsed >= 0 && elapsed <= SWIPE_CLICK_SUPPRESS_MS;
}

const ReaderResumePrompt = lazyComponent(
  () =>
    import("@/components/reader/ReaderResumePrompt").then(
      (module) => module.ReaderResumePrompt,
    ),
);

const ReaderShortcutsDialog = lazyComponent(
  () =>
    import("@/components/reader/ReaderShortcutsDialog").then(
      (module) => module.ReaderShortcutsDialog,
    ),
);

const ReaderImageZoomOverlay = lazyComponent(
  () =>
    import("@/components/reader/ReaderImageZoomOverlay").then(
      (module) => module.ReaderImageZoomOverlay,
    ),
);

interface ReaderViewportProps {
  containerRef: RefObject<HTMLDivElement | null>;
  loading: boolean;
  loadingMsg: string;
  loadingDetail: string;
  readerContentInsetTop: string;
  statusBarReservedSpace: string;
  uiScheme: ThemeColors;
  isTouchReader: boolean;
  resumePromptVisible: boolean;
  resumePromptMessage: string;
  onResumeTTS: () => void;
  imageZoom: ReturnType<typeof useReaderImagePreview>;
  shortcutsOpen: boolean;
  onShortcutsOpenChange: (open: boolean) => void;
  overlayContainer: HTMLDivElement | null;
  isFullscreenSupported: boolean;
  showBookmarksShortcut?: boolean;
  flow?: "paginated" | "scrolled";
  isRtl?: boolean;
  onPrev?: () => void;
  onNext?: () => void;
  chromeVisible?: boolean;
  onToggleChrome?: () => void;
  onRevealChrome?: () => void;
  wasRecentSwipe?: () => boolean;
}

export function ReaderViewport({
  containerRef,
  loading,
  loadingMsg,
  loadingDetail,
  readerContentInsetTop,
  statusBarReservedSpace,
  uiScheme,
  isTouchReader,
  resumePromptVisible,
  resumePromptMessage,
  onResumeTTS,
  imageZoom,
  shortcutsOpen,
  onShortcutsOpenChange,
  overlayContainer,
  isFullscreenSupported,
  showBookmarksShortcut = true,
  flow = "paginated",
  isRtl = false,
  onPrev,
  onNext,
  chromeVisible = true,
  onToggleChrome,
  onRevealChrome,
  wasRecentSwipe,
}: ReaderViewportProps) {
  const hadSelectionOnPointerDownRef = useRef(false);
  const showDesktopEdgeNav =
    !loading && !isTouchReader && flow === "paginated" && Boolean(onPrev) && Boolean(onNext);
  const edgeNavThemeVars = getReaderChromeThemeVars(uiScheme);

  function handleSurfacePointerDown(event: PointerEvent<HTMLDivElement>) {
    const target = event.nativeEvent.composedPath()[0];
    hadSelectionOnPointerDownRef.current =
      target instanceof Element
        ? hasTextSelection(target)
        : (window.getSelection()?.toString().length ?? 0) > 0;
  }

  function handleSurfaceClick(event: MouseEvent<HTMLDivElement>) {
    const hadSelectionOnPointerDown = hadSelectionOnPointerDownRef.current;
    hadSelectionOnPointerDownRef.current = false;
    if (loading || event.defaultPrevented || hadSelectionOnPointerDown) return;
    if (imageZoom.zoomedImage) return;
    if (wasRecentSwipe?.() || hasRecentSwipeTimestamp(event.currentTarget)) return;
    const target = event.nativeEvent.composedPath()[0];
    if (!(target instanceof Element)) return;
    if (target.closest(CHROME_TAP_IGNORE_SELECTOR) || hasTextSelection(target)) return;

    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = (event.clientX - rect.left) / rect.width;
    if (ratio < CHROME_TAP_CENTER_START) {
      if (isTouchReader && flow === "paginated") {
        if (isRtl) onNext?.();
        else onPrev?.();
      }
      return;
    }
    if (ratio > CHROME_TAP_CENTER_END) {
      if (isTouchReader && flow === "paginated") {
        if (isRtl) onPrev?.();
        else onNext?.();
      }
      return;
    }
    onToggleChrome?.();
  }

  return (
    <div className="relative min-h-0 flex-1 overflow-hidden">
      {loading && (
        <ReaderLoadingOverlay
          loadingMsg={loadingMsg}
          loadingDetail={loadingDetail}
          readerContentInsetTop={readerContentInsetTop}
          statusBarReservedSpace={statusBarReservedSpace}
          uiScheme={uiScheme}
        />
      )}

      <div
        className="absolute left-[env(safe-area-inset-left,0px)] right-[env(safe-area-inset-right,0px)]"
        style={{
          top: readerContentInsetTop,
          bottom: statusBarReservedSpace,
        }}
      >
        <div
          className={cn(
            "reader-page-frame h-full w-full overflow-hidden",
            isTouchReader && flow === "paginated" && "touch-pan-y",
          )}
          style={{ background: "transparent" }}
          onPointerDown={handleSurfacePointerDown}
          onClick={handleSurfaceClick}
        >
          <div
            ref={containerRef}
            className="reader-page-surface h-full w-full overflow-hidden"
          />
        </div>
        {showDesktopEdgeNav && (
          <div style={edgeNavThemeVars}>
            <div className="reader-edge-nav-zone left-0 hidden lg:flex">
              <button
                type="button"
                data-reader-interactive="true"
                onClick={onPrev}
                aria-label={t('上一页')}
                title={t('上一页 (←)')}
                className="reader-edge-nav-btn touch-manipulation select-none"
              >
                <ChevronLeft className="size-5" strokeWidth={1.6} aria-hidden="true" />
              </button>
            </div>
            <div className="reader-edge-nav-zone right-0 hidden lg:flex">
              <button
                type="button"
                data-reader-interactive="true"
                onClick={onNext}
                aria-label={t('下一页')}
                title={t('下一页 (→)')}
                className="reader-edge-nav-btn touch-manipulation select-none"
              >
                <ChevronRight className="size-5" strokeWidth={1.6} aria-hidden="true" />
              </button>
            </div>
          </div>
        )}
      </div>

      {!chromeVisible && !loading && !isTouchReader && onRevealChrome && (
        <div
          aria-hidden="true"
          data-reader-chrome-hotzone="true"
          className="absolute inset-x-0 top-0 z-30"
          style={{ height: readerContentInsetTop }}
          onPointerMove={(event) => {
            // Layout shifts fire synthetic zero-movement events under a resting cursor.
            if (event.pointerType !== "mouse") return;
            if (event.movementX === 0 && event.movementY === 0) return;
            onRevealChrome();
          }}
        />
      )}

      {isTouchReader && resumePromptVisible && (
        <ReaderResumePrompt
          message={resumePromptMessage}
          uiScheme={uiScheme}
          onResume={onResumeTTS}
        />
      )}

      {imageZoom.zoomedImage && (
        <ReaderImageZoomOverlay
          image={imageZoom.zoomedImage}
          onClose={imageZoom.handleImageClose}
        />
      )}

      {shortcutsOpen && (
        <ReaderShortcutsDialog
          open
          onOpenChange={onShortcutsOpenChange}
          uiScheme={uiScheme}
          overlayContainer={overlayContainer}
          isFullscreenSupported={isFullscreenSupported}
          showBookmarksShortcut={showBookmarksShortcut}
        />
      )}
    </div>
  );
}
