import type { RefObject } from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';

const PAGING_CONTROL_SELECTOR = [
  'a[href]',
  'button',
  'select',
  'summary',
  'audio[controls]',
  'video[controls]',
  '[role~="button"], [role~="link"], [role~="slider"], [role~="spinbutton"]',
  '[role~="checkbox"], [role~="radio"], [role~="switch"], [role~="textbox"]',
  '[role~="combobox"], [role~="listbox"], [role~="option"], [role~="tab"]',
  '[role~="menuitem"], [role~="menuitemcheckbox"], [role~="menuitemradio"]',
  '[role~="dialog"], [role~="alertdialog"], [role~="toolbar"]',
  '[data-reader-interactive="true"]',
].join(', ');

const ACTIVE_OVERLAY_SELECTOR = [
  '[role="dialog"]:not([aria-hidden="true"]):not([hidden])',
  '[role="alertdialog"]:not([aria-hidden="true"]):not([hidden])',
  '[role="listbox"]:not([aria-hidden="true"]):not([hidden])',
].join(', ');

function hasActiveOverlay(doc: Document | null | undefined): boolean {
  if (!doc) return false;
  const overlays = doc.querySelectorAll<HTMLElement>(ACTIVE_OVERLAY_SELECTOR);
  for (const overlay of overlays) {
    if (overlay.getAttribute('aria-hidden') === 'true' || overlay.hidden) {
      continue;
    }
    if (overlay.closest('[aria-hidden="true"], [hidden], [data-hidden="true"]')) {
      continue;
    }
    return true;
  }
  return false;
}

function resolveEventElement(event: Event): Element | null {
  const rawTarget =
    (typeof event.composedPath === 'function' ? event.composedPath()[0] : event.target) ??
    event.target;
  const node =
    rawTarget && typeof rawTarget === 'object' && 'ownerDocument' in rawTarget
      ? (rawTarget as Node)
      : null;
  const targetWindow = node?.ownerDocument?.defaultView;
  if (node && targetWindow) {
    if (node instanceof targetWindow.Element) return node;
    return node.parentElement;
  }
  return rawTarget instanceof Element ? rawTarget : null;
}

function findHorizontalScrollContainer(target: Element | null): Element | null {
  const doc = target?.ownerDocument ?? (typeof document !== 'undefined' ? document : null);
  const win = doc?.defaultView ?? (typeof window !== 'undefined' ? window : null);
  const shadowCtor = win?.ShadowRoot ?? (typeof ShadowRoot !== 'undefined' ? ShadowRoot : null);
  let cur: Element | null = target;
  while (cur && cur !== doc?.documentElement) {
    const overflowX = win ? win.getComputedStyle(cur).overflowX : '';
    const canScrollX =
      (overflowX === 'auto' ||
        overflowX === 'scroll' ||
        cur.tagName === 'PRE' ||
        cur.classList.contains('zr-pdf-scroll')) &&
      cur.scrollWidth > cur.clientWidth + 2;
    if (canScrollX) return cur;
    const root = cur.getRootNode();
    cur = cur.parentElement ?? (shadowCtor && root instanceof shadowCtor ? root.host : null);
  }
  return null;
}

const SWIPE_THRESHOLD_PX = 50;
const SWIPE_DIRECTION_RATIO = 1.2;
const SWIPE_EDGE_GUARD_PX = 16;
const SWIPE_CLICK_SUPPRESS_MS = 350;

function hasActiveTextSelection(
  target: Element | null,
  fallbackDoc: Document | null,
): boolean {
  const targetDoc = target?.ownerDocument ?? fallbackDoc;
  const targetWin = targetDoc?.defaultView ?? (typeof window !== 'undefined' ? window : null);
  const shadowCtor =
    targetWin?.ShadowRoot ?? (typeof ShadowRoot !== 'undefined' ? ShadowRoot : null);
  const rootNode = target?.getRootNode();
  const selection =
    shadowCtor && rootNode instanceof shadowCtor && 'getSelection' in rootNode
      ? (rootNode as unknown as { getSelection(): Selection | null }).getSelection()
      : targetWin?.getSelection?.() ?? null;
  if ((selection?.toString().length ?? 0) > 0) return true;
  if (
    targetWin &&
    selection !== targetWin.getSelection?.() &&
    (targetWin.getSelection?.()?.toString().length ?? 0) > 0
  ) {
    return true;
  }
  return false;
}

export type ReaderBindTarget = Document | ShadowRoot | HTMLElement;

