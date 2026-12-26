import { useRef } from 'react';
import { t } from '@/locales';
import type { ChangeEvent } from 'react';
import { AlertCircle, BookOpen, Loader2, RotateCw, WifiOff, X } from 'lucide-react';
import { AppScreen, LoadingSpinner } from '@/components/AppShell';
import { EmptyState } from '@/components/EmptyState';
import { FileUploadAction } from '@/components/FileUploadAction';
import { Button, Card, IconButton } from '@/components/ui';
import type { UploadProgress, UploadResult } from '@/hooks/useShelfData';
import { SUPPORTED_FORMATS_ACCEPT } from './constants';

export function ShelfAuthLoadingView() {
  return (
    <AppScreen>
      <main id="main-content" tabIndex={-1} className="outline-none">
        <div
          className="flex min-h-dvh items-center justify-center"
          role="status"
          aria-live="polite"
          aria-busy="true"
          aria-label={t('正在加载书库')}
        >
          <div className="flex flex-col items-center gap-4">
            <LoadingSpinner className="h-9 w-9 border-primary/20" />
            <p className="text-xs font-medium text-muted-foreground">{t('正在加载书库')}</p>
          </div>
        </div>
      </main>
    </AppScreen>
  );
}

export interface ShelfOfflineStateProps {
  isRetryingAuth: boolean;
  onRetryConnection: () => void | Promise<void>;
}

export function ShelfOfflineState({
  isRetryingAuth,
  onRetryConnection,
}: ShelfOfflineStateProps) {
  return (
    <div>
      <EmptyState
        icon={WifiOff}
        title={t('当前处于离线状态')}
        description={t('检查网络连接后重试')}
        action={
          <Button
            variant="primary"
            disabled={isRetryingAuth}
            aria-busy={isRetryingAuth || undefined}
            icon={
              isRetryingAuth ? (
                <Loader2
                  className="size-4 animate-spin motion-reduce:animate-none"
                  strokeWidth={1.75}
                  aria-hidden="true"
                />
              ) : undefined
            }
            onClick={() => void onRetryConnection()}
          >
            <span>{isRetryingAuth ? t('连接中…') : t('重试连接')}</span>
          </Button>
        }
      />
    </div>
  );
}

export interface ShelfLoadErrorStateProps {
  loadError: string;
  onRetry: () => void;
}

export function ShelfLoadErrorState({ loadError, onRetry }: ShelfLoadErrorStateProps) {
  return (
    <div>
      <EmptyState
        icon={AlertCircle}
        tone="error"
        title={t('书架暂时无法加载')}
        description={t('确认服务器可用后重新加载')}
        detail={t('错误信息：{0}', loadError)}
        action={
          <Button variant="primary" onClick={onRetry}>
            {t('重新加载')}
          </Button>
        }
      />
    </div>
  );
}

export interface ShelfEmptyLibraryStateProps {
  isUploading: boolean;
  uploadStatusLabel?: string;
  onUpload: (event: ChangeEvent<HTMLInputElement>) => void;
}

export function ShelfEmptyLibraryState({
  isUploading,
  uploadStatusLabel,
  onUpload,
}: ShelfEmptyLibraryStateProps) {
  return (
    <div>
      <EmptyState
        icon={BookOpen}
        title={t('书架还是空的')}
        description={t('上传 EPUB、MOBI、AZW3、PDF 或 CBZ 开始阅读')}
        detail={
          <span className="hidden sm:inline">{t('也可以将文件拖放到书库批量导入')}</span>
        }
        action={
          <FileUploadAction
            accept={SUPPORTED_FORMATS_ACCEPT}
            onChange={onUpload}
            disabled={isUploading}
            label={t('添加第一本书')}
            statusLabel={uploadStatusLabel}
            multiple
            wrapperClassName="w-full sm:w-auto"
            buttonClassName="w-full sm:w-auto"
          />
        }
      />
    </div>
  );
}

