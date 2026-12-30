import { useCallback, useEffect, useRef, useState } from "react";

interface ReaderChromeState {
  loading: boolean;
  tocOpen: boolean;
  keepHeaderVisible: boolean;
  currentChapter: string;
  currentChapterHref: string;
}

const CHROME_PREFERENCE_KEY = "z-reader-chrome";

type TOCLocateHandler = (behavior: ScrollBehavior) => boolean;
const tocLocateHandlers = new WeakMap<HTMLElement, TOCLocateHandler>();

export function registerTOCLocateHandler(
  element: HTMLElement | null,
  handler: TOCLocateHandler,
): () => void {
  if (!element) return () => {};
  tocLocateHandlers.set(element, handler);
  return () => {
    if (tocLocateHandlers.get(element) === handler) {
      tocLocateHandlers.delete(element);
    }
  };
}

/** Immersive by default: the chrome starts hidden once loaded unless the reader chose otherwise. */
function readChromeVisiblePreference() {
  try {
    return window.localStorage.getItem(CHROME_PREFERENCE_KEY) === "visible";
  } catch {
    return false;
  }
}

function writeChromeVisiblePreference(visible: boolean) {
  try {
    window.localStorage.setItem(CHROME_PREFERENCE_KEY, visible ? "visible" : "hidden");
  } catch {
    // Preference is optional; keep the in-memory state.
  }
}

export function useReaderChrome() {
  // Starts visible so the loading and error states keep their toolbar.
  const [isHeaderVisible, setIsHeaderVisible] = useState(true);
  const preferenceAppliedRef = useRef(false);
  const stateRef = useRef<ReaderChromeState>({
    loading: true,
    tocOpen: false,
    keepHeaderVisible: false,
    currentChapter: "",
    currentChapterHref: "",
  });
  const tocListRef = useRef<HTMLDivElement>(null);
  const locateFrameRef = useRef<number | null>(null);
  const showHeaderFrameRef = useRef<number | null>(null);

  const scrollToCurrentChapter = useCallback(
    (behavior: ScrollBehavior = "smooth") => {
      const container = tocListRef.current;
      if (!container) {
        return false;
      }

      const prefersReducedMotion =
        typeof window !== "undefined" &&
        typeof window.matchMedia === "function" &&
        window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      const resolvedBehavior: ScrollBehavior = prefersReducedMotion ? "auto" : behavior;

      const registeredHandler = tocLocateHandlers.get(container);
      if (registeredHandler) {
        return registeredHandler(resolvedBehavior);
      }

      const activeItem = container.querySelector(
        '[data-current-chapter="true"]',
      );

      if (!(activeItem instanceof HTMLElement)) {
        return false;
      }

      activeItem.scrollIntoView({
        block: "center",
        inline: "nearest",
        behavior: resolvedBehavior,
      });

      return true;
    },
    [],
  );

  const scheduleCurrentChapterScroll = useCallback(() => {
    if (locateFrameRef.current !== null) {
      window.cancelAnimationFrame(locateFrameRef.current);
    }

    locateFrameRef.current = window.requestAnimationFrame(() => {
      locateFrameRef.current = null;
      scrollToCurrentChapter("smooth");
    });
  }, [scrollToCurrentChapter]);

  const scheduleHeaderShow = useCallback(() => {
    if (showHeaderFrameRef.current !== null) {
      window.cancelAnimationFrame(showHeaderFrameRef.current);
    }

    showHeaderFrameRef.current = window.requestAnimationFrame(() => {
      showHeaderFrameRef.current = null;
      setIsHeaderVisible(true);
    });
  }, []);

  const syncChromeState = useCallback(
    (nextState: ReaderChromeState) => {
      const previous = stateRef.current;
      stateRef.current = nextState;

      if (
        nextState.tocOpen &&
        (nextState.currentChapter || nextState.currentChapterHref) &&
        (!previous.tocOpen ||
          previous.currentChapter !== nextState.currentChapter ||
          previous.currentChapterHref !== nextState.currentChapterHref)
      ) {
        scheduleCurrentChapterScroll();
      }

      const mustShow = nextState.loading || nextState.tocOpen || nextState.keepHeaderVisible;
      if (mustShow) {
        scheduleHeaderShow();
      } else if (!preferenceAppliedRef.current && previous.loading) {
        // First time the book is ready: apply the saved chrome preference.
        preferenceAppliedRef.current = true;
        if (!readChromeVisiblePreference()) setIsHeaderVisible(false);
      }
    },
    [scheduleCurrentChapterScroll, scheduleHeaderShow],
  );

  const showHeader = useCallback(() => {
    setIsHeaderVisible(true);
  }, []);

  const hideHeader = useCallback(() => {
    const state = stateRef.current;
    if (state.loading || state.tocOpen || state.keepHeaderVisible) return;

    setIsHeaderVisible(false);
  }, []);

  const toggleHeader = useCallback(() => {
    const state = stateRef.current;
    if (isHeaderVisible) {
      if (state.loading || state.tocOpen || state.keepHeaderVisible) return;
      setIsHeaderVisible(false);
      writeChromeVisiblePreference(false);
    } else {
      setIsHeaderVisible(true);
      writeChromeVisiblePreference(true);
    }
  }, [isHeaderVisible]);

  useEffect(() => {
    return () => {
      if (locateFrameRef.current !== null) {
        window.cancelAnimationFrame(locateFrameRef.current);
      }
      if (showHeaderFrameRef.current !== null) {
        window.cancelAnimationFrame(showHeaderFrameRef.current);
      }
    };
  }, []);

  return {
    isHeaderVisible,
    tocListRef,
    showHeader,
    hideHeader,
    toggleHeader,
    scrollToCurrentChapter,
    syncChromeState,
  };
}
