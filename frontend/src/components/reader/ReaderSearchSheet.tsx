import {
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from "react";
import { ChevronDown, ChevronUp, Clock, Eraser, Loader2, RotateCw, Search, Square, X } from "lucide-react";
import { t } from '@/locales';

import {
  MAX_BOOK_SEARCH_RESULTS,
  type BookSearchCallbacks,
  type BookSearchOutcome,
  type BookSearchResultItem,
} from "@/hooks/useServerReader";
import type { ThemeColors } from "@/hooks/useReaderTheme";
import { getAccessGeneration, recentSearchesKey } from "@/lib/library-access";
import { getModernReaderSurface, handleRovingListKeyDown } from "@/lib/reader-ui";
import { useReaderSheetJump } from "@/hooks/useReaderSheetJump";
import { ReaderEmptyState, ReaderSheet, ReaderSheetJumpStatus } from "@/components/reader/ReaderSheet";

export interface ReaderSearchSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  bookTitle?: string;
  uiScheme: ThemeColors;
  overlayContainer?: HTMLElement | null;
  onSearch: (
    query: string,
    callbacks?: BookSearchCallbacks,
    signal?: AbortSignal,
  ) => Promise<BookSearchOutcome>;
  onClearSearch: () => void;
  onSelectResult: (cfi: string, signal: AbortSignal) => Promise<void> | void;
}

interface SearchResultGroup {
  sectionLabel: string;
  items: Array<{ item: BookSearchResultItem; index: number }>;
}

const MAX_RECENT_SEARCHES = 5;
const MAX_QUERY_CHARS = 200;

function validSearchTerm(term: string) {
  return term.length <= MAX_QUERY_CHARS * 2 && !term.includes("\0") &&
    Array.from(term).length <= MAX_QUERY_CHARS;
}

function readRecentSearches(key: string): string[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.sessionStorage.getItem(key);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const items: string[] = [];
    for (const entry of parsed) {
      if (typeof entry !== "string") continue;
      const normalized = entry.trim();
      if (!normalized || !validSearchTerm(normalized) || seen.has(normalized)) continue;
      seen.add(normalized);
      items.push(normalized);
      if (items.length >= MAX_RECENT_SEARCHES) break;
    }
    return items;
  } catch {
    return [];
  }
}

function writeRecentSearches(key: string, items: string[]) {
  if (typeof window === "undefined") return;
  try {
    if (items.length) window.sessionStorage.setItem(key, JSON.stringify(items));
    else window.sessionStorage.removeItem(key);
  } catch {
    // Ignore storage failures in restricted contexts.
  }
}

interface SearchResultsState {
  results: BookSearchResultItem[];
  groupedResults: SearchResultGroup[];
}

const EMPTY_SEARCH_RESULTS: SearchResultsState = {
  results: [],
  groupedResults: [],
};

function appendSearchResults(
  prev: SearchResultsState,
  batch: BookSearchResultItem[],
): SearchResultsState {
  if (batch.length === 0) return prev;
  const startIndex = prev.results.length;
  const results = prev.results.concat(batch);
  const groupedResults = prev.groupedResults.slice();
  let lastGroup = groupedResults[groupedResults.length - 1];
  let lastGroupCloned = false;

  for (let i = 0; i < batch.length; i += 1) {
    const item = batch[i];
    const entry = { item, index: startIndex + i };
    if (lastGroup && lastGroup.sectionLabel === item.sectionLabel) {
      if (!lastGroupCloned) {
        lastGroup = {
          sectionLabel: lastGroup.sectionLabel,
          items: lastGroup.items.slice(),
        };
        groupedResults[groupedResults.length - 1] = lastGroup;
        lastGroupCloned = true;
      }
      lastGroup.items.push(entry);
    } else {
      lastGroup = {
        sectionLabel: item.sectionLabel,
        items: [entry],
      };
      groupedResults.push(lastGroup);
      lastGroupCloned = true;
    }
  }

  return { results, groupedResults };
}

