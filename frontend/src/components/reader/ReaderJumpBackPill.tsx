import { Undo2, X } from "lucide-react";

import { getReaderPanelThemeVars } from "@/lib/reader-ui";
import { cn } from "@/lib/utils";
import { t } from "@/locales";
import type { ThemeColors } from "@/hooks/useReaderTheme";

interface ReaderJumpBackPillProps {
  percentage: number | null;
  uiScheme: ThemeColors;
  safeAreaPaddingBottom: string;
  isToolbarVisible: boolean;
  /** Lift the pill when the TTS mini player occupies the bottom slot. */
  stackedAbovePlayer?: boolean;
  /** Lift the pill on narrow portrait screens when the mobile bottom quick-action dock is visible. */
  mobileQuickDockVisible?: boolean;
  onReturn: () => void;
  onDismiss: () => void;
}

export function ReaderJumpBackPill({
  percentage,
  uiScheme,
  safeAreaPaddingBottom,
  isToolbarVisible,
  stackedAbovePlayer = false,
  mobileQuickDockVisible = false,
  onReturn,
  onDismiss,
}: ReaderJumpBackPillProps) {
  if (percentage === null || !Number.isFinite(percentage)) {
    return null;
  }

  const clampedPercentage = Math.min(Math.max(percentage, 0), 100);
  const formattedPercentage = `${clampedPercentage.toFixed(1)}%`;
  const panelThemeVars = getReaderPanelThemeVars(uiScheme);
  const baseOffset = isToolbarVisible ? 3.5 : 3.25;
  const bottomOffset = `calc(${baseOffset + (stackedAbovePlayer ? 3.5 : 0)}rem + ${safeAreaPaddingBottom})`;

  return (
    <div
      className={cn(
        "reader-floating-slot pointer-events-none fixed inset-x-0 z-40 flex justify-center pl-[max(1rem,env(safe-area-inset-left,0px))] pr-[max(1rem,env(safe-area-inset-right,0px))]",
        isToolbarVisible && mobileQuickDockVisible && "reader-floating-above-mobile-dock",
      )}
      style={{ bottom: bottomOffset }}
    >
      <div
        role="group"
        aria-label={t('返回原位')}
        data-reader-interactive="true"
        className="reader-jump-back-pill paper-reveal-soft pointer-events-auto inline-flex max-w-full items-center overflow-hidden rounded-full select-none backdrop-blur-md"
        style={panelThemeVars}
      >
        <button
          type="button"
          data-reader-interactive="true"
          onClick={onReturn}
          title={t('返回跳转前位置 ({0})', formattedPercentage)}
          aria-label={t('返回原位 · {0}', formattedPercentage)}
          className="reader-jump-back-return min-w-0 touch-manipulation select-none"
        >
          <Undo2
            className="h-3.5 w-3.5 shrink-0"
            style={{ color: "var(--reader-panel-accent)" }}
            strokeWidth={1.75}
            aria-hidden="true"
          />
          <span className="truncate">
            {t('返回原位 ·')}{" "}
            <span className="font-mono tabular-nums">{formattedPercentage}</span>
          </span>
        </button>

        <span
          aria-hidden="true"
          className="h-4 w-px shrink-0"
          style={{ background: "var(--reader-panel-rule)" }}
        />

        <button
          type="button"
          data-reader-interactive="true"
          onClick={onDismiss}
          title={t('忽略返回原位')}
          aria-label={t('忽略返回原位')}
          className="reader-jump-back-dismiss touch-manipulation select-none"
        >
          <X className="h-3.5 w-3.5 shrink-0" strokeWidth={1.75} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}
