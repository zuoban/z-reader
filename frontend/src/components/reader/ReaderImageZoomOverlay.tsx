import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from 'react';
import { ImageOff, Minus, Plus, X } from 'lucide-react';
import {
  READER_MAX_IMAGE_SCALE,
  READER_MIN_IMAGE_SCALE,
  type ReaderImageZoomState,
} from '@/lib/reader-page';

interface ReaderImageZoomOverlayProps {
  image: { src: string; alt: string };
  imageZoom: ReaderImageZoomState;
  imageInteracting: boolean;
  surfaceRef: RefObject<HTMLDivElement | null>;
  onClose: () => void;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onResetZoom: () => void;
  onSurfaceClick: (event: ReactMouseEvent<HTMLDivElement>) => void;
  onDoubleClick: (event: ReactMouseEvent<HTMLDivElement>) => void;
  onPointerDown: (event: ReactPointerEvent<HTMLDivElement>) => void;
  onPointerMove: (event: ReactPointerEvent<HTMLDivElement>) => void;
  onPointerEnd: (event: ReactPointerEvent<HTMLDivElement>) => void;
  onWheelZoom?: (deltaY: number, clientX: number, clientY: number) => void;
}

export function ReaderImageZoomOverlay({
  image,
  imageZoom,
  imageInteracting,
  surfaceRef,
  onClose,
  onZoomIn,
  onZoomOut,
  onResetZoom,
  onSurfaceClick,
  onDoubleClick,
  onPointerDown,
  onPointerMove,
  onPointerEnd,
  onWheelZoom,
}: ReaderImageZoomOverlayProps) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  useEffect(() => {
    const surface = surfaceRef.current;
    if (!surface || !onWheelZoom) return;
    function handleWheel(event: WheelEvent) {
      event.preventDefault();
      event.stopPropagation();
      onWheelZoom?.(event.deltaY, event.clientX, event.clientY);
    }
    surface.addEventListener('wheel', handleWheel, { passive: false });
    return () => surface.removeEventListener('wheel', handleWheel);
  }, [onWheelZoom, surfaceRef, image.src]);
  const hasLoadError = failedSrc === image.src;
  const isZoomed = imageZoom.scale > READER_MIN_IMAGE_SCALE + 0.01;
  const isMaxZoom = imageZoom.scale >= READER_MAX_IMAGE_SCALE - 0.01;
  const zoomPercent = Math.round(imageZoom.scale * 100);
  const caption = image.alt.trim();

  const surfaceCursor = hasLoadError
    ? 'default'
    : isZoomed
      ? imageInteracting
        ? 'grabbing'
        : 'grab'
      : 'zoom-in';

  function handleDialogKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }

    if (event.key !== 'Tab') return;

    const focusables = Array.from(
      dialogRef.current?.querySelectorAll<HTMLElement>(
        'button:not(:disabled), [href], [tabindex]:not([tabindex="-1"])',
      ) ?? [],
    );
    if (focusables.length === 0) return;

    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;

    if (event.shiftKey) {
      if (!active || active === first || !dialogRef.current?.contains(active)) {
        event.preventDefault();
        last.focus();
      }
      return;
    }

    if (!active || active === last || !dialogRef.current?.contains(active)) {
      event.preventDefault();
      first.focus();
    }
  }

  return (
    <div
      ref={dialogRef}
      aria-modal="true"
      aria-label="图片预览"
      className="reader-image-overlay paper-reveal-soft fixed inset-0 z-[var(--z-reader-overlay)] flex flex-col gap-2"
      data-reader-interactive="true"
      role="dialog"
      onClick={onClose}
      onKeyDown={handleDialogKeyDown}
    >
      {!hasLoadError && (
        <div role="status" aria-live="polite" aria-atomic="true" className="sr-only">
          当前缩放 {zoomPercent}%
        </div>
      )}

      <button
        aria-label="关闭图片预览"
        autoFocus
        className="reader-image-close absolute right-[max(0.75rem,env(safe-area-inset-right,0px))] top-[max(0.75rem,env(safe-area-inset-top,0px))] z-10 sm:right-[max(1.25rem,env(safe-area-inset-right,0px))] sm:top-[max(1.25rem,env(safe-area-inset-top,0px))]"
        title="关闭图片预览（Esc）"
        type="button"
        onClick={(event) => {
          event.stopPropagation();
          onClose();
        }}
      >
        <X className="h-5 w-5" aria-hidden="true" />
      </button>

      <div
        ref={surfaceRef}
        className="flex min-h-0 flex-1 touch-none items-center justify-center overflow-hidden"
        data-testid="reader-image-zoom-surface"
        style={{ cursor: surfaceCursor }}
        onClick={onSurfaceClick}
        onDoubleClick={hasLoadError ? undefined : onDoubleClick}
        onPointerCancel={hasLoadError ? undefined : onPointerEnd}
        onPointerDown={hasLoadError ? undefined : onPointerDown}
        onPointerMove={hasLoadError ? undefined : onPointerMove}
        onPointerUp={hasLoadError ? undefined : onPointerEnd}
      >
        {hasLoadError ? (
          <div
            role="alert"
            className="flex max-w-xs flex-col items-center gap-2 rounded-xl border border-white/15 bg-neutral-900 p-6 text-center text-white/85"
            onClick={(event) => event.stopPropagation()}
          >
            <ImageOff className="h-6 w-6 text-white/65" strokeWidth={1.6} aria-hidden="true" />
            <p className="text-sm font-medium">图片暂时无法加载</p>
            <p className="text-xs leading-5 text-white/60">
              点击空白处或按 Esc 返回阅读
            </p>
          </div>
        ) : (
          <img
            alt={caption || '放大的书籍图片'}
            className="reader-image-zoom-img max-h-full max-w-full select-none object-contain"
            data-interacting={imageInteracting ? 'true' : undefined}
            draggable={false}
            src={image.src}
            style={{
              transform: `translate3d(${imageZoom.x}px, ${imageZoom.y}px, 0) scale(${imageZoom.scale})`,
            }}
            onLoad={() => {
              if (failedSrc === image.src) setFailedSrc(null);
            }}
            onError={() => setFailedSrc(image.src)}
          />
        )}
      </div>

      <div className="pointer-events-none flex shrink-0 flex-col items-center gap-2">
        {caption ? (
          <p className="reader-image-caption line-clamp-2">{caption}</p>
        ) : null}

        {!hasLoadError && (
          <>
            <div
              aria-label="图片缩放控制"
              className="reader-image-dock pointer-events-auto"
              role="group"
              onClick={(event) => event.stopPropagation()}
            >
              <button
                aria-label="缩小图片"
                className="reader-image-control"
                disabled={!isZoomed}
                title="缩小（-）"
                type="button"
                onClick={onZoomOut}
              >
                <Minus className="h-4 w-4" aria-hidden="true" />
              </button>

              <span aria-hidden="true" className="h-4 w-px bg-white/12" />

              <button
                aria-label={isZoomed ? `重置缩放（当前 ${zoomPercent}%）` : '当前 100%'}
                className="reader-image-control w-16 tabular-nums disabled:opacity-100"
                disabled={!isZoomed}
                title={isZoomed ? '重置为 100%（0）' : '原始尺寸'}
                type="button"
                onClick={onResetZoom}
              >
                <span>{zoomPercent}%</span>
              </button>

              <span aria-hidden="true" className="h-4 w-px bg-white/12" />

              <button
                aria-label="放大图片"
                className="reader-image-control"
                disabled={isMaxZoom}
                title="放大（+）"
                type="button"
                onClick={onZoomIn}
              >
                <Plus className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>

            <p className="select-none text-center text-xs text-white/65 sm:hidden">
              双击或双指缩放 · 拖动查看
            </p>
            <p className="hidden select-none text-center text-xs text-white/65 sm:block">
              双击或滚轮缩放 · 拖动查看
            </p>
          </>
        )}
      </div>
    </div>
  );
}