export const ReaderSearchSheet = memo(function ReaderSearchSheet({
  open,
  onOpenChange,
  bookTitle = "",
  uiScheme,
  overlayContainer,
  onSearch,
  onClearSearch,
  onSelectResult,
}: ReaderSearchSheetProps) {
  const surface = getModernReaderSurface(uiScheme);

  const [query, setQuery] = useState("");
  const [searchResults, setSearchResults] = useState<SearchResultsState>(EMPTY_SEARCH_RESULTS);
  const { results, groupedResults } = searchResults;
  const [isSearching, setIsSearching] = useState(false);
  const [progress, setProgress] = useState(0);
  const [submittedQuery, setSubmittedQuery] = useState("");
  const [searchStopped, setSearchStopped] = useState(false);
  const [truncated, setTruncated] = useState(false);
  const [unsupported, setUnsupported] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [activeCfi, setActiveCfi] = useState<string | null>(null);
  const [generation] = useState(getAccessGeneration);
  const historyKey = recentSearchesKey(generation);
  const [recentSearches, setRecentSearches] = useState(() => readRecentSearches(historyKey));

  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const abortControllerRef = useRef<AbortController | null>(null);

  const abortActiveSearch = useCallback(() => {
    const controller = abortControllerRef.current;
    abortControllerRef.current = null;
    controller?.abort();
  }, []);

  useEffect(() => abortActiveSearch, [abortActiveSearch]);

  useEffect(() => {
    if (!open) return;

    const frame = window.requestAnimationFrame(() => {
      inputRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open]);

  const { jump, pending, retry, reset } = useReaderSheetJump(open, onSelectResult);

  const handleClose = useCallback(() => {
    reset();
    onOpenChange(false);
  }, [onOpenChange, reset]);

  const handleStopSearch = useCallback(() => {
    abortActiveSearch();
    setIsSearching(false);
    setSearchStopped(true);
  }, [abortActiveSearch]);

  const resetSearchState = useCallback(() => {
    reset();
    abortActiveSearch();
    onClearSearch();
    setIsSearching(false);
    setSearchResults(EMPTY_SEARCH_RESULTS);
    setProgress(0);
    setSubmittedQuery("");
    setSearchStopped(false);
    setTruncated(false);
    setUnsupported(false);
    setSearchError(null);
    setActiveCfi(null);
  }, [abortActiveSearch, onClearSearch, reset]);

  const handleClearQuery = useCallback(() => {
    resetSearchState();
    setQuery("");
    inputRef.current?.focus();
  }, [resetSearchState]);

  const handleClearHighlights = useCallback(() => {
    resetSearchState();
    inputRef.current?.focus();
  }, [resetSearchState]);

  const handleClearRecentSearches = useCallback(() => {
    setRecentSearches([]);
    writeRecentSearches(historyKey, []);
  }, [historyKey]);

  const runSearch = useCallback(
    async (rawQuery: string) => {
      if (generation !== getAccessGeneration()) return;
      const trimmed = rawQuery.trim();

      if (!trimmed) {
        resetSearchState();
        return;
      }
      if (!validSearchTerm(trimmed)) {
        resetSearchState();
        setSearchError(t('请输入不超过 200 个字符的有效关键词'));
        return;
      }
      reset();
      abortActiveSearch();

      const next = [trimmed, ...recentSearches.filter((item) => item !== trimmed)]
        .slice(0, MAX_RECENT_SEARCHES);
      writeRecentSearches(historyKey, next);
      setRecentSearches(next);

      const controller = new AbortController();
      abortControllerRef.current = controller;
      const isCurrent = () => abortControllerRef.current === controller &&
        !controller.signal.aborted && generation === getAccessGeneration();

      setIsSearching(true);
      setSubmittedQuery(trimmed);
      setSearchStopped(false);
      setSearchResults(EMPTY_SEARCH_RESULTS);
      setProgress(0);
      setTruncated(false);
      setUnsupported(false);
      setSearchError(null);
      setActiveCfi(null);

      try {
        const outcome = await onSearch(
          trimmed,
          {
            onProgress: (value) => {
              if (!isCurrent()) return;
              setProgress(value);
            },
            onResults: (batch) => {
              if (!isCurrent()) return;
              setSearchResults((prev) => appendSearchResults(prev, batch));
            },
          },
          controller.signal,
        );

        if (!isCurrent()) return;

        setUnsupported(!outcome.supported);
        setTruncated(Boolean(outcome.truncated));
        if (outcome.skippedSections) {
          setSearchError(t('有 {0} 个章节或页面未能搜索，请重试', outcome.skippedSections));
        }
        if (outcome.supported) {
          setProgress(1);
        }
      } catch {
        if (!isCurrent()) return;
        setSearchError(t('搜索失败，请稍后重试'));
      } finally {
        if (abortControllerRef.current === controller) {
          abortControllerRef.current = null;
          setIsSearching(false);
        }
      }
    },
    [abortActiveSearch, generation, historyKey, onSearch, recentSearches, reset, resetSearchState],
  );

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void runSearch(query);
  }

  function handleListKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (results.length === 0) return;
    handleRovingListKeyDown(event, listRef.current, {
      requireActiveItem: true,
      onArrowUpFromFirst: () => inputRef.current?.focus(),
    });
  }

  const progressPercent = Math.round(Math.max(0, Math.min(progress, 1)) * 100);
  const summaryText = searchStopped
    ? t('已停止，找到 {0} 处匹配', results.length)
    : truncated
      ? t('已显示前 {0} 处匹配', results.length || MAX_BOOK_SEARCH_RESULTS)
      : t('找到 {0} 处匹配', results.length);
  const activeIndex = activeCfi
    ? results.findIndex((item) => item.cfi === activeCfi)
    : -1;

  const handleStepResult = useCallback(
    (delta: -1 | 1) => {
      if (results.length === 0) return;
      const nextIndex =
        activeIndex === -1
          ? delta > 0
            ? 0
            : results.length - 1
          : (activeIndex + delta + results.length) % results.length;
      const target = results[nextIndex];
      if (!target) return;
      void jump(target.cfi, () => {
        setActiveCfi(target.cfi);
        listRef.current
          ?.querySelector<HTMLButtonElement>(`[data-search-index="${nextIndex}"]`)
          ?.scrollIntoView?.({ block: "nearest" });
      });
    },
    [activeIndex, jump, results],
  );

  function retrySearch() {
    setQuery(submittedQuery);
    void runSearch(submittedQuery);
  }

  return (
    <ReaderSheet
      open={open}
      onClose={handleClose}
      closeOnEscape={!query}
      guardComposingEscape
      size="lg"
      uiScheme={uiScheme}
      overlayContainer={overlayContainer}
      closeLabel={t('关闭书内搜索')}
      title={t('书内搜索')}
      subtitle={
        <p
          className="mt-1 truncate text-xs leading-5"
          style={{ color: surface.muted }}
          title={bookTitle || t('当前书籍')}
        >
          {bookTitle || t('当前书籍')}
        </p>
      }
      headerExtra={
        <>
          <form
            onSubmit={handleSubmit}
            className="mt-3 flex items-center gap-2"
            role="search"
          >
            <div className="reader-panel-search min-w-0 flex-1 has-[button]:pr-0">
              <Search
                className="h-4 w-4 shrink-0 opacity-60"
                strokeWidth={1.6}
                aria-hidden="true"
              />
              <input
                ref={inputRef}
                data-autofocus
                type="search"
                value={query}
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  if (value) setQuery(value);
                  else handleClearQuery();
                }}
                onKeyDown={(event) => {
                  if (
                    event.key === "ArrowDown" &&
                    !event.nativeEvent.isComposing
                  ) {
                    const firstItem =
                      listRef.current?.querySelector<HTMLButtonElement>(
                        "button:not(:disabled)",
                      );
                    if (firstItem) {
                      event.preventDefault();
                      firstItem.focus();
                    }
                  }
                }}
                placeholder={t('输入关键词搜索全书')}
                aria-label={t('书内全文搜索')}
              />
              {query ? (
                <button
                  type="button"
                  onClick={handleClearQuery}
                  aria-label={t('清空搜索词')}
                  title={t('清空')}
                  className="reader-panel-icon"
                >
                  <X
                    className="h-3.5 w-3.5"
                    strokeWidth={1.6}
                    aria-hidden="true"
                  />
                </button>
              ) : null}
            </div>

            {isSearching ? (
              <button
                type="button"
                onClick={handleStopSearch}
                className="reader-panel-secondary px-3 text-xs"
              >
                <Square
                  className="h-3.5 w-3.5 shrink-0 fill-current"
                  strokeWidth={1.6}
                  aria-hidden="true"
                />
                <span>{t('停止')}</span>
              </button>
            ) : (
              <button
                type="submit"
                disabled={!query.trim()}
                className="reader-panel-action px-3 text-xs"
              >
                <span>{t('搜索')}</span>
              </button>
            )}
          </form>

          {isSearching && (
            <div className="mt-2.5 space-y-1.5" aria-live="polite">
              <div
                className="flex items-center justify-between text-xs"
                style={{ color: surface.muted }}
              >
                <span className="inline-flex items-center gap-1.5">
                  <Loader2
                    className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none"
                    strokeWidth={1.6}
                    aria-hidden="true"
                  />
                  <span>
                    {t('正在搜索…')}{" "}
                    {results.length > 0 ? t('已找到 {0} 处', results.length) : ""}
                  </span>
                </span>
                <span className="tabular-nums">{progressPercent}%</span>
              </div>
              <div
                role="progressbar"
                aria-label={t('搜索进度')}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={progressPercent}
                className="h-1 w-full overflow-hidden rounded-full"
                style={{
                  background:
                    "color-mix(in srgb, var(--reader-panel-hover) 80%, transparent)",
                }}
              >
                <div
                  className="h-full rounded-full"
                  style={{
                    width: `${progressPercent}%`,
                    background: "var(--reader-panel-accent)",
                  }}
                />
              </div>
            </div>
          )}

          {!isSearching && results.length > 0 && (
            <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
              <div role="status" className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-1">
                <span className="text-xs font-medium tabular-nums" style={{ color: surface.muted }}>
                  {summaryText}
                </span>
                {activeIndex >= 0 && (
                  <span
                    className="shrink-0 text-xs tabular-nums text-[var(--reader-panel-muted)]"
                  >
                    {activeIndex + 1} / {results.length}
                  </span>
                )}
              </div>
              <div className="ml-auto flex shrink-0 items-center gap-2">
                {results.length > 1 && (
                  <div
                    role="group"
                    aria-label={t('切换匹配结果')}
                    className="inline-flex items-center gap-0.5"
                  >
                    <button
                      type="button"
                      disabled={pending}
                      onClick={() => handleStepResult(-1)}
                      aria-label={t('上一处匹配')}
                      title={t('上一处匹配 (Shift+F3)')}
                      className="reader-panel-icon"
                    >
                      <ChevronUp className="size-4" strokeWidth={1.5} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      disabled={pending}
                      onClick={() => handleStepResult(1)}
                      aria-label={t('下一处匹配')}
                      title={t('下一处匹配 (F3)')}
                      className="reader-panel-icon"
                    >
                      <ChevronDown className="size-4" strokeWidth={1.5} aria-hidden="true" />
                    </button>
                  </div>
                )}
                <button
                  type="button"
                  onClick={handleClearHighlights}
                  className="reader-panel-secondary px-2 text-xs"
                >
                  <Eraser
                    className="h-3.5 w-3.5 shrink-0"
                    strokeWidth={1.6}
                    aria-hidden="true"
                  />
                  <span>{t('清除高亮')}</span>
                </button>
              </div>
            </div>
          )}
          <ReaderSheetJumpStatus pending={pending} retry={retry} />
        </>
      }
      onContentKeyDown={(event) => {
        if (
          event.key === "F3" &&
          !event.nativeEvent.isComposing &&
          !isSearching &&
          results.length > 0
        ) {
          event.preventDefault();
          event.stopPropagation();
          handleStepResult(event.shiftKey ? -1 : 1);
          return;
        }
        if (
          event.key === "Escape" &&
          !event.nativeEvent.isComposing &&
          query
        ) {
          event.preventDefault();
          event.stopPropagation();
          handleClearQuery();
        }
      }}
    >
      <div className="reader-panel-body reader-pad-x custom-scrollbar py-3">
        {searchError && results.length > 0 && (
          <div role="status" className="mb-3 flex items-center justify-between gap-2 text-sm">
            <span>{searchError}</span>
            <button type="button" className="reader-panel-secondary" onClick={retrySearch}>
              {t('重试')}
            </button>
          </div>
        )}
        {results.length > 0 ? (
          <div
            ref={listRef}
            onKeyDown={handleListKeyDown}
            className="space-y-3 pb-3"
          >
            {groupedResults.map((group, groupIndex) => (
              <section
                key={`${group.sectionLabel}-${groupIndex}`}
                className="space-y-1"
              >
                {group.sectionLabel ? (
                  <h3
                    className="sticky top-0 z-10 flex items-center justify-between gap-2 border-b px-2 py-2 text-xs font-medium"
                    style={{
                      color: surface.muted,
                      borderColor: "var(--reader-panel-rule)",
                      background: "var(--reader-panel-bg)",
                    }}
                    title={group.sectionLabel}
                  >
                    <span className="min-w-0 truncate">{group.sectionLabel}</span>
                    <span className="shrink-0 font-mono text-xs tabular-nums">
                      {group.items.length}
                    </span>
                  </h3>
                ) : null}
                <div className="space-y-0.5">
                  {group.items.map(({ item, index }) => {
                    const isActive = activeCfi === item.cfi;
                    const excerptText = `${item.excerpt.pre}${item.excerpt.match}${item.excerpt.post}`;
                    const ariaLabel = item.sectionLabel
                      ? t('跳转到 {0}：{1}', item.sectionLabel, excerptText)
                      : t('跳转到匹配结果 {0}：{1}', index + 1, excerptText);

                    return (
                      <button
                        key={`${item.cfi}-${index}`}
                        type="button"
                        data-search-index={index}
                        aria-label={ariaLabel}
                        aria-current={isActive ? "true" : undefined}
                        data-current-chapter={isActive ? "true" : undefined}
                        className="reader-panel-item w-full flex-col items-stretch px-3 py-2"
                        disabled={pending}
                        onClick={() => void jump(item.cfi, () => {
                          setActiveCfi(item.cfi);
                          onOpenChange(false);
                        })}
                      >
                        <p
                          className="text-sm leading-6 wrap-anywhere"
                          style={{ color: surface.fg }}
                        >
                          {item.excerpt.pre}
                          {item.excerpt.match ? (
                            <mark className="reader-search-mark">
                              {item.excerpt.match}
                            </mark>
                          ) : null}
                          {item.excerpt.post}
                        </p>
                      </button>
                    );
                  })}
                </div>
              </section>
            ))}
          </div>
        ) : isSearching ? (
          <div className="flex flex-col items-center justify-center px-6 py-14 text-center">
            <Loader2
              className="mb-3 h-5 w-5 animate-spin motion-reduce:animate-none"
              style={{ color: surface.muted }}
              strokeWidth={1.6}
              aria-hidden="true"
            />
            <p
              className="text-sm font-medium"
              style={{ color: surface.fg }}
            >
              {t('正在全书范围内搜索…')}
            </p>
          </div>
        ) : unsupported ? (
          <ReaderEmptyState
            icon={<Search className="h-4.5 w-4.5" strokeWidth={1.6} aria-hidden="true" />}
            iconTone="muted"
            descriptionWidthClassName="max-w-[18rem]"
            title={t('当前书籍暂不支持全文搜索')}
            description={t('部分扫描版或非文本格式暂无法索引正文内容')}
            uiScheme={uiScheme}
          />
        ) : searchStopped ? (
          <ReaderEmptyState
            icon={<Square className="size-4" strokeWidth={1.6} aria-hidden="true" />}
            iconTone="muted"
            title={t('已停止搜索')}
            description={t('停止前尚未找到匹配内容')}
            uiScheme={uiScheme}
            action={
              <button
                type="button"
                onClick={retrySearch}
                className="reader-panel-action mt-4 px-3.5 text-xs"
              >
                {t('重新搜索')}
              </button>
            }
          />
        ) : searchError ? (
          <ReaderEmptyState
            icon={<Search className="h-4.5 w-4.5" strokeWidth={1.6} aria-hidden="true" />}
            iconTone="muted"
            title={searchError}
            description={submittedQuery ? t('请检查书籍状态或稍后再试') : t('请修改关键词后再搜索')}
            uiScheme={uiScheme}
            action={submittedQuery && (
              <button
                type="button"
                onClick={retrySearch}
                className="reader-panel-action mt-4 px-3.5 text-xs"
              >
                <RotateCw className="h-3.5 w-3.5 shrink-0" strokeWidth={1.6} aria-hidden="true" />
                <span>{t('重试搜索')}</span>
              </button>
            )}
          />
        ) : submittedQuery ? (
          <ReaderEmptyState
            icon={<Search className="h-4.5 w-4.5" strokeWidth={1.6} aria-hidden="true" />}
            iconTone="muted"
            title={t('未找到匹配内容')}
            description={t('试试更换其他关键词，或缩短搜索词组')}
            uiScheme={uiScheme}
          />
        ) : (
          <ReaderEmptyState
            icon={<Search className="h-4.5 w-4.5" strokeWidth={1.6} aria-hidden="true" />}
            descriptionWidthClassName="max-w-[18rem]"
            title={t('输入关键词在全书范围内搜索')}
            description={t('按回车开始搜索，点击结果即可跳转并高亮正文')}
            uiScheme={uiScheme}
            action={
              recentSearches.length > 0 && generation === getAccessGeneration() ? (
                <div className="mt-5 w-full max-w-sm space-y-2 text-left">
                  <div className="flex items-center justify-between gap-2">
                    <span
                      className="inline-flex items-center gap-1 text-xs font-medium"
                      style={{ color: surface.muted }}
                    >
                      <Clock className="h-3 w-3 shrink-0" strokeWidth={1.6} aria-hidden="true" />
                      <span>{t('最近搜索')}</span>
                    </span>
                    <button
                      type="button"
                      onClick={handleClearRecentSearches}
                      aria-label={t('清空最近搜索')}
                      className="cursor-pointer rounded px-1.5 py-0.5 text-xs font-medium transition-opacity hover:opacity-100 focus-visible:outline-2 focus-visible:outline-offset-2"
                      style={{ color: surface.muted, outlineColor: uiScheme.link }}
                    >
                      {t('清空记录')}
                    </button>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {recentSearches.map((term) => (
                      <button
                        key={term}
                        type="button"
                        onClick={() => {
                          setQuery(term);
                          void runSearch(term);
                        }}
                        className="reader-settings-option inline-flex max-w-full items-center rounded-full border px-2.5 py-1 text-xs"
                        style={{
                          borderColor: surface.hairline,
                          color: surface.fg,
                        }}
                      >
                        <span className="truncate">{term}</span>
                      </button>
                    ))}
                  </div>
                </div>
              ) : undefined
            }
          />
        )}
      </div>
    </ReaderSheet>
  );
}, (prev, next) => !prev.open && !next.open);
