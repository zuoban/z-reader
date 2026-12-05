'use client';

import type { ChangeEvent } from 'react';
import { Button } from '@mantine/core';
import { AlertCircle, BookOpen, Loader2, WifiOff } from 'lucide-react';
import { AppScreen, LoadingSpinner } from '@/components/AppShell';
import { EmptyState } from '@/components/EmptyState';
import { FileUploadAction } from '@/components/FileUploadAction';
import { SUPPORTED_FORMATS_ACCEPT } from './constants';

export function ShelfAuthLoadingView() {
  return (
    <AppScreen>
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
          <Button
            type="button"
            variant="filled"
            className="min-h-11 cursor-pointer rounded-lg"
            disabled={isRetryingAuth}
            aria-busy={isRetryingAuth || undefined}
            leftSection={
              isRetryingAuth ? (
                <Loader2
                  className="h-4 w-4 animate-spin motion-reduce:animate-none"
                  strokeWidth={1.75}
                  aria-hidden="true"
                />
              ) : undefined
            }
            onClick={() => void onRetryConnection()}
          >
            {isRetryingAuth ? '连接中…' : '重试连接'}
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
        title="书架暂时无法加载"
        description="确认服务器可用后重新加载"
        detail={`错误信息：${loadError}`}
        action={
          <Button
            type="button"
            variant="filled"
            className="min-h-11 cursor-pointer rounded-lg"
            onClick={onRetry}
          >
            重新加载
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
    <div className="rounded-2xl border border-border bg-card">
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
            title="上传书籍"
            label="添加第一本书"
            statusLabel={uploadStatusLabel}
            density="prominent"
            multiple
            wrapperClassName="w-full sm:w-auto"
            buttonClassName="w-full sm:w-auto"
          />
        }
      />
    </div>
  );
}
