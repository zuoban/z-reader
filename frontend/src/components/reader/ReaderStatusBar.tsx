import { memo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { ChevronDown, ChevronUp, List, Search, Volume2 } from "lucide-react";

import { getReaderStatusThemeVars } from "@/lib/reader-ui";
import { cn } from "@/lib/utils";
import { t } from "@/locales";
import type { ProgressSyncStatus } from "@/hooks/useProgress";
import type { ThemeColors } from "@/hooks/useReaderTheme";

const SYNC_LABELS: Record<ProgressSyncStatus, string> = {
  pending: t('进度已存到本机，等待同步'),
  synced: t('阅读进度已同步'),
  conflict: t('进度冲突，请选择阅读位置'),
  'local-error': t('进度未能保存到本机'),
  'sync-error': t('阅读进度同步失败'),
};

export interface ReaderStatusQuickAction {
  id: string;
  label: string;
  /** Optional unambiguous accessible name so mobile quick buttons never collide with header buttons. */
  ariaLabel?: string;
  icon: "toc" | "typography" | "search" | "tts";
  active?: boolean;
  disabled?: boolean;
  hasPopup?: "dialog";
  onIntent?: () => void;
  onClick: () => void;
}

function renderQuickActionIcon(icon: ReaderStatusQuickAction["icon"]) {
  switch (icon) {
    case "toc":
      return <List className="size-4 shrink-0" strokeWidth={1.6} aria-hidden="true" />;
    case "typography":
      return (
        <span
          className="font-sans text-[13px] font-semibold leading-none tracking-tight"
          aria-hidden="true"
        >
          Aa
        </span>
      );
    case "search":
      return <Search className="size-4 shrink-0" strokeWidth={1.6} aria-hidden="true" />;
    case "tts":
      return <Volume2 className="size-4 shrink-0" strokeWidth={1.6} aria-hidden="true" />;
  }
}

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
  mobileQuickActions?: ReadonlyArray<ReaderStatusQuickAction>;
  mobileQuickBar?: ReactNode;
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
  mobileQuickActions,
  mobileQuickBar,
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
  const scrubberValueText = [formattedPercentage, displayedChapter]
    .filter(Boolean)
    .join(" · ");
  const isSyncQuiet = syncStatus === 'synced';
  const showVisibleSync = Boolean(syncStatus && !isSyncQuiet && !onOpenConflict);
  const hasMobileQuickActions = Boolean(mobileQuickActions && mobileQuickActions.length > 0);
  const hasMobileQuickDock = isToolbarVisible && (hasMobileQuickActions || Boolean(mobileQuickBar));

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
      className={cn(
        "reader-status-dock pointer-events-none fixed inset-x-0 bottom-0 z-40 flex justify-center",
        isToolbarVisible
          ? hasMobileQuickDock
            ? "min-h-[var(--status-bar-reserved)] items-end"
            : "h-[var(--status-bar-reserved)] items-end"
          : "h-[var(--status-bar-reserved)] items-center pl-[env(safe-area-inset-left,0px)] pr-[env(safe-area-inset-right,0px)]",
      )}
      style={
        isToolbarVisible
          ? statusThemeVars
          : { ...statusThemeVars, paddingBottom: safeAreaPaddingBottom }
      }
    >
      <div
        role="status"
        aria-live="polite"
        data-dock-expanded={hasMobileQuickDock ? "true" : undefined}
        className={cn(
          "reader-status-sync-slot pointer-events-none fixed inset-x-0 flex justify-center pl-[max(0.75rem,env(safe-area-inset-left,0px))] pr-[max(0.75rem,env(safe-area-inset-right,0px))] sm:justify-end sm:pl-[max(1.25rem,env(safe-area-inset-left,0px))] sm:pr-[max(1.25rem,env(safe-area-inset-right,0px))]",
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
            ? "reader-status-bar-shell pointer-events-auto relative flex w-full flex-col"
            : "reader-status-pill pointer-events-auto touch-manipulation select-none"
        }
        style={isToolbarVisible ? { paddingBottom: safeAreaPaddingBottom } : undefined}
      >
        {isToolbarVisible && (
          onGoToFraction ? (
            <div className="reader-status-scrubber-wrap pointer-events-auto">
              <input
                type="range"
                min={0}
                max={100}
                step={0.1}
                value={activePercentage}
                aria-label={t('阅读进度跳转')}
                aria-valuetext={scrubberValueText}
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
                className="reader-status-scrubber w-full cursor-pointer touch-manipulation select-none"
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

        <div className={isToolbarVisible ? "flex w-full items-center" : "contents"}>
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
            className={
              isToolbarVisible
                ? "reader-status-bar min-h-11 min-w-0 flex-1 touch-manipulation select-none"
                : "reader-status-trigger touch-manipulation select-none"
            }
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
              onClick={(event) => {
                event.currentTarget.focus({ preventScroll: true });
                onOpenConflict();
              }}
              className="h-11 shrink-0 cursor-pointer touch-manipulation select-none px-3 text-xs font-medium text-[var(--reader-status-accent)] underline underline-offset-4"
            >
              {t('进度冲突')}<span className="hidden sm:inline"> {t('· 选择阅读位置')}</span>
            </button>
          )}
        </div>

        {hasMobileQuickDock && (
          <div
            role="group"
            aria-label={t('阅读操作')}
            data-reader-interactive="true"
            data-reader-mobile-quick-bar="true"
            className="reader-mobile-quick-bar flex items-center justify-around gap-1 sm:hidden"
          >
            {hasMobileQuickActions
              ? mobileQuickActions!.map((action) => {
                  const accessibleLabel = action.ariaLabel ?? action.label;
                  return (
                    <button
                      key={action.id}
                      type="button"
                      data-reader-interactive="true"
                      data-reader-quick-action={action.id}
                      data-active={action.active ? "true" : undefined}
                      disabled={action.disabled}
                      title={accessibleLabel}
                      aria-label={accessibleLabel}
                      aria-haspopup={action.hasPopup}
                      aria-expanded={action.hasPopup ? Boolean(action.active) : undefined}
                      aria-pressed={!action.hasPopup ? action.active : undefined}
                      onPointerEnter={action.onIntent}
                      onPointerDown={action.onIntent}
                      onFocus={action.onIntent}
                      onClick={(event) => {
                        if (action.hasPopup) {
                          event.currentTarget.focus({ preventScroll: true });
                        }
                        action.onClick();
                      }}
                      className="reader-mobile-quick-action min-h-11 min-w-11 flex-1 touch-manipulation select-none"
                    >
                      {renderQuickActionIcon(action.icon)}
                      <span className="max-w-full truncate text-[11px] leading-none font-medium">
                        {action.label}
                      </span>
                    </button>
                  );
                })
              : mobileQuickBar}
          </div>
        )}

        {!isToolbarVisible && compactTrailingAction}
      </div>
    </div>
  );
});
