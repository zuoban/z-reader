import {
  memo,
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type RefObject,
  type UIEvent,
} from "react";
import { ActionIcon } from "@mantine/core";
import "@/app/styles/mantine-buttons.css";
import { ChevronLeft, ChevronRight, List, LocateFixed, Search, Undo2, X } from "lucide-react";
import { t } from '@/locales';

import { registerTOCLocateHandler } from "@/hooks/useReaderChrome";
import type { ThemeColors } from "@/hooks/useReaderTheme";
import type { TOCItem } from "@/lib/types";
import { getModernReaderSurface, handleRovingListKeyDown } from "@/lib/reader-ui";
import { ReaderEmptyState, ReaderSheet } from "@/components/reader/ReaderSheet";
import { MemoizedReaderTOCNode } from "@/components/reader/ReaderTOCNode";

const TOC_FILTER_THRESHOLD = 10;
const TOC_VIRTUALIZE_THRESHOLD = 120;
const TOC_ROW_HEIGHT = 44;
const TOC_ROW_GAP = 2;
const TOC_ROW_STRIDE = TOC_ROW_HEIGHT + TOC_ROW_GAP;
const TOC_OVERSCAN = 8;
const DEFAULT_VIRTUAL_VIEWPORT_HEIGHT = 560;

interface FlattenedTOCEntry {
  key: string;
  item: TOCItem;
  depth: number;
}

function flattenTOCTree(
  items: TOCItem[],
  depth = 0,
  prefix = "",
  out: FlattenedTOCEntry[] = [],
): FlattenedTOCEntry[] {
  for (let idx = 0; idx < items.length; idx += 1) {
    const item = items[idx];
    const path = prefix ? `${prefix}.${idx}` : String(idx);
    out.push({
      key: `${item.href}-${item.label}-${path}`,
      item,
      depth,
    });
    if (item.subitems && item.subitems.length > 0) {
      flattenTOCTree(item.subitems, depth + 1, path, out);
    }
  }
  return out;
}

function filterTOCItems(items: TOCItem[], query: string): TOCItem[] {
  const result: TOCItem[] = [];
  for (const item of items) {
    if (item.label.toLowerCase().includes(query)) {
      result.push(item);
      continue;
    }
    if (item.subitems && item.subitems.length > 0) {
      const matchedChildren = filterTOCItems(item.subitems, query);
      if (matchedChildren.length > 0) {
        result.push({ ...item, subitems: matchedChildren });
      }
    }
  }
  return result;
}

function findFirstMatchingTOCItem(
  entries: readonly FlattenedTOCEntry[],
  query: string,
): TOCItem | null {
  let fallback: TOCItem | null = null;
  for (const { item } of entries) {
    if (!item.href) continue;
    if (fallback === null) fallback = item;
    if (item.label.toLowerCase().includes(query)) return item;
  }
  return fallback;
}

function computeVirtualRange(
  scrollTop: number,
  viewportHeight: number,
  itemCount: number,
): { start: number; end: number } {
  if (itemCount <= 0) return { start: 0, end: -1 };
  const effectiveHeight =
    viewportHeight > 0 ? viewportHeight : DEFAULT_VIRTUAL_VIEWPORT_HEIGHT;
  const totalHeight = itemCount * TOC_ROW_STRIDE - TOC_ROW_GAP;
  const maxScrollTop = Math.max(0, totalHeight - effectiveHeight);
  const clampedTop = Math.min(Math.max(0, scrollTop), maxScrollTop);
  const start = Math.max(0, Math.floor(clampedTop / TOC_ROW_STRIDE) - TOC_OVERSCAN);
  const end = Math.min(
    itemCount - 1,
    Math.ceil((clampedTop + effectiveHeight) / TOC_ROW_STRIDE) + TOC_OVERSCAN,
  );
  return { start, end };
}

function resolveScrollBehavior(behavior: ScrollBehavior): ScrollBehavior {
  const prefersReducedMotion =
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  return prefersReducedMotion ? "auto" : behavior;
}

