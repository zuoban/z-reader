import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Loader2, Search } from 'lucide-react';
import { AppModal } from '@/components/AppModal';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { getAccessGeneration, subscribeAccessGeneration } from '@/lib/library-access';
import { searchLibraryContent } from '@/lib/library-search';
import { t } from '@/locales';
import type { LibrarySearchPage } from '@/lib/library-search';

interface LibrarySearchDialogProps {
  initialQuery: string;
  onOpenResult: (bookId: string, cfi: string) => void;
  onClose: () => void;
}

export function LibrarySearchDialog({ initialQuery, onOpenResult, onClose }: LibrarySearchDialogProps) {
  const [generation] = useState(getAccessGeneration);
  const access = useSyncExternalStore(subscribeAccessGeneration, getAccessGeneration);
  const [query, setQuery] = useState(initialQuery);
  const [job, setJob] = useState(() => initialQuery.trim()
    ? { query: initialQuery.trim(), cursor: '' } : null);
  const [page, setPage] = useState<LibrarySearchPage | null>(null);
  const [message, setMessage] = useState('');
  const active = useRef<AbortController | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const results = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (access !== generation) onClose();
  }, [access, generation, onClose]);

  useEffect(() => {
    if (!job || access !== generation) return;
    const controller = new AbortController();
    active.current = controller;
    void searchLibraryContent(job.query, job.cursor, setPage, controller.signal)
      .catch(error => {
        if (!controller.signal.aborted && getAccessGeneration() === generation) {
          setMessage(error instanceof Error ? error.message : t('全文搜索失败，请重试'));
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setJob(null);
      });
    return () => controller.abort();
  }, [access, generation, job]);

  function start(cursor = '') {
    if (!query.trim() || getAccessGeneration() !== generation) return;
    active.current?.abort();
    setMessage('');
    setPage(null);
    setJob({ query: query.trim(), cursor });
    if (results.current) results.current.scrollTop = 0;
    if (cursor) input.current?.focus();
  }

  if (access !== generation) return null;

  const skipped = page && [
    page.failed > 0 && t('{0} 本未能完整读取', page.failed),
    page.timed_out > 0 && t('{0} 本搜索超时', page.timed_out),
    page.no_text > 0 && t('{0} 本没有可搜索的文字', page.no_text),
    page.skipped_sections > 0 && t('跳过 {0} 个章节或页面', page.skipped_sections),
  ].filter(Boolean).join('，');
  const count = page?.books.reduce((sum, book) => sum + book.items.length, 0) ?? 0;

  return (
    <AppModal
      open
      title={t('书库全文搜索')}
      size={600}
      contentClassName="max-h-[min(88dvh,42rem)]"
      onClose={() => {
        active.current?.abort();
        onClose();
      }}
    >
      <form
        role="search"
        className="ui-dialog-inset flex shrink-0 items-center gap-2 pb-3"
        onSubmit={event => {
          event.preventDefault();
          if (!job) start();
        }}
      >
        <Input
          ref={input}
          type="search"
          enterKeyHint="search"
          data-autofocus
          aria-label={t('搜索书籍正文')}
          placeholder={t('输入关键词或原文片段')}
          className="min-w-0 flex-1 text-base"
          value={query}
          onChange={event => {
            active.current?.abort();
            setJob(null);
            setQuery(event.target.value);
            setMessage('');
            setPage(null);
          }}
        />
        {job ? (
          <Button
            icon={<Loader2 className="size-4 motion-safe:animate-spin" aria-hidden="true" />}
            onClick={() => {
              active.current?.abort();
              setJob(null);
              setMessage(t('搜索已停止'));
              input.current?.focus();
            }}
          >
            {t('停止')}
          </Button>
        ) : (
          <Button type="submit" variant="primary" disabled={!query.trim()}
            icon={<Search className="size-4" aria-hidden="true" />}>
            {t('搜索')}
          </Button>
        )}
      </form>
      <div ref={results} className="custom-scrollbar min-h-0 overflow-y-auto overscroll-contain pb-4">
        <div role="status" className="ui-dialog-inset text-muted-foreground text-sm leading-6 tabular-nums">
          {job && <p>{t('正在搜索书库正文…')}</p>}
          {message && <p className="text-foreground wrap-anywhere">{message}</p>}
          {page && (
            <p>
              {t('本页已检查')} {page.scanned} {t('本')}
              {count > 0 ? t('，显示 {0} 本中的 {1} 处匹配', page.books.length, count) :
                !job && !message && t('，未找到匹配内容')}
            </p>
          )}
          {skipped && <p>{skipped}</p>}
          {!job && !message && !page && <p>{t('搜索所有书籍的正文。PDF 仅支持可选中的文字。')}</p>}
        </div>
        {page?.books.map(book => (
          <section key={book.book_id} className="mt-4">
            <h3 className="ui-dialog-inset flex items-baseline justify-between gap-2 border-b pb-2">
              <span className="min-w-0 font-semibold wrap-anywhere">{book.title || t('未命名书籍')}</span>
              {book.truncated && (
                <span className="text-muted-foreground shrink-0 text-xs">{t('仅显示前')} {book.items.length} {t('处')}</span>
              )}
            </h3>
            {book.items.map(({ cfi, excerpt, section_label, progress }) => (
              <button
                key={cfi}
                type="button"
                className="ui-dialog-inset hover:bg-accent focus-visible:bg-accent block min-h-11 w-full cursor-pointer py-3 text-left outline-offset-[-3px]"
                onClick={() => {
                  if (getAccessGeneration() !== generation) return;
                  active.current?.abort();
                  onOpenResult(book.book_id, cfi);
                }}
              >
                <span className="text-muted-foreground mb-1 flex justify-between gap-3 text-xs">
                  <span className="min-w-0 wrap-anywhere">{section_label}</span>
                  <span className="shrink-0 tabular-nums">{t('约')} {Math.round(progress * 100)}%</span>
                </span>
                <span className="block text-sm leading-6 wrap-anywhere">
                  {excerpt.pre}
                  <mark className="bg-accent text-accent-foreground font-semibold underline underline-offset-2">
                    {excerpt.match}
                  </mark>
                  {excerpt.post}
                </span>
              </button>
            ))}
          </section>
        ))}
        {!job && page?.next_cursor && (
          <div className="ui-dialog-inset mt-3">
            <Button block onClick={() => start(page.next_cursor)}>{t('继续搜索其余书籍（下一页）')}</Button>
          </div>
        )}
      </div>
    </AppModal>
  );
}
