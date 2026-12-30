import { t } from '@/locales';
import type { ChangeEvent } from 'react';
import { AlertCircle, BookOpen, Loader2, WifiOff } from 'lucide-react';
import { AppScreen, LoadingSpinner } from '@/components/AppShell';
import { EmptyState } from '@/components/EmptyState';
import { FileUploadAction } from '@/components/FileUploadAction';
import { Button } from '@/components/ui';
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
