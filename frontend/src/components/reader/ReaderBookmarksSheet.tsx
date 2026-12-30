import { memo, useEffect, useId, useMemo, useRef, useState } from "react";
import { ActionIcon, Menu } from "@mantine/core";
import "@/app/styles/mantine-buttons.css";
import "@mantine/core/styles/Popover.layer.css";
import "@mantine/core/styles/Menu.layer.css";
import {
  Bookmark,
  BookmarkPlus,
  Copy,
  Download,
  Loader2,
  Pencil,
  Search,
  Trash2,
  X,
} from "lucide-react";
import { toast } from "@/lib/toast";
import { locale, t } from '@/locales';

import { HighlightedText } from "@/components/HighlightedText";
import type { ThemeColors } from "@/hooks/useReaderTheme";
import { AnnotationMarkPicker } from "@/components/reader/AnnotationMarkPicker";
import type { Bookmark as ReaderBookmark, BookmarkMark } from "@/lib/api";
import { annotationStyles } from "@/lib/reader-annotations";
import {
  buildBookmarksMarkdownFilename,
  downloadMarkdownFile,
  formatBookmarksAsMarkdown,
} from "@/lib/bookmarks-export";
import { getModernReaderSurface } from "@/lib/reader-ui";
import { useReaderSheetJump } from "@/hooks/useReaderSheetJump";
import { ReaderEmptyState, ReaderSheet, ReaderSheetJumpStatus } from "@/components/reader/ReaderSheet";

interface ReaderBookmarksSheetProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  bookmarks: ReaderBookmark[];
  currentCFI?: string;
  bookTitle?: string;
  bookAuthor?: string | null;
  uiScheme: ThemeColors;
  overlayContainer?: HTMLElement | null;
  canCreate: boolean;
  isSaving: boolean;
  onCreate: () => void;
  onGoTo: (bookmark: ReaderBookmark, signal: AbortSignal) => Promise<void> | void;
  onDelete: (bookmarkId: string) => void;
  onUpdateNote?: (bookmarkId: string, note: string, mark?: BookmarkMark) => Promise<boolean> | void;
}

function formatPercent(value: number) {
  return `${Math.max(0, Math.min(value, 100)).toFixed(1)}%`;
}

function formatDate(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";

  const now = new Date();
  const diffMs = now.getTime() - date.getTime();

  if (diffMs < 60_000) return t('刚刚');
  if (diffMs < 3_600_000) return t('{0}分钟前', Math.floor(diffMs / 60_000));
  if (diffMs < 86_400_000) return t('{0}小时前', Math.floor(diffMs / 3_600_000));

  const startOfToday = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
  );
  const startOfTargetDay = new Date(
    date.getFullYear(),
    date.getMonth(),
    date.getDate(),
  );
  const dayDiff = Math.round(
    (startOfToday.getTime() - startOfTargetDay.getTime()) / 86_400_000,
  );

  if (dayDiff === 1) return t('昨天');
  if (dayDiff === 2) return t('前天');
  if (dayDiff < 7) return t('{0}天前', dayDiff);

  const sameYear = now.getFullYear() === date.getFullYear();
  return date.toLocaleDateString(locale, sameYear
    ? {
        month: "2-digit",
        day: "2-digit",
      }
    : {
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      });
}