interface ReaderTOCSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  toc: TOCItem[];
  bookTitle: string;
  bookAuthor: string;
  tocListRef: RefObject<HTMLDivElement | null>;
  currentChapter: string;
  currentChapterHref: string;
  uiScheme: ThemeColors;
  overlayContainer?: HTMLElement | null;
  onLocateCurrent: () => void;
  onGoTo: (href: string) => void;
  percentage?: number;
  onGoToFraction?: (fraction: number) => void;
  jumpBackPercentage?: number | null;
  onReturnToPreviousLocation?: () => void;
}

export const ReaderTOCSheet = memo(function ReaderTOCSheet({
  open,
  onOpenChange,
  toc,
  bookTitle,
  bookAuthor,
  tocListRef,
  currentChapter,
  currentChapterHref,
  uiScheme,
  overlayContainer,
  onLocateCurrent,
  onGoTo,
  percentage = 0,
  onGoToFraction,
  jumpBackPercentage = null,
  onReturnToPreviousLocation,
}: ReaderTOCSheetProps) {
  const surface = getModernReaderSurface(uiScheme);
  const [searchQuery, setSearchQuery] = useState("");
  const [draftPercentage, setDraftPercentage] = useState<number | null>(null);
  const [virtualScrollTop, setVirtualScrollTop] = useState(0);
  const [virtualViewportHeight, setVirtualViewportHeight] = useState(0);
  const [prevOpen, setPrevOpen] = useState(open);
  const pendingLocateFrameRef = useRef<number | null>(null);
  const pendingFocusIndexRef = useRef<number | null>(null);
  const locateHandledRef = useRef(false);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const scrollBodyRef = useRef<HTMLDivElement | null>(null);
  const listNodeRef = useRef<HTMLDivElement | null>(null);
  const unregisterLocateRef = useRef<(() => void) | null>(null);
  const scrollResizeObserverRef = useRef<ResizeObserver | null>(null);
  const scrollMeasureFrameRef = useRef<number | null>(null);
  const isDraggingRef = useRef(false);
  const onOpenChangeRef = useRef(onOpenChange);
  const onGoToRef = useRef(onGoTo);

  useEffect(() => {
    onOpenChangeRef.current = onOpenChange;
    onGoToRef.current = onGoTo;
  }, [onOpenChange, onGoTo]);

  if (open !== prevOpen) {
    setPrevOpen(open);
    if (!open) {
      if (searchQuery) {
        setSearchQuery("");
      }
      if (draftPercentage !== null) {
        setDraftPercentage(null);
      }
      if (virtualScrollTop !== 0) {
        setVirtualScrollTop(0);
      }
    }
  }

  useEffect(() => {
    if (!open) {
      isDraggingRef.current = false;
      pendingFocusIndexRef.current = null;
    }
  }, [open]);

  useEffect(() => {
    return () => {
      if (pendingLocateFrameRef.current !== null) {
        window.cancelAnimationFrame(pendingLocateFrameRef.current);
      }
      if (scrollMeasureFrameRef.current !== null) {
        window.cancelAnimationFrame(scrollMeasureFrameRef.current);
      }
      scrollResizeObserverRef.current?.disconnect();
      scrollResizeObserverRef.current = null;
      unregisterLocateRef.current?.();
      unregisterLocateRef.current = null;
    };
  }, []);

  const allEntries = useMemo(() => flattenTOCTree(toc), [toc]);
  const totalCount = allEntries.length;
  const showFilter = totalCount > TOC_FILTER_THRESHOLD;
  const activeQuery = open && showFilter ? searchQuery.trim().toLowerCase() : "";
  const deferredQuery = useDeferredValue(activeQuery);
  // Clearing the filter reuses memoized allEntries in O(1); never defer clearing
  // so immediate actions such as "locate current chapter" see the full list.
  const effectiveQuery = activeQuery ? deferredQuery : "";
  const visibleEntries = useMemo(
    () => (effectiveQuery ? flattenTOCTree(filterTOCItems(toc, effectiveQuery)) : allEntries),
    [toc, effectiveQuery, allEntries],
  );
  const visibleCount = visibleEntries.length;
  const isVirtualized = visibleCount > TOC_VIRTUALIZE_THRESHOLD;
  const totalVirtualHeight = isVirtualized
    ? visibleCount * TOC_ROW_STRIDE - TOC_ROW_GAP
    : 0;
  const virtualRange = useMemo(
    () =>
      isVirtualized
        ? computeVirtualRange(virtualScrollTop, virtualViewportHeight, visibleCount)
        : { start: 0, end: visibleCount - 1 },
    [isVirtualized, virtualScrollTop, virtualViewportHeight, visibleCount],
  );

  const flatTOC = useMemo(
    () => allEntries.filter((entry) => Boolean(entry.item.href)).map((entry) => entry.item),
    [allEntries],
  );
  const currentChapterIndex = useMemo(() => {
    if (!open) return -1;
    if (currentChapterHref) {
      return flatTOC.findIndex((item) => item.href === currentChapterHref);
    }
    if (currentChapter) {
      return flatTOC.findIndex((item) => item.label === currentChapter);
    }
    return -1;
  }, [open, currentChapter, currentChapterHref, flatTOC]);
  const currentVisibleIndex = useMemo(() => {
    if (!open) return -1;
    if (currentChapterHref) {
      return visibleEntries.findIndex((entry) => entry.item.href === currentChapterHref);
    }
    if (currentChapter) {
      return visibleEntries.findIndex((entry) => entry.item.label === currentChapter);
    }
    return -1;
  }, [open, currentChapter, currentChapterHref, visibleEntries]);
  const prevChapter =
    currentChapterIndex > 0 ? flatTOC[currentChapterIndex - 1] : null;
  const nextChapter =
    currentChapterIndex >= 0 && currentChapterIndex < flatTOC.length - 1
      ? flatTOC[currentChapterIndex + 1]
      : null;
  const hasCurrentChapter = Boolean(currentChapter || currentChapterHref);
  const locateLabel = currentChapter
    ? t('定位到当前章节：{0}', currentChapter)
    : hasCurrentChapter
      ? t('定位到当前章节')
      : t('暂未识别当前章节');

  const clampedPercentage = Number.isFinite(percentage)
    ? Math.min(100, Math.max(0, percentage))
    : 0;
  const displayPercentage = draftPercentage ?? clampedPercentage;
  const hasJumpBackPercentage =
    jumpBackPercentage !== null &&
    jumpBackPercentage !== undefined &&
    Number.isFinite(jumpBackPercentage);
  const hasNavigation = Boolean(prevChapter || nextChapter || onGoToFraction);

  const locateCurrentInList = useCallback(
    (behavior: ScrollBehavior): boolean => {
      if (!open) return false;
      const resolvedBehavior = resolveScrollBehavior(behavior);
      if (!isVirtualized) {
        const activeItem = listNodeRef.current?.querySelector(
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
      }

      if (currentVisibleIndex < 0) return false;
      const scrollBody = scrollBodyRef.current;
      if (!scrollBody) return false;
      const measuredHeight =
        scrollBody.clientHeight > 0
          ? scrollBody.clientHeight
          : virtualViewportHeight > 0
            ? virtualViewportHeight
            : DEFAULT_VIRTUAL_VIEWPORT_HEIGHT;
      const rowTop = currentVisibleIndex * TOC_ROW_STRIDE;
      const maxTop = Math.max(0, totalVirtualHeight - measuredHeight);
      const targetTop = Math.min(
        maxTop,
        Math.max(0, Math.round(rowTop - (measuredHeight - TOC_ROW_HEIGHT) / 2)),
      );
      let scrolled = false;
      if (typeof scrollBody.scrollTo === "function") {
        try {
          scrollBody.scrollTo({ top: targetTop, behavior: resolvedBehavior });
          scrolled = true;
        } catch {
          // Fallback to direct scrollTop assignment (e.g. jsdom).
        }
      }
      if (!scrolled || resolvedBehavior === "auto") {
        scrollBody.scrollTop = targetTop;
      }
      setVirtualScrollTop(targetTop);
      return true;
    },
    [open, isVirtualized, currentVisibleIndex, virtualViewportHeight, totalVirtualHeight],
  );

  const locateCurrentRef = useRef(locateCurrentInList);
  const isVirtualizedRef = useRef(isVirtualized);
  useEffect(() => {
    locateCurrentRef.current = locateCurrentInList;
    isVirtualizedRef.current = isVirtualized;
  }, [locateCurrentInList, isVirtualized]);

  const setTOCListRef = useCallback(
    (node: HTMLDivElement | null) => {
      listNodeRef.current = node;
      Object.assign(tocListRef, { current: node });
      unregisterLocateRef.current?.();
      unregisterLocateRef.current = null;
      if (node) {
        unregisterLocateRef.current = registerTOCLocateHandler(node, (behavior) => {
          locateHandledRef.current = true;
          return locateCurrentRef.current(behavior);
        });
      }
    },
    [tocListRef],
  );

  const setScrollBodyRef = useCallback((node: HTMLDivElement | null) => {
    scrollBodyRef.current = node;
    if (scrollMeasureFrameRef.current !== null) {
      window.cancelAnimationFrame(scrollMeasureFrameRef.current);
      scrollMeasureFrameRef.current = null;
    }
    scrollResizeObserverRef.current?.disconnect();
    scrollResizeObserverRef.current = null;
    if (!node) return;
    const updateHeight = () => {
      const nextHeight = node.clientHeight;
      if (nextHeight > 0) {
        setVirtualViewportHeight((prev) => (prev === nextHeight ? prev : nextHeight));
      }
    };
    scrollMeasureFrameRef.current = window.requestAnimationFrame(() => {
      scrollMeasureFrameRef.current = null;
      updateHeight();
    });
    if (typeof ResizeObserver !== "undefined") {
      const observer = new ResizeObserver(updateHeight);
      observer.observe(node);
      scrollResizeObserverRef.current = observer;
    }
  }, []);

  useLayoutEffect(() => {
    const targetIndex = pendingFocusIndexRef.current;
    if (targetIndex === null || !open) return;
    const button = listNodeRef.current?.querySelector<HTMLButtonElement>(
      `button[data-toc-index="${targetIndex}"]`,
    );
    if (button) {
      pendingFocusIndexRef.current = null;
      button.focus({ preventScroll: true });
    }
  }, [open, virtualRange.start, virtualRange.end, visibleCount]);

  const handleClose = useCallback(() => {
    if (pendingLocateFrameRef.current !== null) {
      window.cancelAnimationFrame(pendingLocateFrameRef.current);
      pendingLocateFrameRef.current = null;
    }
    pendingFocusIndexRef.current = null;
    isDraggingRef.current = false;
    setDraftPercentage(null);
    setSearchQuery("");
    setVirtualScrollTop(0);
    onOpenChangeRef.current(false);
  }, []);

  const handleTOCItemGoTo = useCallback((href: string) => {
    onGoToRef.current(href);
    handleClose();
  }, [handleClose]);

  function resetVirtualScrollPosition() {
    if (scrollBodyRef.current) {
      scrollBodyRef.current.scrollTop = 0;
    }
    setVirtualScrollTop(0);
  }

  function handleVirtualScroll(event: UIEvent<HTMLDivElement>) {
    if (!isVirtualized) return;
    const scrollBody = event.currentTarget;
    const nextTop = scrollBody.scrollTop;
    const measuredHeight =
      scrollBody.clientHeight > 0 ? scrollBody.clientHeight : virtualViewportHeight;
    const nextRange = computeVirtualRange(nextTop, measuredHeight, visibleCount);
    if (nextRange.start !== virtualRange.start || nextRange.end !== virtualRange.end) {
      setVirtualScrollTop(nextTop);
    }
  }

  function focusVirtualIndex(targetIndex: number) {
    if (targetIndex < 0 || targetIndex >= visibleCount) return;
    const scrollBody = scrollBodyRef.current;
    const effectiveHeight =
      scrollBody && scrollBody.clientHeight > 0
        ? scrollBody.clientHeight
        : virtualViewportHeight > 0
          ? virtualViewportHeight
          : DEFAULT_VIRTUAL_VIEWPORT_HEIGHT;
    const currentTop = scrollBody ? scrollBody.scrollTop : virtualScrollTop;
    const rowTop = targetIndex * TOC_ROW_STRIDE;
    const rowBottom = rowTop + TOC_ROW_HEIGHT;
    let nextTop = currentTop;
    if (rowTop < currentTop) {
      nextTop = rowTop;
    } else if (rowBottom > currentTop + effectiveHeight) {
      nextTop = Math.max(0, rowBottom - effectiveHeight);
    }
    if (scrollBody && nextTop !== currentTop) {
      scrollBody.scrollTop = nextTop;
    }
    if (nextTop !== virtualScrollTop) {
      setVirtualScrollTop(nextTop);
    }
    const existingButton = listNodeRef.current?.querySelector<HTMLButtonElement>(
      `button[data-toc-index="${targetIndex}"]`,
    );
    if (existingButton) {
      pendingFocusIndexRef.current = null;
      existingButton.focus({ preventScroll: true });
    } else {
      pendingFocusIndexRef.current = targetIndex;
    }
  }

  function handleScrubPointerDown() {
    isDraggingRef.current = true;
  }

  function handleScrubChange(value: number) {
    if (!Number.isFinite(value)) return;
    const clamped = Math.min(100, Math.max(0, value));
    if (isDraggingRef.current) {
      setDraftPercentage(clamped);
      return;
    }
    setDraftPercentage(null);
    onGoToFraction?.(clamped / 100);
  }

  function commitScrub() {
    if (!isDraggingRef.current) return;
    isDraggingRef.current = false;
    if (draftPercentage !== null) {
      const target = draftPercentage;
      setDraftPercentage(null);
      onGoToFraction?.(target / 100);
    }
  }

  function cancelScrub() {
    if (!isDraggingRef.current) return;
    isDraggingRef.current = false;
    setDraftPercentage(null);
  }

  function handleReturnToPrevious() {
    isDraggingRef.current = false;
    setDraftPercentage(null);
    onReturnToPreviousLocation?.();
  }

  function handleClearSearch() {
    setSearchQuery("");
    resetVirtualScrollPosition();
    searchInputRef.current?.focus();
  }

  function handleTOCListKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (visibleCount === 0) return;
    if (isVirtualized) {
      if (
        event.key !== "ArrowDown" &&
        event.key !== "ArrowUp" &&
        event.key !== "Home" &&
        event.key !== "End"
      ) {
        return;
      }
      const activeEl = document.activeElement;
      if (!(activeEl instanceof HTMLElement) || !listNodeRef.current?.contains(activeEl)) {
        return;
      }
      const rawIndex = activeEl.dataset.tocIndex;
      if (rawIndex === undefined) return;
      const activeIndex = Number(rawIndex);
      if (!Number.isInteger(activeIndex)) return;

      event.preventDefault();
      if (event.key === "Home") {
        focusVirtualIndex(0);
        return;
      }
      if (event.key === "End") {
        focusVirtualIndex(visibleCount - 1);
        return;
      }
      if (event.key === "ArrowUp" && activeIndex === 0 && showFilter) {
        searchInputRef.current?.focus();
        return;
      }
      const delta = event.key === "ArrowDown" ? 1 : -1;
      const nextIndex = (activeIndex + delta + visibleCount) % visibleCount;
      focusVirtualIndex(nextIndex);
      return;
    }

    handleRovingListKeyDown(event, listNodeRef.current, {
      requireActiveItem: true,
      onArrowUpFromFirst: showFilter ? () => searchInputRef.current?.focus() : undefined,
    });
  }

  function triggerLocateCurrent() {
    locateHandledRef.current = false;
    onLocateCurrent();
    if (!locateHandledRef.current && isVirtualizedRef.current) {
      locateCurrentRef.current("smooth");
    }
  }

  function handleLocateCurrent() {
    if (searchQuery) {
      setSearchQuery("");
      resetVirtualScrollPosition();
      if (pendingLocateFrameRef.current !== null) {
        window.cancelAnimationFrame(pendingLocateFrameRef.current);
      }
      pendingLocateFrameRef.current = window.requestAnimationFrame(() => {
        pendingLocateFrameRef.current = null;
        triggerLocateCurrent();
      });
      return;
    }
    triggerLocateCurrent();
  }

  const renderedEntries = isVirtualized
    ? visibleEntries.slice(virtualRange.start, virtualRange.end + 1)
    : visibleEntries;

  return (
    <ReaderSheet
      open={open}
      onClose={handleClose}
      closeOnEscape={!searchQuery}
      guardComposingEscape
      size="lg"
      headerClassName="reader-panel-header [@media(max-height:30rem)]:py-1"
      contentDataAttributes={{ "data-toc-navigation": hasNavigation ? "true" : undefined }}
      uiScheme={uiScheme}
      overlayContainer={overlayContainer}
      closeLabel={t('关闭目录')}
      title={t('目录')}
      titleAddon={
        totalCount > 0 ? (
          <span
            className="text-xs font-medium tabular-nums"
            style={{ color: surface.muted }}
            aria-live="polite"
          >
            {deferredQuery ? `${visibleCount} / ${totalCount}` : totalCount}
          </span>
        ) : null
      }
      subtitle={
        <div className="mt-1 space-y-0.5">
          <p
            className="truncate text-xs leading-5"
            style={{ color: surface.muted }}
            title={bookTitle || t('当前书籍')}
          >
            {bookTitle || t('当前书籍')}
          </p>
          {bookAuthor ? (
            <p
              className="truncate text-xs"
              style={{ color: surface.muted }}
              title={bookAuthor}
            >
              {bookAuthor}
            </p>
          ) : null}
        </div>
      }
      headerActions={
        <ActionIcon
          variant="subtle"
          size={44}
          radius="md"
          onClick={handleLocateCurrent}
          disabled={!hasCurrentChapter}
          title={locateLabel}
          aria-label={locateLabel}
          className="reader-panel-icon"
        >
          <LocateFixed className="h-4 w-4" strokeWidth={1.6} aria-hidden="true" />
        </ActionIcon>
      }
      headerExtra={
        showFilter ? (
          <div className="reader-panel-search mt-2 has-[button]:pr-0">
            <Search
              className="h-3.5 w-3.5 shrink-0"
              style={{ color: surface.muted }}
              aria-hidden="true"
            />
            <input
              ref={searchInputRef}
              type="search"
              value={searchQuery}
              onChange={(event) => {
                setSearchQuery(event.currentTarget.value);
                resetVirtualScrollPosition();
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.nativeEvent.isComposing && activeQuery) {
                  const entriesToMatch =
                    activeQuery === deferredQuery
                      ? visibleEntries
                      : flattenTOCTree(filterTOCItems(toc, activeQuery));
                  const match = findFirstMatchingTOCItem(entriesToMatch, activeQuery);
                  if (match) {
                    event.preventDefault();
                    onGoTo(match.href);
                    handleClose();
                  }
                  return;
                }
                if (event.key === "ArrowDown" && !event.nativeEvent.isComposing) {
                  if (visibleCount === 0) return;
                  if (isVirtualized) {
                    event.preventDefault();
                    focusVirtualIndex(0);
                    return;
                  }
                  const firstItem =
                    listNodeRef.current?.querySelector<HTMLButtonElement>(
                      "button:not(:disabled)",
                    );
                  if (firstItem) {
                    event.preventDefault();
                    firstItem.focus();
                  }
                }
              }}
              placeholder={t('搜索章节')}
              aria-label={t('筛选目录章节')}
            />
            {searchQuery ? (
              <button
                type="button"
                onClick={handleClearSearch}
                aria-label={t('清空章节搜索')}
                title={t('清空')}
                className="reader-panel-icon"
              >
                <X className="h-3.5 w-3.5" strokeWidth={1.6} aria-hidden="true" />
              </button>
            ) : null}
          </div>
        ) : null
      }
      onContentKeyDown={(event) => {
        if (event.key === "Escape" && !event.nativeEvent.isComposing && searchQuery) {
          event.preventDefault();
          event.stopPropagation();
          handleClearSearch();
        }
      }}
    >
      <div
        ref={setScrollBodyRef}
        onScroll={isVirtualized ? handleVirtualScroll : undefined}
        className="reader-panel-body reader-pad-x custom-scrollbar py-3"
      >
        <div
          ref={setTOCListRef}
          onKeyDown={handleTOCListKeyDown}
          data-toc-virtualized={isVirtualized ? "true" : undefined}
          className={isVirtualized ? "relative pb-2" : "space-y-0.5 pb-2"}
          style={isVirtualized ? { height: `${totalVirtualHeight}px` } : undefined}
        >
          {visibleCount > 0 ? (
            renderedEntries.map((entry, offset) => {
              const index = isVirtualized ? virtualRange.start + offset : offset;
              const isCurrent = currentChapterHref
                ? entry.item.href === currentChapterHref
                : Boolean(currentChapter) && entry.item.label === currentChapter;
              const rowStyle: CSSProperties | undefined = isVirtualized
                ? {
                    position: "absolute",
                    top: 0,
                    left: 0,
                    right: 0,
                    height: `${TOC_ROW_HEIGHT}px`,
                    transform: `translateY(${index * TOC_ROW_STRIDE}px)`,
                  }
                : undefined;
              return (
                <MemoizedReaderTOCNode
                  key={entry.key}
                  item={entry.item}
                  depth={entry.depth}
                  index={index}
                  onGoTo={handleTOCItemGoTo}
                  isCurrent={isCurrent}
                  searchQuery={deferredQuery}
                  uiScheme={uiScheme}
                  style={rowStyle}
                />
              );
            })
          ) : deferredQuery ? (
            <ReaderEmptyState
              icon={<Search className="h-4.5 w-4.5" strokeWidth={1.6} aria-hidden="true" />}
              iconTone="muted"
              title={t('未找到匹配章节')}
              description={t('试试其他关键词，或清空筛选查看全部目录')}
              uiScheme={uiScheme}
              action={
                <button
                  type="button"
                  onClick={handleClearSearch}
                  className="reader-panel-action mt-4 px-3.5 text-xs"
                >
                  {t('清空筛选')}
                </button>
              }
            />
          ) : (
            <ReaderEmptyState
              icon={<List className="h-4.5 w-4.5" strokeWidth={1.6} aria-hidden="true" />}
              paddingClassName="py-16"
              title={t('未检测到目录结构')}
              description={t('该书籍可能没有定义标准目录，仍可通过翻页阅读')}
              uiScheme={uiScheme}
            />
          )}
        </div>
      </div>

      {hasNavigation ? (
        <div className="reader-toc-navigation custom-scrollbar shrink-0 border-t py-2">
          {(prevChapter || nextChapter) ? (
            <div
              className={onGoToFraction ? "mb-2 grid grid-cols-2 gap-2" : "grid grid-cols-2 gap-2"}
            >
              <button
                type="button"
                disabled={!prevChapter}
                onClick={() => {
                  if (!prevChapter) return;
                  onGoTo(prevChapter.href);
                  handleClose();
                }}
                aria-label={prevChapter ? t('上一章：{0}', prevChapter.label) : t('已是第一章')}
                title={prevChapter ? t('上一章：{0}', prevChapter.label) : t('已是第一章')}
                className="reader-panel-secondary min-w-0 justify-start px-2 text-xs"
              >
                <ChevronLeft className="h-3.5 w-3.5 shrink-0" strokeWidth={1.7} aria-hidden="true" />
                <span className="min-w-0 truncate">
                  {prevChapter ? prevChapter.label : t('已是第一章')}
                </span>
              </button>
              <button
                type="button"
                disabled={!nextChapter}
                onClick={() => {
                  if (!nextChapter) return;
                  onGoTo(nextChapter.href);
                  handleClose();
                }}
                aria-label={nextChapter ? t('下一章：{0}', nextChapter.label) : t('已是最后一章')}
                title={nextChapter ? t('下一章：{0}', nextChapter.label) : t('已是最后一章')}
                className="reader-panel-secondary min-w-0 justify-end px-2 text-xs"
              >
                <span className="min-w-0 truncate">
                  {nextChapter ? nextChapter.label : t('已是最后一章')}
                </span>
                <ChevronRight className="h-3.5 w-3.5 shrink-0" strokeWidth={1.7} aria-hidden="true" />
              </button>
            </div>
          ) : null}

          {onGoToFraction ? (
            <>
              <div className="flex flex-wrap items-center justify-between gap-1.5">
                <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                  <span
                    className="text-xs font-medium"
                    style={{ color: surface.muted }}
                  >
                    {t('阅读进度')}
                  </span>
                  <span
                    className="font-mono text-xs font-medium tabular-nums"
                    style={{ color: surface.fg }}
                  >
                    {displayPercentage.toFixed(1)}%
                  </span>
                  {currentChapterIndex >= 0 && flatTOC.length > 0 ? (
                    <span
                      data-toc-chapter-position={`${currentChapterIndex + 1}/${flatTOC.length}`}
                      className="font-mono text-xs tabular-nums"
                      style={{ color: surface.muted }}
                    >
                      {t('第 {0} / {1} 章', currentChapterIndex + 1, flatTOC.length)}
                    </span>
                  ) : null}
                </div>

                {onReturnToPreviousLocation ? (
                  <button
                    type="button"
                    onClick={handleReturnToPrevious}
                    title={
                      hasJumpBackPercentage
                        ? t('返回跳转前位置 ({0}%)', jumpBackPercentage.toFixed(1))
                        : t('返回跳转前位置')
                    }
                    aria-label={
                      hasJumpBackPercentage
                        ? t('返回原位（跳转前 {0}%）', jumpBackPercentage.toFixed(1))
                        : t('返回原位')
                    }
                    className="reader-panel-action px-2 text-xs"
                  >
                    <Undo2
                      className="h-3.5 w-3.5 shrink-0"
                      strokeWidth={1.7}
                      aria-hidden="true"
                    />
                    <span>
                      {t('返回原位')}
                      {hasJumpBackPercentage ? (
                        <>
                          {" · "}
                          <span className="font-mono tabular-nums">
                            {jumpBackPercentage.toFixed(1)}%
                          </span>
                        </>
                      ) : null}
                    </span>
                  </button>
                ) : null}
              </div>

              <div className="flex min-h-8 items-center">
                <input
                  type="range"
                  min={0}
                  max={100}
                  step={0.5}
                  value={displayPercentage}
                  aria-label={t('跳转阅读进度')}
                  aria-valuetext={`${displayPercentage.toFixed(1)}%`}
                  onPointerDown={handleScrubPointerDown}
                  onChange={(event) =>
                    handleScrubChange(Number(event.currentTarget.value))
                  }
                  onPointerUp={commitScrub}
                  onPointerCancel={cancelScrub}
                  onTouchEnd={commitScrub}
                  onBlur={cancelScrub}
                  className="reader-range-scrubber w-full cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-4"
                  style={
                    {
                      "--scrub-progress": `${displayPercentage}%`,
                      outlineColor: uiScheme.link,
                    } as CSSProperties
                  }
                />
              </div>
            </>
          ) : null}
        </div>
      ) : null}
    </ReaderSheet>
  );
}, (prev, next) => !prev.open && !next.open);
