import { memo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { ChevronDown, ChevronUp } from "lucide-react";
import { t } from '@/locales';

import { getReaderStatusThemeVars } from "@/lib/reader-ui";
import { cn } from "@/lib/utils";
import type { ProgressSyncStatus } from '@/hooks/useProgress';
import type { ThemeColors } from "@/hooks/useReaderTheme";

const SYNC_LABELS: Record<ProgressSyncStatus, string> = {
  pending: t('进度已存到本机，等待同步'),
  synced: t('阅读进度已同步'),
  conflict: t('进度冲突，请选择阅读位置'),
  'local-error': t('进度未能保存到本机'),
  'sync-error': t('阅读进度同步失败'),
};

interface ReaderStatusBarProps {
  percentage: number;
  currentChapter: string;
  currentPageLabel: string;
  safeAreaPaddingBottom: string;
  uiScheme: ThemeColors;
  isToolbarVisible: boolean;
  syncStatus?: ProgressSyncStatus | null;
  onOpenConflict?: () => void;
  onToggleToolbar: () => void;
  onGoToFraction?: (fraction: number) => void;
  getChapterAtFraction?: (fraction: number) => string;
  compactTrailingAction?: ReactNode;
}

export const ReaderStatusBar = memo(function ReaderStatusBar({
  percentage,
  currentChapter,
  currentPageLabel,
  safeAreaPaddingBottom,
  uiScheme,
  isToolbarVisible,
  syncStatus,
  onOpenConflict,
  onToggleToolbar,
  onGoToFraction,
  getChapterAtFraction,
  compactTrailingAction,
}: ReaderStatusBarProps) {
  const [draftPercentage, setDraftPercentage] = useState<number | null>(null);
  const isDraggingRef = useRef(false);
  const clampedPercentage = Number.isFinite(percentage)
    ? Math.min(Math.max(percentage, 0), 100)
    : 0;
  const activePercentage = draftPercentage ?? clampedPercentage;
  const formattedPercentage = `${activePercentage.toFixed(1)}%`;
  const displayedChapter =
    draftPercentage !== null && getChapterAtFraction
      ? getChapterAtFraction(draftPercentage / 100) || currentChapter
      : currentChapter;
  const actionLabel = isToolbarVisible ? t('收起顶部操作栏') : t('展开操作栏');
  const bookProgressLabel = draftPercentage !== null
    ? t('跳转 {0}', formattedPercentage)
    : t('全书 {0}', formattedPercentage);
  const description = [t('全书 {0}%', clampedPercentage.toFixed(1)), currentChapter, currentPageLabel]
    .filter(Boolean)
    .join(" · ");
  const isSyncQuiet = syncStatus === 'synced';
  const showVisibleSync = Boolean(syncStatus && !isSyncQuiet && !onOpenConflict);

  function commitScrub(value: number) {
    const clamped = Math.min(Math.max(value, 0), 100);
    setDraftPercentage(null);
    onGoToFraction?.(clamped / 100);
  }

  const statusThemeVars = {
    ...getReaderStatusThemeVars(uiScheme),
    "--scrub-progress": `${activePercentage}%`,
  } as CSSProperties;

  return (
    <div
      className="pointer-events-none fixed inset-x-0 bottom-0 z-40 flex h-[var(--status-bar-reserved)] items-center justify-center"
      style={{ ...statusThemeVars, paddingBottom: safeAreaPaddingBottom }}
    >
      <div
        role="status"
        aria-live="polite"
        className={cn(
          "pointer-events-none fixed inset-x-0 flex justify-center px-3 sm:justify-end sm:px-5",
          !showVisibleSync && "sr-only",
        )}
        style={{
          bottom: isToolbarVisible
            ? `calc(var(--status-bar-reserved) + 0.625rem)`
            : `calc(3.25rem + ${safeAreaPaddingBottom})`,
        }}
      >
        {syncStatus && (
          <span
            className={cn(
              showVisibleSync &&
                "reader-progress-sync rounded-full border px-3 py-1 text-xs font-medium leading-4",
            )}
          >
            {SYNC_LABELS[syncStatus]}
          </span>
        )}
      </div>

      {!isToolbarVisible && (
        <span
          aria-hidden="true"
          className="reader-immersive-progress-track pointer-events-none absolute inset-x-0 bottom-0 h-[3px] overflow-hidden"
        >
          <span
            className="reader-immersive-progress-fill block h-full"
            style={{ width: `${clampedPercentage}%` }}
          />
        </span>
      )}

      <div
        className={
          isToolbarVisible
            ? "reader-status-bar-shell pointer-events-auto relative flex size-full"
            : "reader-status-pill pointer-events-auto"
        }
      >
        <button
          type="button"
          data-reader-interactive="true"
          onClick={onToggleToolbar}
          title={
            !isToolbarVisible && currentChapter
              ? `${actionLabel} · ${currentChapter}`
              : actionLabel
          }
          aria-label={actionLabel}
          aria-description={description}
          aria-expanded={isToolbarVisible}
          aria-controls="reader-toolbar"
          className={isToolbarVisible ? "reader-status-bar min-w-0" : "reader-status-trigger"}
          style={isToolbarVisible ? { paddingBottom: safeAreaPaddingBottom } : undefined}
        >
          {isToolbarVisible ? (
            <span className="reader-status-details">
              <span className="reader-status-percentage justify-self-start font-medium tabular-nums">
                {bookProgressLabel}
              </span>
              <span
                className="reader-status-chapter truncate text-center"
                title={displayedChapter || undefined}
              >
                {displayedChapter || "—"}
              </span>
              <span className="flex min-w-0 items-center justify-end gap-1.5 tabular-nums">
                <span className="truncate" title={currentPageLabel || undefined}>
                  {currentPageLabel || "—"}
                </span>
                <ChevronDown className="size-4 shrink-0" strokeWidth={1.75} aria-hidden="true" />
              </span>
            </span>
          ) : (
            <>
              <ChevronUp className="size-4 shrink-0" strokeWidth={1.75} aria-hidden="true" />
              {formattedPercentage}
            </>
          )}
        </button>

        {onOpenConflict && (
          <button
            type="button"
            aria-label={t('进度冲突 · 选择阅读位置')}
            aria-haspopup="dialog"
            data-reader-interactive="true"
            onClick={onOpenConflict}
            className="h-11 shrink-0 cursor-pointer px-3 text-xs font-medium text-[var(--reader-status-accent)] underline underline-offset-4"
          >
            {t('进度冲突')}<span className="hidden sm:inline"> {t('· 选择阅读位置')}</span>
          </button>
        )}

        {isToolbarVisible && (
          onGoToFraction ? (
            <div className="pointer-events-auto absolute inset-x-0 -top-2 z-20 flex h-4 items-center">
              <input
                type="range"
                min={0}
                max={100}
                step={0.1}
                value={activePercentage}
                aria-label={t('阅读进度跳转')}
                data-reader-interactive="true"
                onPointerDown={() => {
                  isDraggingRef.current = true;
                }}
                onPointerUp={(event) => {
                  if (!isDraggingRef.current) return;
                  isDraggingRef.current = false;
                  commitScrub(Number(event.currentTarget.value));
                }}
                onPointerCancel={() => {
                  isDraggingRef.current = false;
                  setDraftPercentage(null);
                }}
                onChange={(event) => {
                  const next = Number(event.currentTarget.value);
                  if (isDraggingRef.current) {
                    setDraftPercentage(next);
                  } else {
                    commitScrub(next);
                  }
                }}
                onBlur={() => {
                  if (isDraggingRef.current) {
                    isDraggingRef.current = false;
                    setDraftPercentage(null);
                  }
                }}
                className="reader-status-scrubber w-full cursor-pointer"
              />
            </div>
          ) : (
            <span
              aria-hidden="true"
              className="reader-status-progress-track pointer-events-none absolute inset-x-0 top-0 z-10 h-[3px] overflow-hidden"
            >
              <span
                className="reader-status-progress-fill block h-full"
                style={{ width: `${clampedPercentage}%` }}
              />
            </span>
          )
        )}

        {!isToolbarVisible && compactTrailingAction}
      </div>
    </div>
  );
});