export function ShelfUploadFeedback({ progress, result, formatSize, onCancel, onRetry, onDismiss }: {
  formatSize: (bytes: number) => string;
  progress: UploadProgress | null;
  result: UploadResult | null;
  onCancel: () => void;
  onRetry: () => void;
  onDismiss: () => void;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const retryCount = result?.failures.reduce((count, item) => count + Number(Boolean(item.retryFile)), 0) ?? 0;
  const summary = result ? [
    result.cancelled && t('已停止上传'),
    result.added > 0 && t('已添加 {0} 本', result.added),
    result.duplicates > 0 && t('已在书库 {0} 本', result.duplicates),
    result.failures.length > 0 && t('未导入 {0} 个文件', result.failures.length),
  ].filter(Boolean).join(' · ') : '';

  return (
    <Card
      ref={panelRef}
      tabIndex={-1}
      role="region"
      aria-label={t('导入书籍')}
      padding="none"
      className="shelf-feedback"
    >
      {progress ? (
        <div className="space-y-3 py-3">
          <div className="flex items-center justify-between gap-2 text-sm">
            <h2 className="font-semibold">{t('正在导入书籍')}</h2>
            <span className="tabular-nums text-muted-foreground">
              {t('已处理')} {progress.current} / {progress.total}
            </span>
          </div>
          <progress
            aria-label={t('导入进度')}
            value={progress.current}
            max={progress.total}
            className="shelf-upload-progress block h-1.5 w-full"
          />
          {progress.pause && (
            <p role="status" className="wrap-anywhere text-sm tabular-nums">
              {progress.pause.reason}{t('，队列已暂停，')}{progress.pause.seconds} {t('秒后自动继续')}
            </p>
          )}
          {progress.active.map(({ index, name, size, bytes, attempt }) => (
            <div key={index} className="space-y-1">
              <div className="flex flex-wrap items-baseline justify-between gap-x-3 text-sm">
                <span className="min-w-0 truncate" title={name}>{name}</span>
                <span className="text-xs tabular-nums text-muted-foreground">
                  {attempt > 1 && t('第 {0} 次重试 · ', attempt - 1)}
                  {formatSize(bytes)} / {formatSize(size)}
                  {bytes === size && t(' · 等待确认')}
                </span>
              </div>
              <progress
                className="shelf-upload-progress block h-1 w-full"
                aria-label={t('{0} 上传进度', name)}
                value={bytes}
                max={size}
              />
            </div>
          ))}
          <Button
            size="sm"
            onClick={() => {
              panelRef.current?.focus();
              onCancel();
            }}
          >
            {t('取消上传')}
          </Button>
        </div>
      ) : result && (
        <>
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0 py-2">
              <h2 className="text-sm font-semibold">{t('导入结果')}</h2>
              <p role="status" className="mt-0.5 text-sm tabular-nums text-subtle-foreground">
                {summary}
              </p>
            </div>
            <IconButton
              label={t('关闭导入结果')}
              icon={<X className="size-4" strokeWidth={1.75} aria-hidden="true" />}
              onClick={onDismiss}
            />
          </div>
          {result.failures.length > 0 && (
            <ul className="custom-scrollbar mt-1 max-h-40 divide-y divide-border overflow-y-auto rounded-lg border border-border bg-surface-subtle">
              {result.failures.map((item, index) => (
                <li key={index} className="px-3 py-2">
                  <p className="wrap-anywhere text-sm font-medium">{item.name}</p>
                  <p className="mt-0.5 wrap-anywhere text-xs leading-5 text-muted-foreground">{item.reason}</p>
                  {item.attempts && (
                    <p className="text-xs tabular-nums text-muted-foreground">
                      {item.status && `HTTP ${item.status} · `}{t('已尝试')} {item.attempts} {t('次')}
                    </p>
                  )}
                </li>
              ))}
            </ul>
          )}
          {retryCount > 0 && (
            <Button
              size="sm"
              className="my-3"
              icon={<RotateCw className="size-4" strokeWidth={1.75} aria-hidden="true" />}
              onClick={() => {
                panelRef.current?.focus();
                onRetry();
              }}
            >
              <span>{t('重试')} {retryCount} {t('个文件')}</span>
            </Button>
          )}
        </>
      )}
    </Card>
  );
}
