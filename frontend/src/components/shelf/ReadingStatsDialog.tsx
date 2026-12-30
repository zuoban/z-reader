import { useEffect, useState } from 'react';
import { AppModal } from '@/components/AppModal';
import { Button } from '@/components/ui/Button';
import { getAccessGeneration } from '@/lib/library-access';
import { getReadingStats, localReadingDay, syncReadingStats } from '@/lib/reading-stats';
import { t } from '@/locales';
import type { ReadingStats } from '@/lib/reading-stats';

function formatDuration(ms: number) {
  const minutes = Math.floor(ms / 60_000);
  if (!minutes) return t('{0} 秒', Math.floor(ms / 1000));
  if (minutes < 60) return t('{0} 分钟', minutes);
  const hours = t('{0} 小时', Math.floor(minutes / 60));
  return minutes % 60 ? t('{0} {1} 分钟', hours, minutes % 60) : hours;
}

function ReadingSummary({
  stats,
  onReadBook,
}: {
  stats: ReadingStats;
  onReadBook?: (bookId: string) => void;
}) {
  const [limit, setLimit] = useState(20);
  const [today] = useState(() => new Date());
  if (!stats.books.length) {
    return (
      <div className="py-8 text-center" role="status">
        <p className="font-medium">{t('还没有阅读记录')}</p>
        <p className="mt-2 text-sm text-muted-foreground">{t('打开一本书开始阅读，时长会自动记录。')}</p>
      </div>
    );
  }
  const days = Array.from({ length: 7 }, (_, index) => {
    const date = new Date(today);
    date.setDate(date.getDate() - 6 + index);
    const day = localReadingDay(date);
    return { day, ms: stats.days[day] ?? 0 };
  });
  const week = days.reduce((sum, { ms }) => sum + ms, 0);
  const longest = Math.max(1, ...days.map(({ ms }) => ms));
  return (
    <div className="tabular-nums">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h3 className="font-semibold">{t('近 7 天')}</h3>
        <p className="text-lg font-semibold">{formatDuration(week)}</p>
      </div>
      <ol aria-label={t('每日阅读时长')} className="mt-3 grid gap-2 text-sm">
        {days.map(({ day, ms }, index) => (
          <li key={day} className="flex items-center gap-3">
            <time dateTime={day} className="w-11 shrink-0 text-muted-foreground">
              {index === 6 ? t('今天') : day.slice(5).replace('-', '/')}
            </time>
            <span className="h-1.5 flex-1 bg-secondary" aria-hidden="true">
              {ms > 0 && (
                <span className="block h-full min-w-px bg-primary" style={{ width: `${100 * ms / longest}%` }} />
              )}
            </span>
            <span className="w-28 shrink-0 text-right">{formatDuration(ms)}</span>
          </li>
        ))}
      </ol>
      <div className="mt-6 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 border-t border-border pt-4">
        <h3 className="font-semibold">{t('累计阅读')} {stats.books.length} {t('本')}</h3>
        <p className="text-lg font-semibold">{formatDuration(stats.total_ms)}</p>
      </div>
      <ol aria-label={t('各书累计阅读时长')} className="mt-2 divide-y divide-border text-sm">
        {stats.books.slice(0, limit).map(book => (
          <li key={book.book_id} className="py-1">
            {onReadBook && book.title ? (
              <button
                type="button"
                onClick={() => onReadBook(book.book_id)}
                className="flex w-full cursor-pointer items-baseline justify-between gap-3 rounded-md px-1.5 py-1.5 text-left transition-colors hover:bg-secondary/70 focus-visible:outline-2 focus-visible:outline-ring"
              >
                <span className="min-w-0 wrap-anywhere font-medium text-foreground">{book.title}</span>
                <span className="shrink-0 text-muted-foreground">{formatDuration(book.duration_ms)}</span>
              </button>
            ) : (
              <div className="flex items-baseline justify-between gap-3 px-1.5 py-1.5">
                <span className="min-w-0 wrap-anywhere">{book.title || t('已移除的书籍')}</span>
                <span className="shrink-0 text-muted-foreground">{formatDuration(book.duration_ms)}</span>
              </div>
            )}
          </li>
        ))}
      </ol>
      {limit < stats.books.length && (
        <Button block variant="ghost" onClick={() => setLimit(limit + 20)}>{t('显示更多书籍')}</Button>
      )}
    </div>
  );
}

export function ReadingStatsDialog({
  onClose,
  onReadBook,
}: {
  onClose: () => void;
  onReadBook?: (bookId: string) => void;
}) {
  const [generation] = useState(getAccessGeneration);
  const [request, setRequest] = useState(0);
  const [result, setResult] = useState<{ stats?: ReadingStats; pending?: boolean }>();

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    async function load() {
      const synced = await syncReadingStats(generation);
      if (signal.aborted || generation !== getAccessGeneration()) return;
      try {
        const stats = await getReadingStats(signal);
        if (!signal.aborted) setResult({ stats, pending: !synced });
      } catch {
        if (!signal.aborted) setResult({});
      }
    }
    void load();
    return () => controller.abort();
  }, [generation, request]);

  return (
    <AppModal
      open
      onClose={onClose}
      title={t('阅读统计')}
      subtitle={t('按阅读设备的当地日期统计。离开页面或 2 分钟无操作后暂停计时。')}
      size={480}
      contentClassName="max-h-[min(88svh,42rem)]"
    >
      <div
        tabIndex={0}
        role="region"
        aria-label={t('阅读时长')}
        className="ui-dialog-inset min-h-0 overflow-y-auto overscroll-contain pb-5 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
      >
        {!result ? (
          <p role="status" className="py-8 text-center text-sm text-muted-foreground">{t('正在加载阅读统计…')}</p>
        ) : (
          <>
            {(!result.stats || result.pending) && (
              <div role="alert" className="mb-4 flex flex-wrap items-center justify-between gap-2 text-sm">
                <p className="min-w-32 flex-1">
                  {result.stats ? t('本机有记录尚未同步，当前仅显示已同步的时长。') : t('未能加载阅读统计，请检查网络连接。')}
                </p>
                <Button onClick={() => { setResult(undefined); setRequest(request + 1); }}>{t('重试')}</Button>
              </div>
            )}
            {result.stats && (!result.pending || result.stats.books.length > 0) && (
              <ReadingSummary
                stats={result.stats}
                onReadBook={onReadBook ? (bookId) => {
                  onClose();
                  onReadBook(bookId);
                } : undefined}
              />
            )}
          </>
        )}
      </div>
    </AppModal>
  );
}