export const ReaderBookmarksSheet = memo(function ReaderBookmarksSheet({
  open,
  onOpenChange,
  bookmarks,
  currentCFI,
  bookTitle = "",
  bookAuthor,
  uiScheme,
  overlayContainer,
  canCreate,
  isSaving,
  onCreate,
  onGoTo,
  onDelete,
  onUpdateNote,
}: ReaderBookmarksSheetProps) {
  const surface = getModernReaderSurface(uiScheme);
  const [sortBy, setSortBy] = useState<"recent" | "position">("recent");
  const [notesOnly, setNotesOnly] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [exportOpen, setExportOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftNote, setDraftNote] = useState("");
  const [draftMark, setDraftMark] = useState<BookmarkMark>();
  const [isUpdatingNote, setIsUpdatingNote] = useState(false);
  const [saveError, setSaveError] = useState(false);
  const [discardTarget, setDiscardTarget] = useState<"editor" | "sheet" | null>(null);
  const [prevOpen, setPrevOpen] = useState(open);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const exportButtonRef = useRef<HTMLButtonElement>(null);
  const editSessionRef = useRef(0);
  const returnFocusId = useRef<string | null>(null);
  const keepEditingRef = useRef<HTMLButtonElement>(null);
  const editButtonPrefix = useId();
  const editingBookmark = editingId === null ? undefined : bookmarks.find((item) => item.id === editingId);
  const isDirty = Boolean(editingBookmark && (
    draftNote.trim() !== (editingBookmark.note ?? "").trim() || draftMark !== editingBookmark.mark
  ));
  const { jump, pending, retry, reset } = useReaderSheetJump(open, onGoTo);

  function handleJump(bookmark: ReaderBookmark) {
    void jump(bookmark, () => onOpenChange(false));
  }

  if (open !== prevOpen) {
    setPrevOpen(open);
    if (!open) {
      if (editingId !== null) {
        setEditingId(null);
        setDraftNote("");
        setIsUpdatingNote(false);
        setDiscardTarget(null);
        setSaveError(false);
      }
      if (exportOpen) {
        setExportOpen(false);
      }
      if (notesOnly) {
        setNotesOnly(false);
      }
      if (searchQuery) {
        setSearchQuery("");
      }
    }
  }

  if (editingId !== null && !editingBookmark) {
    setEditingId(null);
    setDraftNote("");
    setIsUpdatingNote(false);
    setDiscardTarget(null);
    setSaveError(false);
  }

  useEffect(() => {
    if (!open || editingId === null) {
      editSessionRef.current += 1;
      if (!open) returnFocusId.current = null;
      const id = returnFocusId.current;
      if (id !== null) {
        returnFocusId.current = null;
        (document.getElementById(`${editButtonPrefix}-${id}`) ?? searchInputRef.current)?.focus();
      }
      return;
    }
    const el = textareaRef.current;
    if (!el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  }, [open, editingId, editButtonPrefix]);

  useEffect(() => {
    if (discardTarget !== null) keepEditingRef.current?.focus();
  }, [discardTarget]);

  const notedCount = useMemo(
    () => bookmarks.filter((item) => Boolean(item.note?.trim())).length,
    [bookmarks],
  );
  const effectiveNotesOnly = notesOnly && notedCount > 0;
  const normalizedQuery = searchQuery.trim().toLowerCase();
  const isFiltering = Boolean(normalizedQuery || effectiveNotesOnly);

  const sortedBookmarks = useMemo(() => {
    const filtered = bookmarks.filter((item) => {
      if (effectiveNotesOnly && !item.note?.trim()) return false;
      if (!normalizedQuery) return true;
      return (
        (item.chapter || "").toLowerCase().includes(normalizedQuery) ||
        (item.quote || "").toLowerCase().includes(normalizedQuery) ||
        (item.note || "").toLowerCase().includes(normalizedQuery)
      );
    });

    return filtered.sort((left, right) => {
      if (sortBy === "position" && left.percentage !== right.percentage) {
        return left.percentage - right.percentage;
      }
      const leftTime = new Date(left.created_at).getTime();
      const rightTime = new Date(right.created_at).getTime();

      if (Number.isNaN(leftTime) || Number.isNaN(rightTime)) return 0;
      return rightTime - leftTime;
    });
  }, [bookmarks, effectiveNotesOnly, normalizedQuery, sortBy]);

  function handleStartEdit(bookmark: ReaderBookmark) {
    editSessionRef.current += 1;
    setEditingId(bookmark.id);
    setDraftNote(bookmark.note ?? "");
    setDraftMark(bookmark.mark);
    setIsUpdatingNote(false);
    setSaveError(false);
  }

  function finishEditing(restoreFocus: boolean) {
    editSessionRef.current += 1;
    returnFocusId.current = restoreFocus ? editingId : null;
    setEditingId(null);
    setDraftNote("");
    setIsUpdatingNote(false);
    setDiscardTarget(null);
    setSaveError(false);
  }

  function handleClose(target: "editor" | "sheet") {
    if (isUpdatingNote) return;
    if (isDirty) {
      setDiscardTarget(target);
      return;
    }
    if (target === "editor") {
      finishEditing(true);
      return;
    }
    reset();
    onOpenChange(false);
  }

  function keepEditing() {
    setDiscardTarget(null);
    textareaRef.current?.focus();
  }

  async function handleSaveNote(bookmarkId: string) {
    if (!onUpdateNote || !isDirty || isUpdatingNote || discardTarget) return;
    const session = editSessionRef.current;
    setIsUpdatingNote(true);
    setSaveError(false);
    try {
      const result = draftMark
        ? await onUpdateNote(bookmarkId, draftNote, draftMark)
        : await onUpdateNote(bookmarkId, draftNote);
      if (editSessionRef.current !== session) return;
      if (result !== false) {
        finishEditing(true);
        return;
      }
      setSaveError(true);
    } catch {
      if (editSessionRef.current === session) setSaveError(true);
    } finally {
      if (editSessionRef.current === session) {
        setIsUpdatingNote(false);
        textareaRef.current?.focus();
      }
    }
  }

  function handleExportMarkdown() {
    const markdown = formatBookmarksAsMarkdown(
      { title: bookTitle, author: bookAuthor },
      bookmarks,
    );
    const filename = buildBookmarksMarkdownFilename(bookTitle);
    downloadMarkdownFile(filename, markdown);
    toast.success(t('已导出 Markdown 书签'));
  }

  async function handleCopyMarkdown() {
    const markdown = formatBookmarksAsMarkdown(
      { title: bookTitle, author: bookAuthor },
      bookmarks,
    );

    try {
      const { copyTextWithFallback } = await import("@/hooks/reader/codeBlocks");
      const copied = await copyTextWithFallback(markdown);
      if (!copied) {
        toast.error(t('复制失败，请重试'));
        return;
      }
      toast.success(t('已复制 Markdown 书签'));
    } catch {
      toast.error(t('复制失败，请重试'));
    }
  }

  return (
    <ReaderSheet
      open={open}
      onClose={() => handleClose("sheet")}
      closeOnEscape={!editingBookmark && !searchQuery && !exportOpen}
      guardComposingEscape
      size="md"
      headerClassName="reader-panel-header [@media(max-height:30rem)]:py-1"
      uiScheme={uiScheme}
      overlayContainer={overlayContainer}
      closeLabel={t('关闭书签')}
      title={t('书签')}
      titleAddon={
        editingBookmark ? (
          <span className="text-xs text-[var(--reader-panel-muted)]">
            {editingBookmark.quote ? t('编辑标注') : t('编辑笔记')}
          </span>
        ) : bookmarks.length > 0 ? (
          <span
            className="text-xs font-medium tabular-nums"
            style={{ color: surface.muted }}
            aria-live="polite"
          >
            {isFiltering ? `${sortedBookmarks.length} / ${bookmarks.length}` : bookmarks.length}
          </span>
        ) : null
      }
      onContentKeyDown={(event) => {
        if (event.key !== "Escape" || event.nativeEvent.isComposing || event.defaultPrevented) return;
        if (!exportOpen && !editingBookmark && !searchQuery) return;
        event.preventDefault();
        event.stopPropagation();
        if (exportOpen) {
          setExportOpen(false);
          exportButtonRef.current?.focus();
        } else if (discardTarget) keepEditing();
        else if (editingBookmark) handleClose("editor");
        else {
          setSearchQuery("");
          searchInputRef.current?.focus();
        }
      }}
      subtitle={
        <div className="mt-1 space-y-0.5">
          <p
            className="truncate text-xs leading-5"
            style={{ color: surface.muted }}
            title={bookTitle || t('当前书籍')}
          >
            {bookTitle || t('当前书籍')}
          </p>
        </div>
      }
      headerActions={!editingBookmark && (
        <>
          {bookmarks.length > 0 && (
            <Menu
              opened={exportOpen}
              onChange={setExportOpen}
              closeOnEscape={false}
              withinPortal={false}
              position="bottom-end"
              width={184}
              offset={4}
            >
              <Menu.Target>
                <ActionIcon
                  ref={exportButtonRef}
                  type="button"
                  variant="subtle"
                  className="reader-panel-icon"
                  aria-label={t('书签导出')}
                  title={t('导出或复制书签')}
                >
                  <Download className="size-4" strokeWidth={1.6} aria-hidden="true" />
                </ActionIcon>
              </Menu.Target>
              <Menu.Dropdown className="reader-bookmark-menu">
                <Menu.Item
                  onClick={handleExportMarkdown}
                  leftSection={<Download className="size-4" strokeWidth={1.6} aria-hidden="true" />}
                >
                  {t('导出 Markdown')}
                </Menu.Item>
                <Menu.Item
                  onClick={() => void handleCopyMarkdown()}
                  leftSection={<Copy className="size-4" strokeWidth={1.6} aria-hidden="true" />}
                >
                  {t('复制 Markdown')}
                </Menu.Item>
              </Menu.Dropdown>
            </Menu>
          )}
          <button
            type="button"
            onClick={onCreate}
            disabled={!canCreate || isSaving}
            aria-busy={isSaving || undefined}
            title={canCreate ? t('添加当前位置为书签') : t('当前位置尚未就绪')}
            aria-label={t('添加当前书签')}
            className="reader-panel-action"
          >
            {isSaving ? (
              <Loader2
                className="h-4 w-4 shrink-0 animate-spin motion-reduce:animate-none"
                strokeWidth={1.6}
                aria-hidden="true"
              />
            ) : (
              <BookmarkPlus className="h-4 w-4 shrink-0" strokeWidth={1.6} aria-hidden="true" />
            )}
            <span>{isSaving ? t('保存中…') : t('添加')}</span>
          </button>
        </>
      )}
      headerExtra={
        !editingBookmark && bookmarks.length > 0 ? (
          <div className="mt-2.5 space-y-2">
            <div className="reader-panel-search has-[button]:pr-0">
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
                  if (
                    event.key === "Enter" &&
                    !event.nativeEvent.isComposing &&
                    normalizedQuery &&
                    sortedBookmarks.length > 0
                  ) {
                    event.preventDefault();
                    handleJump(sortedBookmarks[0]);
                  }
                }}
                placeholder={t('搜索章节、摘录或笔记')}
                aria-label={t('搜索书签')}
              />
              {searchQuery ? (
                <button
                  type="button"
                  onClick={() => {
                    setSearchQuery("");
                    searchInputRef.current?.focus();
                  }}
                  aria-label={t('清空书签搜索')}
                  title={t('清空')}
                  className="reader-panel-icon"
                >
                  <X className="h-3.5 w-3.5" strokeWidth={1.6} aria-hidden="true" />
                </button>
              ) : null}
            </div>
            {(bookmarks.length > 1 || notedCount > 0) && (
              <div className="flex flex-wrap items-center justify-between gap-2">
                {bookmarks.length > 1 ? (
                  <div
                    role="group"
                    aria-label={t('书签排序')}
                    className="inline-flex items-center gap-1"
                  >
                    {(
                      [
                        { id: "recent", label: t('按时间') },
                        { id: "position", label: t('按进度') },
                      ] as const
                    ).map((option) => {
                      const isActive = sortBy === option.id;
                      return (
                        <button
                          key={option.id}
                          type="button"
                          onClick={() => setSortBy(option.id)}
                          aria-pressed={isActive}
                          className="reader-settings-option inline-flex h-11 items-center border px-3 text-xs font-medium lg:h-9"
                        >
                          {option.label}
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  <span />
                )}
                {notedCount > 0 && (
                  <button
                    type="button"
                    onClick={() => setNotesOnly((prev) => !prev)}
                    aria-pressed={effectiveNotesOnly}
                    className="reader-settings-option inline-flex h-11 items-center gap-1 border px-3 text-xs font-medium lg:h-9"
                  >
                    <span>{t('有笔记')}</span>
                    <span className="font-mono text-xs tabular-nums opacity-80">
                      {notedCount}
                    </span>
                  </button>
                )}
              </div>
            )}
            <ReaderSheetJumpStatus pending={pending} retry={retry} />
          </div>
        ) : null
      }
    >
      <div className="reader-panel-body reader-pad-x custom-scrollbar py-3">
        {editingBookmark ? (
          <div className="space-y-2">
            <div className="flex items-baseline justify-between gap-2">
              <span className="min-w-0 wrap-anywhere text-sm font-medium leading-6">
                {editingBookmark.chapter || t('未识别章节')}
              </span>
              <span className="shrink-0 text-xs tabular-nums text-[var(--reader-panel-accent)]">
                {formatPercent(editingBookmark.percentage)}
              </span>
            </div>
            {editingBookmark.quote && draftMark && (
              <>
                <blockquote className="max-h-40 overflow-auto whitespace-pre-wrap wrap-anywhere text-sm leading-6">
                  {editingBookmark.quote}
                </blockquote>
                <div className="flex flex-wrap items-center justify-between gap-1">
                  <AnnotationMarkPicker
                    value={draftMark}
                    onChange={setDraftMark}
                    disabled={isUpdatingNote || discardTarget !== null}
                  />
                  <span className="text-xs text-[var(--reader-panel-muted)]" aria-live="polite">
                    {annotationStyles[draftMark].label}
                  </span>
                </div>
              </>
            )}
            <textarea
              ref={textareaRef}
              value={draftNote}
              onChange={(event) => {
                setDraftNote(event.target.value);
                setSaveError(false);
              }}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.key !== "Enter" || !(event.metaKey || event.ctrlKey)) return;
                event.preventDefault();
                event.stopPropagation();
                void handleSaveNote(editingBookmark.id);
              }}
              aria-label={editingBookmark.quote ? t('标注笔记') : t('书签备注')}
              placeholder={editingBookmark.quote ? t('写下想法…') : t('添加阅读笔记或摘录…')}
              rows={4}
              maxLength={10240}
              readOnly={isUpdatingNote || discardTarget !== null}
              className="reader-bookmark-editor"
            />
          </div>
        ) : sortedBookmarks.length > 0 ? (
          <div className="divide-y pb-3">
            {sortedBookmarks.map((bookmark) => {
              const isCurrentLocation = Boolean(currentCFI && bookmark.cfi === currentCFI);
              const style = bookmark.mark && annotationStyles[bookmark.mark];
              const label = bookmark.chapter || t('未识别章节');
              const itemName = style ? t('标注：{0}，{1}', label, bookmark.quote?.slice(0, 40)) : t('书签：{0}', label);
              return (
                <div
                  key={bookmark.id}
                  className="group flex items-center gap-2 py-1.5 sm:gap-3"
                  style={{ borderColor: surface.hairline }}
                >
                  <button
                    type="button"
                    aria-label={t('打开{0}，{1}', itemName, formatPercent(bookmark.percentage))}
                    aria-description={style && [style.label, bookmark.note].filter(Boolean).join("，")}
                    className="reader-panel-item min-w-0 flex-1 flex-col items-stretch px-2.5 py-2"
                    disabled={pending}
                    onClick={() => handleJump(bookmark)}
                  >
                    <div
                      className="truncate text-sm font-medium leading-6"
                      style={{ color: surface.fg }}
                      title={bookmark.chapter || t('未识别章节')}
                    >
                      <HighlightedText
                        text={bookmark.chapter || t('未识别章节')}
                        query={normalizedQuery}
                        markClassName="reader-search-mark"
                      />
                    </div>
                    {bookmark.quote && (
                      <p className="mt-1 line-clamp-3 wrap-anywhere text-sm leading-6" title={bookmark.quote}>
                        <HighlightedText
                          text={bookmark.quote}
                          query={normalizedQuery}
                          markClassName="reader-search-mark"
                        />
                      </p>
                    )}
                    {bookmark.note ? (
                      <p
                        className="mt-1 line-clamp-2 wrap-anywhere text-sm leading-5"
                        style={{ color: surface.fg }}
                        title={bookmark.note}
                      >
                        {style && <span className="text-[var(--reader-panel-muted)]">{t('笔记 ·')} </span>}
                        <HighlightedText
                          text={bookmark.note}
                          query={normalizedQuery}
                          markClassName="reader-search-mark"
                        />
                      </p>
                    ) : null}
                    <div
                      className="mt-1 flex flex-wrap items-center gap-2 text-xs leading-5"
                      style={{ color: surface.muted }}
                    >
                      {style && (
                        <span className="inline-flex items-center gap-1">
                          <span aria-hidden="true" className="size-2.5 rounded-full" style={{ background: style.color }} />
                          {style.label}
                        </span>
                      )}
                      <span className="font-mono tabular-nums">
                        {formatPercent(bookmark.percentage)}
                      </span>
                      {isCurrentLocation && (
                        <span
                          data-current-bookmark="true"
                          className="font-medium"
                          style={{ color: uiScheme.link }}
                        >
                          {t('当前位置')}
                        </span>
                      )}
                      <span
                        aria-hidden="true"
                        className="h-1 w-1 rounded-full bg-current opacity-30"
                      />
                      <span>{formatDate(bookmark.created_at)}</span>
                    </div>
                  </button>
                  <div className="flex shrink-0 items-center gap-0.5">
                    {onUpdateNote ? (
                      <ActionIcon
                        id={`${editButtonPrefix}-${bookmark.id}`}
                        variant="subtle"
                        size={44}
                        radius="md"
                        type="button"
                        onClick={() => handleStartEdit(bookmark)}
                        title={style ? t('编辑标注') : bookmark.note ? t('编辑备注') : t('添加备注')}
                        aria-label={style ? t('编辑{0}', itemName) : t('编辑书签备注：{0}', label)}
                        className="reader-panel-icon"
                      >
                        <Pencil className="h-4 w-4" strokeWidth={1.6} aria-hidden="true" />
                      </ActionIcon>
                    ) : null}
                    <ActionIcon
                      variant="subtle"
                      size={44}
                      radius="md"
                      type="button"
                      onClick={() => onDelete(bookmark.id)}
                      title={style ? t('删除标注') : t('删除书签')}
                      aria-label={t('删除{0}', itemName)}
                      className="reader-panel-danger"
                    >
                      <Trash2 className="h-4 w-4" strokeWidth={1.6} aria-hidden="true" />
                    </ActionIcon>
                  </div>
                </div>
              );
            })}
          </div>
        ) : bookmarks.length > 0 ? (
          <ReaderEmptyState
            icon={<Search className="h-4.5 w-4.5" strokeWidth={1.6} aria-hidden="true" />}
            iconTone="muted"
            title={t('未找到匹配书签')}
            description={t('试试其他关键词，或清空筛选查看全部书签')}
            uiScheme={uiScheme}
            action={
              <button
                type="button"
                onClick={() => {
                  setSearchQuery("");
                  setNotesOnly(false);
                  searchInputRef.current?.focus();
                }}
                className="reader-panel-action mt-4 px-3.5 text-xs"
              >
                {t('清空筛选')}
              </button>
            }
          />
        ) : (
          <ReaderEmptyState
            icon={<Bookmark className="h-4.5 w-4.5" strokeWidth={1.6} aria-hidden="true" />}
            title={t('暂无书签')}
            description={t('添加书签记住当前位置，或选中正文来高亮、划线和写笔记。')}
            uiScheme={uiScheme}
            action={
              <button
                type="button"
                onClick={onCreate}
                disabled={!canCreate || isSaving}
                aria-busy={isSaving || undefined}
                className="reader-panel-action mt-4 px-3.5 text-xs"
              >
                {isSaving ? (
                  <Loader2
                    className="h-3.5 w-3.5 shrink-0 animate-spin motion-reduce:animate-none"
                    strokeWidth={1.6}
                    aria-hidden="true"
                  />
                ) : (
                  <BookmarkPlus className="h-3.5 w-3.5 shrink-0" strokeWidth={1.6} aria-hidden="true" />
                )}
                <span>{isSaving ? t('保存中…') : t('添加当前位置')}</span>
              </button>
            }
          />
        )}
      </div>
      {editingBookmark && (
        <div className="reader-pad-x shrink-0 border-t border-[var(--reader-panel-rule)] py-2">
          {discardTarget ? (
            <>
              <p role="alert" className="mb-1.5 text-sm">{t('笔记有未保存的修改。')}</p>
              <div className="flex flex-wrap justify-end gap-2">
                <button ref={keepEditingRef} type="button" className="reader-panel-action" onClick={keepEditing}>
                  {t('继续编辑')}
                </button>
                <button
                  type="button"
                  className="reader-panel-secondary"
                  onClick={() => {
                    finishEditing(discardTarget === "editor");
                    if (discardTarget === "sheet") {
                      reset();
                      onOpenChange(false);
                    }
                  }}
                >
                  {t('放弃修改')}
                </button>
              </div>
            </>
          ) : (
            <>
              {saveError && <p role="alert" className="mb-1.5 text-sm">{t('笔记未保存，请重试。')}</p>}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs tabular-nums text-[var(--reader-panel-muted)]">{draftNote.trim().length} {t('字')}</span>
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => handleClose("editor")}
                    disabled={isUpdatingNote}
                    className="reader-panel-secondary"
                  >
                    {t('取消')}
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleSaveNote(editingBookmark.id)}
                    disabled={!isDirty || isUpdatingNote}
                    aria-busy={isUpdatingNote || undefined}
                    title={t('Ctrl/⌘ + Enter 保存')}
                    aria-keyshortcuts="Control+Enter Meta+Enter"
                    className="reader-panel-action"
                  >
                    {isUpdatingNote ? t('保存中…') : t('保存')}
                  </button>
                </div>
              </div>
            </>
          )}
        </div>
      )}
    </ReaderSheet>
  );
}, (prev, next) => !prev.open && !next.open);
