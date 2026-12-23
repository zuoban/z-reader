import type { MouseEvent, RefObject } from "react";
import { lazyComponent } from '@/lib/lazy-component';
import { ChevronLeft, ChevronRight } from "lucide-react";
import { ReaderResumePrompt } from "@/components/reader/ReaderResumePrompt";
import { ReaderLoadingOverlay } from "@/components/reader/ReaderStateViews";
import type { useReaderImageZoom } from "@/hooks/useReaderImageZoom";
import type { ThemeColors } from "@/hooks/useReaderTheme";
import { getReaderChromeThemeVars } from "@/lib/reader-ui";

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

function hasTextSelection(target: Element): boolean {
  const root = target.getRootNode();
  const selection =
    root instanceof ShadowRoot && "getSelection" in root
      ? (root as unknown as { getSelection(): Selection | null }).getSelection()
      : window.getSelection();
  return (selection?.toString().length ?? 0) > 0;
}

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
  imageZoom: ReturnType<typeof useReaderImageZoom>;
  shortcutsOpen: boolean;
  onShortcutsOpenChange: (open: boolean) => void;
  overlayContainer: HTMLDivElement | null;
  isFullscreenSupported: boolean;
  showBookmarksShortcut?: boolean;
  flow?: "paginated" | "scrolled";
  onPrev?: () => void;
  onNext?: () => void;
  chromeVisible?: boolean;
  onToggleChrome?: () => void;
  onRevealChrome?: () => void;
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
  onPrev,
  onNext,
  chromeVisible = true,
  onToggleChrome,
  onRevealChrome,
}: ReaderViewportProps) {
  const showDesktopEdgeNav =
    !loading && !isTouchReader && flow === "paginated" && Boolean(onPrev) && Boolean(onNext);
  const edgeNavThemeVars = getReaderChromeThemeVars(uiScheme);

  function handleSurfaceClick(event: MouseEvent<HTMLDivElement>) {
    if (!onToggleChrome || loading || event.defaultPrevented) return;
    if (imageZoom.zoomedImage) return;
    const target = event.nativeEvent.composedPath()[0];
    if (!(target instanceof Element)) return;
    if (target.closest(CHROME_TAP_IGNORE_SELECTOR) || hasTextSelection(target)) return;

    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = (event.clientX - rect.left) / rect.width;
    if (ratio < CHROME_TAP_CENTER_START || ratio > CHROME_TAP_CENTER_END) return;
    onToggleChrome();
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
          className="reader-page-frame h-full w-full overflow-hidden"
          style={{ background: "transparent" }}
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
                aria-label="上一页"
                title="上一页 (←)"
                className="reader-edge-nav-btn"
              >
                <ChevronLeft className="size-5" strokeWidth={1.6} aria-hidden="true" />
              </button>
            </div>
            <div className="reader-edge-nav-zone right-0 hidden lg:flex">
              <button
                type="button"
                data-reader-interactive="true"
                onClick={onNext}
                aria-label="下一页"
                title="下一页 (→)"
                className="reader-edge-nav-btn"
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
          imageZoom={imageZoom.imageZoom}
          imageInteracting={imageZoom.imageInteracting}
          surfaceRef={imageZoom.imageZoomSurfaceRef}
          onClose={imageZoom.handleImageClose}
          onZoomIn={imageZoom.handleImageZoomIn}
          onZoomOut={imageZoom.handleImageZoomOut}
          onResetZoom={imageZoom.handleImageZoomReset}
          onSurfaceClick={imageZoom.handleImageSurfaceClick}
          onDoubleClick={imageZoom.handleImageDoubleClick}
          onPointerDown={imageZoom.handleImagePointerDown}
          onPointerMove={imageZoom.handleImagePointerMove}
          onPointerEnd={imageZoom.handleImagePointerEnd}
          onWheelZoom={imageZoom.handleImageWheelZoom}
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
