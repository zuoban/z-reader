import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { toast } from '@/lib/toast';
import { api, type Bookmark, type BookmarkMark } from '@/lib/api';
import { getAccessGeneration } from '@/lib/library-access';
import { getBookmarkExcerpt } from '@/lib/reader-page';
import { t } from '@/locales';
import type { ReaderViewHandle } from '@/lib/types';

interface UseReaderBookmarksOptions {
  bookId: string;
  isAuthenticated: boolean;
  deferLoad?: boolean;
  currentCFI: string;
  percentage: number;
  currentChapter: string;
  viewRef: RefObject<ReaderViewHandle | null>;
}

export interface ReaderAnnotation {
  cfi: string;
  quote: string;
  mark: BookmarkMark;
  note: string;
  chapter: string;
  percentage: number;
}

interface BookmarkContext {
  bookId: string;
  signal: AbortSignal;
  generation: string | null;
}

function isCurrentBookmarkContext(context: BookmarkContext): boolean {
  return !context.signal.aborted && context.generation === getAccessGeneration();
}

export function useReaderBookmarks({
  bookId,
  isAuthenticated,
  deferLoad = false,
  currentCFI,
  percentage,
  currentChapter,
  viewRef,
}: UseReaderBookmarksOptions) {
  const [bookmarks, setBookmarks] = useState<Bookmark[]>([]);
  const [isSavingBookmark, setIsSavingBookmark] = useState(false);
  const savingBookmarkRef = useRef(false);
  const activeBookRef = useRef<BookmarkContext | null>(null);
  const loadedBookRef = useRef<BookmarkContext | null>(null);

  const loadBookmarks = useCallback(async (context: BookmarkContext) => {
    if (!isCurrentBookmarkContext(context)) return;
    try {
      const items = await api.listBookmarks(context.bookId, context.signal);
      if (isCurrentBookmarkContext(context)) {
        // A selection may be saved while the initial list request is still in flight.
        setBookmarks((current) => {
          if (!items.length) return current;
          if (!current.length) return items;
          const known = new Set(current.map((item) => item.id));
          const additions = items.filter((item) => !known.has(item.id));
          return additions.length ? [...additions, ...current] : current;
        });
      }
    } catch (err) {
      if (loadedBookRef.current === context) loadedBookRef.current = null;
      if (isCurrentBookmarkContext(context)) console.error('Failed to load bookmarks:', err);
    }
  }, []);

  useLayoutEffect(() => {
    // Reset the visible state before painting a different book or session.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setBookmarks((items) => items.length ? [] : items);
    savingBookmarkRef.current = false;
    setIsSavingBookmark(false);
    loadedBookRef.current = null;
    if (!isAuthenticated) return;
    const controller = new AbortController();
    const context = { bookId, signal: controller.signal, generation: getAccessGeneration() };
    activeBookRef.current = context;
    return () => {
      activeBookRef.current = null;
      loadedBookRef.current = null;
      controller.abort();
    };
  }, [bookId, isAuthenticated]);

  useEffect(() => {
    if (!isAuthenticated || deferLoad) return;
    const context = activeBookRef.current;
    if (!context || context.bookId !== bookId || loadedBookRef.current === context) return;
    loadedBookRef.current = context;
    queueMicrotask(() => { void loadBookmarks(context); });
  }, [bookId, isAuthenticated, deferLoad, loadBookmarks]);

  const saveBookmark = useCallback(async (annotation?: ReaderAnnotation): Promise<boolean> => {
    const context = activeBookRef.current;
    const cfi = annotation?.cfi ?? currentCFI;
    if (!cfi || savingBookmarkRef.current || isSavingBookmark || context?.bookId !== bookId ||
      !isCurrentBookmarkContext(context)) return false;

    if (bookmarks.some((item) => item.cfi === cfi && Boolean(item.mark) === Boolean(annotation))) {
      toast.error(annotation ? t('这段文字已标注，可在书签中编辑') : t('该位置已添加书签'));
      return false;
    }

    savingBookmarkRef.current = true;
    setIsSavingBookmark(true);
    try {
      const bookmark = await api.createBookmark(bookId, annotation ?? {
        cfi,
        percentage,
        chapter: currentChapter,
        note: getBookmarkExcerpt(viewRef.current),
      });
      if (!isCurrentBookmarkContext(context)) return false;
      setBookmarks((items) => items.some((item) => item.id === bookmark.id)
        ? items : [...items, bookmark]);
      toast.success(annotation ? t('标注已保存到书签') : t('书签已添加'));
      return true;
    } catch (err) {
      if (!isCurrentBookmarkContext(context)) return false;
      console.error('Failed to create bookmark:', err);
      toast.error(annotation ? t('标注未保存，请重试') : t('添加书签失败'));
      return false;
    } finally {
      if (activeBookRef.current === context) {
        savingBookmarkRef.current = false;
      }
      if (isCurrentBookmarkContext(context)) setIsSavingBookmark(false);
    }
  }, [
    bookId,
    bookmarks,
    currentCFI,
    currentChapter,
    isSavingBookmark,
    percentage,
    viewRef,
  ]);

  const handleCreateBookmark = useCallback(() => saveBookmark(), [saveBookmark]);

  const handleDeleteBookmark = useCallback(
    async (bookmarkId: string) => {
      const context = activeBookRef.current;
      if (context?.bookId !== bookId || !isCurrentBookmarkContext(context)) return;
      setBookmarks((items) => items.filter((item) => item.id !== bookmarkId));
      try {
        await api.deleteBookmark(bookId, bookmarkId);
      } catch (err) {
        if (!isCurrentBookmarkContext(context)) return;
        console.error('Failed to delete bookmark:', err);
        toast.error(t('删除书签失败'));
        void loadBookmarks(context);
      }
    },
    [bookId, loadBookmarks]
  );

  const handleUpdateBookmarkNote = useCallback(
    async (bookmarkId: string, note: string, mark?: BookmarkMark): Promise<boolean> => {
      const context = activeBookRef.current;
      if (context?.bookId !== bookId || !isCurrentBookmarkContext(context)) {
        return false;
      }

      try {
        const updated = await api.updateBookmark(bookId, bookmarkId, {
          note: note.trim(),
          ...(mark && { mark }),
        });
        if (!isCurrentBookmarkContext(context)) return false;
        setBookmarks((items) =>
          items.map((item) => (item.id === bookmarkId ? updated : item))
        );
        toast.success(mark ? t('标注已更新') : t('书签备注已更新'));
        return true;
      } catch (err) {
        if (!isCurrentBookmarkContext(context)) return false;
        console.error('Failed to update bookmark note:', err);
        toast.error(mark ? t('更新标注失败') : t('更新书签备注失败'));
        return false;
      }
    },
    [bookId]
  );

  return {
    bookmarks,
    isSavingBookmark,
    handleCreateBookmark,
    handleCreateAnnotation: saveBookmark,
    handleDeleteBookmark,
    handleUpdateBookmarkNote,
  };
}
