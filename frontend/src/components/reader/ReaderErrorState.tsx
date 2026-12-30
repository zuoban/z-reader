import { AlertCircle, ArrowLeft, RotateCw } from "lucide-react";
import { t } from '@/locales';
import type { ThemeColors } from "@/hooks/useReaderTheme";
import {
  getModernReaderSurface,
  getReaderPanelThemeVars,
} from "@/lib/reader-ui";

export interface ReaderErrorStateProps {
  error: string;
  uiScheme: ThemeColors;
  onBack: () => void;
  onRetry?: () => void;
  isRetrying?: boolean;
  retryLabel?: string;
}

export function ReaderErrorState({
  error,
  uiScheme,
  onBack,
  onRetry,
  isRetrying = false,
  retryLabel = t('重试连接'),
}: ReaderErrorStateProps) {
  const surface = getModernReaderSurface(uiScheme);
  const panelThemeVars = getReaderPanelThemeVars(uiScheme);

  return (
    <div
      className="flex h-dvh items-center justify-center pl-[max(1.25rem,env(safe-area-inset-left,0px))] pr-[max(1.25rem,env(safe-area-inset-right,0px))] pt-[max(1.5rem,env(safe-area-inset-top,0px))] pb-[max(1.5rem,env(safe-area-inset-bottom,0px))]"
      style={{ background: uiScheme.bg }}
    >
      <div
        role="alert"
        className="reader-state-card flex w-full max-w-sm flex-col items-center rounded-2xl px-6 py-6 text-center sm:px-8"
        style={panelThemeVars}
      >
        <div className="text-[var(--reader-panel-danger)]">
          <AlertCircle className="h-5 w-5" strokeWidth={1.5} aria-hidden="true" />
        </div>
        <div className="mt-4 w-full max-w-xs">
          <p
            className="font-heading text-xl font-semibold leading-snug tracking-[-0.015em]"
          >
            {t('无法打开本书')}
          </p>
          <p
            className="mt-2 break-words text-sm leading-6"
            style={{ color: surface.muted }}
          >
            {error}
          </p>
        </div>
        {onRetry ? (
          <div className="mt-6 flex flex-wrap items-center justify-center gap-2">
            <button
              type="button"
              onClick={onRetry}
              disabled={isRetrying}
              aria-busy={isRetrying || undefined}
              className="reader-panel-action px-4"
            >
              <RotateCw
                className={
                  isRetrying
                    ? "h-4 w-4 animate-spin motion-reduce:animate-none"
                    : "h-4 w-4"
                }
                strokeWidth={1.5}
                aria-hidden="true"
              />
              <span>{isRetrying ? t('正在重新连接...') : retryLabel}</span>
            </button>
            <button
              type="button"
              onClick={onBack}
              className="reader-panel-secondary px-4"
            >
              <ArrowLeft className="h-4 w-4" strokeWidth={1.5} aria-hidden="true" />
              <span>{t('返回书库')}</span>
            </button>
          </div>
        ) : (
          <button
            type="button"
            onClick={onBack}
            className="reader-panel-secondary mt-6 px-4"
          >
            <ArrowLeft className="h-4 w-4" strokeWidth={1.5} aria-hidden="true" />
            <span>{t('返回书库')}</span>
          </button>
        )}
      </div>
    </div>
  );
}
