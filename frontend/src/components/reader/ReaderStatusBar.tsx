import type { CSSProperties, ReactNode } from "react";
import { ChevronDown, ChevronUp } from "lucide-react";

import { cn } from "@/lib/utils";
import type { ProgressSyncStatus } from '@/hooks/useProgress';
import type { ThemeColors } from "@/hooks/useReaderTheme";

const SYNC_LABELS: Record<ProgressSyncStatus, string> = {
  pending: '进度已存到本机，等待同步',
  synced: '阅读进度已同步',
  conflict: '进度未同步，另一台设备有更新',
  'local-error': '进度未能保存到本机',
  'sync-error': '阅读进度同步失败',
};

interface ReaderStatusBarProps {
  percentage: number;
  currentChapter: string;
  currentPageLabel: string;
  safeAreaPaddingBottom: string;
  uiScheme: ThemeColors;
  isToolbarVisible: boolean;
  syncStatus?: ProgressSyncStatus | null;
  onToggleToolbar: () => void;
  compactTrailingAction?: ReactNode;
}

export function ReaderStatusBar({
  percentage,
  currentChapter,
  currentPageLabel,
  safeAreaPaddingBottom,
  uiScheme,
  isToolbarVisible,
  syncStatus,
  onToggleToolbar,
  compactTrailingAction,
}: ReaderStatusBarProps) {
  const clampedPercentage = Number.isFinite(percentage)
    ? Math.min(Math.max(percentage, 0), 100)
    : 0;
  const formattedPercentage = `${clampedPercentage.toFixed(1)}%`;
  const actionLabel = isToolbarVisible ? "收起顶部操作栏" : "展开操作栏";
  const bookProgressLabel = `全书 ${formattedPercentage}`;
  const description = [bookProgressLabel, currentChapter, currentPageLabel]
    .filter(Boolean)
    .join(" · ");

  const statusThemeVars = {
    "--reader-status-bg": uiScheme.bg,
    "--reader-status-fg": uiScheme.fg,
    "--reader-status-muted": uiScheme.mutedText,
    "--reader-status-rule": uiScheme.cardBorder,
    "--reader-status-hover": uiScheme.buttonBg,
    "--reader-status-accent": uiScheme.link,
  } as CSSProperties;

  return (
    <div
      className="pointer-events-none fixed inset-x-0 bottom-0 z-40 flex h-[var(--status-bar-reserved)] items-center justify-center"
      style={{ ...statusThemeVars, paddingBottom: safeAreaPaddingBottom }}
    >
      <div
        role="status"
        className="fixed inset-x-0 flex justify-end px-3"
        style={{
          top: isToolbarVisible
            ? 'calc(env(safe-area-inset-top, 0px) + var(--reader-toolbar-height) + 0.5rem)'
            : 'calc(env(safe-area-inset-top, 0px) + 0.5rem)',
        }}
      >
        {syncStatus && (
          <span className="reader-progress-sync rounded-lg border px-3 py-1.5 text-xs leading-5">
            {SYNC_LABELS[syncStatus]}
          </span>
        )}
      </div>
      <span
        aria-hidden="true"
        className={cn(
          "pointer-events-none absolute inset-x-0 h-0.5 overflow-hidden",
          isToolbarVisible
            ? "reader-status-progress-track top-0 z-10"
            : "reader-immersive-progress-track bottom-0",
        )}
      >
        <span
          className={cn(
            "block h-full",
            isToolbarVisible ? "reader-status-progress-fill" : "reader-immersive-progress-fill",
          )}
          style={{ width: `${clampedPercentage}%` }}
        />
      </span>
      <div className={isToolbarVisible ? "absolute inset-0" : "reader-status-pill pointer-events-auto"}>
        <button
          type="button"
          data-reader-interactive="true"
          onClick={onToggleToolbar}
          title={!isToolbarVisible && currentChapter ? `${actionLabel} · ${currentChapter}` : actionLabel}
          aria-label={actionLabel}
          aria-description={description}
          aria-expanded={isToolbarVisible}
          aria-controls="reader-toolbar"
          className={isToolbarVisible ? "reader-status-bar" : "reader-status-trigger"}
          style={isToolbarVisible ? { paddingBottom: safeAreaPaddingBottom } : undefined}
        >
          {isToolbarVisible ? (
            <span className="reader-status-details">
              <span className="reader-status-percentage justify-self-start font-medium tabular-nums">
                {bookProgressLabel}
              </span>
              <span className="reader-status-chapter truncate text-center" title={currentChapter || undefined}>
                {currentChapter || "—"}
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
        {!isToolbarVisible && compactTrailingAction}
      </div>
    </div>
  );
}
