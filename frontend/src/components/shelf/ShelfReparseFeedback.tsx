import { X } from 'lucide-react';
import { Button, Card, IconButton } from '@/components/ui';
import { t } from '@/locales';
import type { ReparseState } from '@/hooks/useReparseJob';
import type { Book } from '@/lib/api';

const statuses = {
  queued: t('等待解析'),
  running: t('正在解析元数据'),
  completed: t('解析结束'),
  cancelled: t('已取消解析'),
  failed: t('解析任务失败'),
};

interface ShelfReparseFeedbackProps {
  reparse: ReparseState;
  books: Book[];
  onRetry: () => void;
}

export function ShelfReparseFeedback({ reparse, books, onRetry }: ShelfReparseFeedbackProps) {
  const { job, issue, pending, running, cancel, check, dismiss } = reparse;
  if (!job && !issue && !pending) return null;
  const starting = pending === 'start';
  const done = job ? job.updated_ids.length + job.failed_ids.length : 0;
  const failures = job?.failed_ids ?? [];
  const titles = failures.length ? new Map(books.map((book) => [book.id, book.title])) : null;

  return (
    <Card role="region" aria-label={t('元数据解析')} padding="none" className="shelf-feedback">
      <div className="space-y-2 py-3 text-sm">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div role="status" className="min-w-0 space-y-0.5">
            <h2 className="font-semibold">
              {starting ? t('正在提交解析任务') : job ? statuses[job.status] : t('元数据解析')}
            </h2>
            {job && !starting && (
              <p className="tabular-nums text-subtle-foreground">
                {t('已处理')} {done} / {job.ids.length} {t('本 · 成功')} {job.updated_ids.length} {t('本')}
                {failures.length > 0 && t(' · 失败 {0} 本', failures.length)}
                {!running && done < job.ids.length && t(' · 未处理 {0} 本', job.ids.length - done)}
              </p>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {issue && !starting && (
              <Button loading={pending === 'check'} disabled={!!pending} onClick={check}>
                {t('查询进度')}
              </Button>
            )}
            {running ? (
              <Button loading={pending === 'cancel'} disabled={!!pending} onClick={cancel}>
                {t('取消解析')}
              </Button>
            ) : !pending && (
              <>
                {failures.length > 0 && (
                  <Button onClick={onRetry}>{t('重试失败的')} {failures.length} {t('本')}</Button>
                )}
                <IconButton
                  label={t('关闭解析结果')}
                  icon={<X className="size-4" aria-hidden="true" />}
                  onClick={dismiss}
                />
              </>
            )}
          </div>
        </div>
        {job && running && (
          <progress
            aria-label={t('解析进度')}
            value={done}
            max={job.ids.length}
            className="shelf-upload-progress block h-1.5 w-full"
          />
        )}
        {!starting && (issue || job?.error) && (
          <p role="alert" className="wrap-anywhere text-destructive">{issue || job?.error}</p>
        )}
        {!starting && titles && (
          <p className="max-h-24 overflow-y-auto wrap-anywhere text-muted-foreground">
            {t('解析失败的书籍有')}{failures.map((id) => `《${titles.get(id) || id}》`).join('、')}。
          </p>
        )}
      </div>
    </Card>
  );
}
