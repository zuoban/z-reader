import { useRef } from 'react';
import type { ChangeEvent } from 'react';
import { AlertCircle, BookOpen, Loader2, RotateCw, WifiOff, X } from 'lucide-react';
import { AppScreen, LoadingSpinner } from '@/components/AppShell';
import { EmptyState } from '@/components/EmptyState';
import { FileUploadAction } from '@/components/FileUploadAction';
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
          aria-label="正在加载书库"
        >
          <div className="flex flex-col items-center gap-4">
            <LoadingSpinner className="h-9 w-9 border-primary/20" />
            <p className="text-xs font-medium text-muted-foreground">正在加载书库</p>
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
        title="当前处于离线状态"
        description="检查网络连接后重试"
        action={
          <button
            type="button"
            className="inline-flex min-h-11 cursor-pointer items-center justify-center gap-2 rounded-lg bg-primary px-4 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 focus-visible:outline-2 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-50"
            disabled={isRetryingAuth}
            aria-busy={isRetryingAuth || undefined}
            onClick={() => void onRetryConnection()}
          >
            {isRetryingAuth && (
              <Loader2
                className="h-4 w-4 animate-spin motion-reduce:animate-none"
                strokeWidth={1.75}
                aria-hidden="true"
              />
            )}
            <span>{isRetryingAuth ? '连接中…' : '重试连接'}</span>
          </button>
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
        title="书架暂时无法加载"
        description="确认服务器可用后重新加载"
        detail={`错误信息：${loadError}`}
        action={
          <button
            type="button"
            className="inline-flex min-h-11 cursor-pointer items-center justify-center rounded-lg bg-primary px-4 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 focus-visible:outline-2 focus-visible:outline-ring"
            onClick={onRetry}
          >
            重新加载
          </button>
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
        title="书架还是空的"
        description="上传 EPUB、MOBI、AZW3 或 PDF 开始阅读"
        detail={
          <span className="hidden sm:inline">也可以将文件拖放到书库批量导入</span>
        }
        action={
          <FileUploadAction
            accept={SUPPORTED_FORMATS_ACCEPT}
            onChange={onUpload}
            disabled={isUploading}
            label="添加第一本书"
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

export function ShelfUploadFeedback({ progress, result, onCancel, onRetry, onDismiss }: {
  progress: UploadProgress | null;
  result: UploadResult | null;
  onCancel: () => void;
  onRetry: () => void;
  onDismiss: () => void;
}) {
  const panelRef = useRef<HTMLElement>(null);
  const retryCount = result?.failures.reduce((count, item) => count + Number(Boolean(item.retryFile)), 0) ?? 0;
  const summary = result ? [
    result.cancelled && '已停止上传',
    result.added > 0 && `已添加 ${result.added} 本`,
    result.duplicates > 0 && `已在书库 ${result.duplicates} 本`,
    result.failures.length > 0 && `未导入 ${result.failures.length} 个文件`,
  ].filter(Boolean).join(' · ') : '';

  return (
    <section
      ref={panelRef}
      tabIndex={-1}
      aria-label="导入书籍"
      className="mb-4 rounded-xl border border-border bg-card px-3 py-2 focus-visible:outline-2 focus-visible:outline-ring sm:px-4"
    >
      {progress ? (
        <div className="space-y-2 py-2">
          <div className="flex items-center justify-between gap-2 text-sm">
            <h2 className="font-medium">正在导入书籍</h2>
            <span className="tabular-nums text-muted-foreground">
              已处理 {progress.current} / {progress.total}
            </span>
          </div>
          <button
            type="button"
            className="inline-flex min-h-11 cursor-pointer items-center justify-center rounded-lg border border-border bg-card px-4 text-sm font-medium text-foreground transition-colors hover:bg-secondary focus-visible:outline-2 focus-visible:outline-ring"
            onClick={() => {
              panelRef.current?.focus();
              onCancel();
            }}
          >
            取消上传
          </button>
          <progress
            aria-label="导入进度"
            value={progress.current}
            max={progress.total}
            className="shelf-upload-progress block h-1 w-full"
          />
        </div>
      ) : result && (
        <>
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0 py-1.5">
              <h2 className="text-sm font-semibold">导入结果</h2>
              <p role="status" className="mt-0.5 text-sm tabular-nums text-subtle-foreground">{summary}</p>
            </div>
            <button
              type="button"
              className="grid size-11 shrink-0 cursor-pointer place-items-center rounded-lg text-muted-foreground hover:bg-secondary focus-visible:outline-2 focus-visible:outline-ring"
              aria-label="关闭导入结果"
              onClick={onDismiss}
            >
              <X className="size-4" strokeWidth={1.5} aria-hidden="true" />
            </button>
          </div>
          {result.failures.length > 0 && (
            <ul className="custom-scrollbar mt-2 max-h-40 divide-y divide-border overflow-y-auto rounded-lg border border-border bg-surface-subtle">
              {result.failures.map((item, index) => (
                <li key={index} className="px-3 py-2">
                  <p className="wrap-anywhere text-sm font-medium">{item.name}</p>
                  <p className="mt-0.5 wrap-anywhere text-xs leading-5 text-muted-foreground">{item.reason}</p>
                </li>
              ))}
            </ul>
          )}
          {retryCount > 0 && (
            <button
              type="button"
              className="my-2 inline-flex min-h-11 cursor-pointer items-center justify-center gap-2 rounded-lg border border-border bg-card px-4 text-sm font-medium text-foreground transition-colors hover:bg-secondary focus-visible:outline-2 focus-visible:outline-ring"
              onClick={() => {
                panelRef.current?.focus();
                onRetry();
              }}
            >
              <RotateCw className="size-4" strokeWidth={1.5} aria-hidden="true" />
              <span>重试 {retryCount} 个文件</span>
            </button>
          )}
        </>
      )}
    </section>
  );
}