interface UseReaderControlsOptions {
  pageRef: RefObject<HTMLDivElement | null>;
  onPrev: () => void;
  onNext: () => void;
  onBack: () => void;
  overlayOpen?: boolean;
  shortcutsOpen?: boolean;
  isRtl?: boolean;
  onToggleShortcuts?: () => void;
  onCloseShortcuts?: () => void;
  onOpenSearch?: () => void;
  onOpenTOC?: () => void;
  onOpenBookmarks?: () => void;
  onCreateBookmark?: () => void;
  onOpenThemeSettings?: () => void;
  onCyclePreset?: () => void;
  onStepFontSize?: (delta: -1 | 1) => void;
  onToggleChrome?: () => void;
}

export function useReaderControls({
  pageRef,
  onPrev,
  onNext,
  onBack,
  overlayOpen = false,
  shortcutsOpen = false,
  isRtl = false,
  onToggleShortcuts,
  onCloseShortcuts,
  onOpenSearch,
  onOpenTOC,
  onOpenBookmarks,
  onCreateBookmark,
  onOpenThemeSettings,
  onCyclePreset,
  onStepFontSize,
  onToggleChrome,
}: UseReaderControlsOptions) {
  const [isTouchReader] = useState(() => {
    if (typeof window === 'undefined') return false;

    return (
      window.matchMedia('(pointer: coarse)').matches ||
      navigator.maxTouchPoints > 0 ||
      'ontouchstart' in window
    );
  });
  const [isFullscreenSupported] = useState(() => {
    if (typeof document === 'undefined') return false;
    return Boolean(document.fullscreenEnabled);
  });
  const [isFullscreen, setIsFullscreen] = useState(false);

  const boundDocsRef = useRef(new WeakSet<ReaderBindTarget>());
  const optionsRef = useRef({
    onPrev,
    onNext,
    onBack,
    overlayOpen,
    shortcutsOpen,
    isRtl,
    onToggleShortcuts,
    onCloseShortcuts,
    onOpenSearch,
    onOpenTOC,
    onOpenBookmarks,
    onCreateBookmark,
    onOpenThemeSettings,
    onCyclePreset,
    onStepFontSize,
    onToggleChrome,
  });

  useEffect(() => {
    optionsRef.current = {
      onPrev,
      onNext,
      onBack,
      overlayOpen,
      shortcutsOpen,
      isRtl,
      onToggleShortcuts,
      onCloseShortcuts,
      onOpenSearch,
      onOpenTOC,
      onOpenBookmarks,
      onCreateBookmark,
      onOpenThemeSettings,
      onCyclePreset,
      onStepFontSize,
      onToggleChrome,
    };
  }, [
    onBack,
    onCloseShortcuts,
    onCyclePreset,
    onNext,
    onOpenBookmarks,
    onCreateBookmark,
    onOpenSearch,
    onOpenTOC,
    onOpenThemeSettings,
    onPrev,
    onStepFontSize,
    onToggleChrome,
    onToggleShortcuts,
    overlayOpen,
    shortcutsOpen,
    isRtl,
  ]);

  useEffect(() => {
    if (typeof document === 'undefined') return;

    const handleFullscreenChange = () => {
      setIsFullscreen(Boolean(pageRef.current && document.fullscreenElement === pageRef.current));
    };

    handleFullscreenChange();
    document.addEventListener('fullscreenchange', handleFullscreenChange);

    return () => {
      document.removeEventListener('fullscreenchange', handleFullscreenChange);
    };
  }, [pageRef]);

  const toggleFullscreen = useCallback(async () => {
    if (typeof document === 'undefined' || !pageRef.current || !document.fullscreenEnabled) {
      return;
    }

    try {
      if (document.fullscreenElement === pageRef.current) {
        await document.exitFullscreen();
        return;
      }

      await pageRef.current.requestFullscreen();
    } catch (err) {
      console.error('Failed to toggle fullscreen:', err);
    }
  }, [pageRef]);

  const handledKeysRef = useRef<WeakSet<Event>>(new WeakSet());

  const keyboardHandler = useCallback((e: KeyboardEvent) => {
    if (
      e.defaultPrevented ||
      e.isComposing ||
      handledKeysRef.current.has(e) ||
      pageRef.current?.dataset.readerImageZoomOpen === 'true'
    ) {
      return;
    }

    const markHandled = () => {
      handledKeysRef.current.add(e);
      e.preventDefault();
    };

    const target = e.composedPath()[0];
    const targetWindow = (target as Node | undefined)?.ownerDocument?.defaultView;
    const element = targetWindow && target instanceof targetWindow.Element ? target : null;
    if (
      element?.matches('input, textarea') ||
      (element && 'isContentEditable' in element && element.isContentEditable)
    ) {
      return;
    }

    const {
      onPrev,
      onNext,
      onBack,
      overlayOpen,
      shortcutsOpen,
      isRtl,
      onToggleShortcuts,
      onCloseShortcuts,
      onOpenSearch,
      onOpenTOC,
      onOpenBookmarks,
      onCreateBookmark,
      onOpenThemeSettings,
      onCyclePreset,
      onStepFontSize,
      onToggleChrome,
    } = optionsRef.current;

    const isSearchKey =
      (e.metaKey || e.ctrlKey) &&
      !e.altKey &&
      !e.shiftKey &&
      (e.key === 'f' || e.key === 'F');

    if (isSearchKey && onOpenSearch) {
      markHandled();
      onOpenSearch();
      return;
    }

    const isShortcutsToggleKey =
      !e.metaKey &&
      !e.ctrlKey &&
      !e.altKey &&
      (e.key === '?' || (e.key === '/' && e.shiftKey));

    if (shortcutsOpen) {
      if (isShortcutsToggleKey) {
        markHandled();
        onToggleShortcuts?.();
      } else if (e.key === 'Escape') {
        markHandled();
        onCloseShortcuts?.();
      }
      return;
    }

    const parentDoc =
      pageRef.current?.ownerDocument ??
      (typeof document !== 'undefined' ? document : null);
    if (overlayOpen || hasActiveOverlay(parentDoc)) {
      return;
    }

    if (isShortcutsToggleKey && onToggleShortcuts) {
      markHandled();
      onToggleShortcuts();
      return;
    }

    // Leave browser shortcuts (Cmd/Ctrl+F, Cmd/Ctrl+J/K, Alt+ArrowLeft, etc.) untouched.
    if (e.metaKey || e.ctrlKey || e.altKey) {
      return;
    }

    const isPagingControl = Boolean(element?.closest(PAGING_CONTROL_SELECTOR));
    const isRtlDirection =
      Boolean(isRtl) || Boolean(pageRef.current?.querySelector('[data-zr-dir="rtl"]'));

    switch (e.key) {
      case 'ArrowLeft':
        if (!isPagingControl) {
          markHandled();
          if (isRtlDirection) onNext();
          else onPrev();
        }
        break;
      case 'PageUp':
      case 'k':
      case 'K':
        if (!isPagingControl) {
          markHandled();
          onPrev();
        }
        break;
      case 'ArrowRight':
        if (!isPagingControl) {
          markHandled();
          if (isRtlDirection) onPrev();
          else onNext();
        }
        break;
      case 'PageDown':
      case 'j':
      case 'J':
      case ' ':
        if (isPagingControl) break;
        markHandled();
        if (e.key === ' ' && e.shiftKey) {
          onPrev();
        } else {
          onNext();
        }
        break;
      case 'Escape':
        markHandled();
        if (typeof document !== 'undefined' && document.fullscreenElement === pageRef.current) {
          void document.exitFullscreen()?.catch(() => {});
          break;
        }
        onBack();
        break;
      case 'f':
      case 'F':
        markHandled();
        void toggleFullscreen();
        break;
      case 't':
      case 'T':
        if (!e.shiftKey && !isPagingControl && onOpenTOC) {
          markHandled();
          onOpenTOC();
        }
        break;
      case 'b':
      case 'B':
        if (!e.shiftKey && !isPagingControl && onOpenBookmarks) {
          markHandled();
          onOpenBookmarks();
        }
        break;
      case 'm':
      case 'M':
        if (!e.shiftKey && !isPagingControl && onCreateBookmark) {
          markHandled();
          onCreateBookmark();
        }
        break;
      case 's':
      case 'S':
        if (!e.shiftKey && !isPagingControl && onOpenThemeSettings) {
          markHandled();
          onOpenThemeSettings();
        }
        break;
      case 'p':
      case 'P':
        if (!e.shiftKey && !isPagingControl && onCyclePreset) {
          markHandled();
          onCyclePreset();
        }
        break;
      case 'h':
      case 'H':
        if (!e.shiftKey && !isPagingControl && onToggleChrome) {
          markHandled();
          onToggleChrome();
        }
        break;
      case '[':
        if (!isPagingControl && onStepFontSize) {
          markHandled();
          onStepFontSize(-1);
        }
        break;
      case ']':
        if (!isPagingControl && onStepFontSize) {
          markHandled();
          onStepFontSize(1);
        }
        break;
    }
  }, [pageRef, toggleFullscreen]);

  const swipeStartRef = useRef<{
    source: EventTarget | null;
    identifier: number;
    x: number;
    y: number;
    scrollContainer: Element | null;
    scrollLeft: number;
  } | null>(null);
  const lastSwipeHandledAtRef = useRef(0);

  const wasRecentSwipe = useCallback((windowMs = SWIPE_CLICK_SUPPRESS_MS) => {
    const last = lastSwipeHandledAtRef.current;
    if (!last) return false;
    const elapsed = Date.now() - last;
    return elapsed >= 0 && elapsed <= windowMs;
  }, []);

  const handleTouchStart = useCallback((e: TouchEvent) => {
    if (e.touches.length !== 1) {
      swipeStartRef.current = null;
      return;
    }
    const touch = e.touches[0];
    const startTarget = resolveEventElement(e);
    const parentDoc =
      pageRef.current?.ownerDocument ??
      (typeof document !== 'undefined' ? document : null);
    const targetWin =
      startTarget?.ownerDocument?.defaultView ??
      parentDoc?.defaultView ??
      (typeof window !== 'undefined' ? window : null);
    const viewportWidth =
      targetWin && targetWin.innerWidth > 0
        ? targetWin.innerWidth
        : typeof window !== 'undefined'
          ? window.innerWidth
          : 0;
    // Leave viewport edges to OS back-swipe gestures.
    if (
      viewportWidth > SWIPE_EDGE_GUARD_PX * 2 &&
      (touch.clientX <= SWIPE_EDGE_GUARD_PX ||
        touch.clientX >= viewportWidth - SWIPE_EDGE_GUARD_PX)
    ) {
      swipeStartRef.current = null;
      return;
    }
    if (hasActiveTextSelection(startTarget, parentDoc)) {
      swipeStartRef.current = null;
      return;
    }
    // Avoid walking ancestors with getComputedStyle on plain prose touches;
    // only check known horizontal scrollers eagerly on touchstart.
    const likelyHorizontalScroller = startTarget?.closest('pre, table, .zr-pdf-scroll') ?? null;
    const scrollContainer = likelyHorizontalScroller
      ? findHorizontalScrollContainer(startTarget)
      : null;
    swipeStartRef.current = {
      source: e.currentTarget,
      identifier: touch.identifier,
      x: touch.clientX,
      y: touch.clientY,
      scrollContainer,
      scrollLeft: scrollContainer?.scrollLeft ?? 0,
    };
  }, [pageRef]);

  const handleTouchMove = useCallback((e: TouchEvent) => {
    if (e.touches.length > 1) {
      swipeStartRef.current = null;
    }
  }, []);

  const clearSwipe = useCallback((source: EventTarget | null) => {
    if (swipeStartRef.current?.source === source) swipeStartRef.current = null;
  }, []);

  const handleTouchCancel = useCallback((e: TouchEvent) => clearSwipe(e.currentTarget), [clearSwipe]);

  const handleTouchEnd = useCallback((e: TouchEvent) => {
    const start = swipeStartRef.current;
    if (!start || start.source !== e.currentTarget) return;
    swipeStartRef.current = null;
    if (e.defaultPrevented || e.touches.length !== 0 || e.changedTouches.length !== 1) return;
    if (pageRef.current?.dataset.readerImageZoomOpen === 'true') return;
    const parentDoc =
      pageRef.current?.ownerDocument ??
      (typeof document !== 'undefined' ? document : null);
    if (
      optionsRef.current.overlayOpen ||
      optionsRef.current.shortcutsOpen ||
      hasActiveOverlay(parentDoc)
    ) {
      return;
    }
    const touch = e.changedTouches[0];
    if (touch.identifier !== start.identifier) return;

    // Inspect composedPath()[0] so taps on interactive elements inside Shadow DOM/iframes aren't swallowed.
    const target = resolveEventElement(e);
    if (target) {
      const interactive = target.closest(
        'a, button, input, select, textarea, [role="button"], [data-reader-interactive="true"]'
      );
      if (interactive) return;
    }

    if (hasActiveTextSelection(target, parentDoc)) return;

    const targetDoc = target?.ownerDocument ?? parentDoc;
    const targetWin = targetDoc?.defaultView ?? (typeof window !== 'undefined' ? window : null);
    const shadowCtor =
      targetWin?.ShadowRoot ?? (typeof ShadowRoot !== 'undefined' ? ShadowRoot : null);

    const deltaX = touch.clientX - start.x;
    const deltaY = touch.clientY - start.y;

    // Require clear horizontal intent exceeding threshold to avoid diagonal scroll misfires.
    if (
      Math.abs(deltaX) > Math.abs(deltaY) * SWIPE_DIRECTION_RATIO &&
      Math.abs(deltaX) > SWIPE_THRESHOLD_PX
    ) {
      if (
        start.scrollContainer &&
        Math.abs(start.scrollContainer.scrollLeft - start.scrollLeft) > 2
      ) {
        return;
      }

      let cur: Element | null = target;
      while (cur && cur !== targetDoc?.documentElement) {
        const overflowX = targetWin ? targetWin.getComputedStyle(cur).overflowX : '';
        const canScrollX =
          (overflowX === 'auto' ||
            overflowX === 'scroll' ||
            cur.tagName === 'PRE' ||
            cur.classList.contains('zr-pdf-scroll')) &&
          cur.scrollWidth > cur.clientWidth + 2;
        if (canScrollX) {
          const canPanLeft = deltaX < 0 && cur.scrollLeft + cur.clientWidth < cur.scrollWidth - 1;
          const canPanRight = deltaX > 0 && cur.scrollLeft > 1;
          if (canPanLeft || canPanRight) {
            return;
          }
        }
        const root = cur.getRootNode();
        cur = cur.parentElement ?? (shadowCtor && root instanceof shadowCtor ? root.host : null);
      }

      const now = Date.now();
      lastSwipeHandledAtRef.current = now;
      if (pageRef.current) {
        pageRef.current.dataset.readerLastSwipeAt = String(now);
      }

      const isRtlDirection =
        Boolean(optionsRef.current.isRtl) ||
        Boolean(pageRef.current?.querySelector('[data-zr-dir="rtl"]'));
      if (deltaX > 0) {
        if (isRtlDirection) optionsRef.current.onNext();
        else optionsRef.current.onPrev();
      } else {
        if (isRtlDirection) optionsRef.current.onPrev();
        else optionsRef.current.onNext();
      }
    }
  }, [pageRef]);

  const bindReaderDocument = useCallback((target: ReaderBindTarget) => {
    if (boundDocsRef.current.has(target)) return;

    const onKeyDown = (event: Event) => keyboardHandler(event as KeyboardEvent);
    const onTouchStart = (event: Event) => handleTouchStart(event as TouchEvent);
    const onTouchMove = (event: Event) => handleTouchMove(event as TouchEvent);
    const onTouchEnd = (event: Event) => handleTouchEnd(event as TouchEvent);
    const onTouchCancel = (event: Event) => handleTouchCancel(event as TouchEvent);
    target.addEventListener('keydown', onKeyDown);
    target.addEventListener('touchstart', onTouchStart, { passive: true });
    target.addEventListener('touchmove', onTouchMove, { passive: true });
    target.addEventListener('touchend', onTouchEnd, { passive: true });
    target.addEventListener('touchcancel', onTouchCancel, { passive: true });
    const boundDocs = boundDocsRef.current;
    boundDocs.add(target);
    return () => {
      target.removeEventListener('keydown', onKeyDown);
      target.removeEventListener('touchstart', onTouchStart);
      target.removeEventListener('touchmove', onTouchMove);
      target.removeEventListener('touchend', onTouchEnd);
      target.removeEventListener('touchcancel', onTouchCancel);
      clearSwipe(target);
      boundDocs.delete(target);
    };
  }, [keyboardHandler, handleTouchStart, handleTouchMove, handleTouchEnd, handleTouchCancel, clearSwipe]);

  useEffect(() => {
    window.addEventListener('keydown', keyboardHandler);
    window.addEventListener('touchstart', handleTouchStart, { passive: true });
    window.addEventListener('touchmove', handleTouchMove, { passive: true });
    window.addEventListener('touchend', handleTouchEnd, { passive: true });
    window.addEventListener('touchcancel', handleTouchCancel, { passive: true });

    return () => {
      window.removeEventListener('keydown', keyboardHandler);
      window.removeEventListener('touchstart', handleTouchStart);
      window.removeEventListener('touchmove', handleTouchMove);
      window.removeEventListener('touchend', handleTouchEnd);
      window.removeEventListener('touchcancel', handleTouchCancel);
      clearSwipe(window);
    };
  }, [keyboardHandler, handleTouchStart, handleTouchMove, handleTouchEnd, handleTouchCancel, clearSwipe]);

  return {
    isTouchReader,
    isFullscreenSupported,
    isFullscreen,
    toggleFullscreen,
    bindReaderDocument,
    wasRecentSwipe,
  };
}
