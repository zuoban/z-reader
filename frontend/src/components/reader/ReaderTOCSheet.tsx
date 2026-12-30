import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type RefObject,
} from "react";
import { ActionIcon } from "@mantine/core";
import "@/app/styles/mantine-buttons.css";
import { ChevronLeft, ChevronRight, List, LocateFixed, Search, Undo2, X } from "lucide-react";
import { t } from '@/locales';

import type { ThemeColors } from "@/hooks/useReaderTheme";
import type { TOCItem } from "@/lib/types";
import { getModernReaderSurface, handleRovingListKeyDown } from "@/lib/reader-ui";
import { ReaderEmptyState, ReaderSheet } from "@/components/reader/ReaderSheet";
import { MemoizedReaderTOCNode } from "@/components/reader/ReaderTOCNode";

const TOC_FILTER_THRESHOLD = 10;

function countTOCItems(items: TOCItem[]): number {
  let count = 0;
  for (const item of items) {
    count += 1;
    if (item.subitems && item.subitems.length > 0) {
      count += countTOCItems(item.subitems);
    }
  }
  return count;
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

function flattenTOCItems(items: TOCItem[]): TOCItem[] {
  const flat: TOCItem[] = [];
  for (const item of items) {
    if (item.href) {
      flat.push(item);
    }
    if (item.subitems && item.subitems.length > 0) {
      flat.push(...flattenTOCItems(item.subitems));
    }
  }
  return flat;
}

function findFirstMatchingTOCItem(items: TOCItem[], query: string): TOCItem | null {
  const flat = flattenTOCItems(items);
  if (flat.length === 0) return null;
  return flat.find((item) => item.label.toLowerCase().includes(query)) ?? flat[0];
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
  const [prevOpen, setPrevOpen] = useState(open);
  const pendingLocateFrameRef = useRef<number | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const isDraggingRef = useRef(false);

  if (open !== prevOpen) {
    setPrevOpen(open);
    if (!open) {
      if (searchQuery) {
        setSearchQuery("");
      }
      if (draftPercentage !== null) {
        setDraftPercentage(null);
      }
    }
  }

  useEffect(() => {
    if (!open) {
      isDraggingRef.current = false;
    }
  }, [open]);

  useEffect(() => {
    return () => {
      if (pendingLocateFrameRef.current !== null) {
        window.cancelAnimationFrame(pendingLocateFrameRef.current);
      }
    };
  }, []);

  const totalCount = useMemo(() => countTOCItems(toc), [toc]);
  const showFilter = totalCount > TOC_FILTER_THRESHOLD;
  const normalizedQuery = open && showFilter ? searchQuery.trim().toLowerCase() : "";
  const visibleTOC = useMemo(
    () => (normalizedQuery ? filterTOCItems(toc, normalizedQuery) : toc),
    [toc, normalizedQuery],
  );
  const visibleCount = useMemo(
    () => (normalizedQuery ? countTOCItems(visibleTOC) : totalCount),
    [normalizedQuery, visibleTOC, totalCount],
  );
  const flatTOC = useMemo(() => flattenTOCItems(toc), [toc]);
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

  const handleClose = useCallback(() => {
    if (pendingLocateFrameRef.current !== null) {
      window.cancelAnimationFrame(pendingLocateFrameRef.current);
      pendingLocateFrameRef.current = null;
    }
    isDraggingRef.current = false;
    setDraftPercentage(null);
    setSearchQuery("");
    onOpenChange(false);
  }, [onOpenChange]);

  const handleTOCItemGoTo = useCallback((href: string) => {
    onGoTo(href);
    handleClose();
  }, [onGoTo, handleClose]);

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
    searchInputRef.current?.focus();
  }

  function handleTOCListKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (visibleTOC.length === 0) return;
    handleRovingListKeyDown(event, tocListRef.current, {
      requireActiveItem: true,
      onArrowUpFromFirst: showFilter ? () => searchInputRef.current?.focus() : undefined,
    });
  }

  function handleLocateCurrent() {
    if (searchQuery) {
      setSearchQuery("");
      if (pendingLocateFrameRef.current !== null) {
        window.cancelAnimationFrame(pendingLocateFrameRef.current);
      }
      pendingLocateFrameRef.current = window.requestAnimationFrame(() => {
        pendingLocateFrameRef.current = null;
        onLocateCurrent();
      });
      return;
    }
    onLocateCurrent();
  }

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
            {normalizedQuery ? `${visibleCount} / ${totalCount}` : totalCount}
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
              onChange={(event) => setSearchQuery(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.nativeEvent.isComposing && normalizedQuery) {
                  const match = findFirstMatchingTOCItem(visibleTOC, normalizedQuery);
                  if (match) {
                    event.preventDefault();
                    onGoTo(match.href);
                    handleClose();
                  }
                  return;
                }
                if (event.key === "ArrowDown" && !event.nativeEvent.isComposing) {
                  const firstItem =
                    tocListRef.current?.querySelector<HTMLButtonElement>(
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
      <div className="reader-panel-body reader-pad-x custom-scrollbar py-3">
        <div
          ref={tocListRef}
          onKeyDown={handleTOCListKeyDown}
          className="space-y-0.5 pb-2"
        >
          {visibleTOC.length > 0 ? (
            visibleTOC.map((item, idx) => (
              <MemoizedReaderTOCNode
                key={`${item.href}-${item.label}-${idx}`}
                item={item}
                onGoTo={handleTOCItemGoTo}
                currentChapter={currentChapter}
                currentChapterHref={currentChapterHref}
                searchQuery={normalizedQuery}
                uiScheme={uiScheme}
              />
            ))
          ) : normalizedQuery ? (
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
