import { Undo2, X } from "lucide-react";
import { t } from '@/locales';

import type { ThemeColors } from "@/hooks/useReaderTheme";
import { getReaderPanelThemeVars } from "@/lib/reader-ui";

interface ReaderJumpBackPillProps {
  percentage: number | null;
  uiScheme: ThemeColors;
  safeAreaPaddingBottom: string;
  isToolbarVisible: boolean;
  /** Lift the pill when the TTS mini player occupies the bottom slot. */
  stackedAbovePlayer?: boolean;
  onReturn: () => void;
  onDismiss: () => void;
}

export function ReaderJumpBackPill({
  percentage,
  uiScheme,
  safeAreaPaddingBottom,
  isToolbarVisible,
  stackedAbovePlayer = false,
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
      className="pointer-events-none fixed inset-x-0 z-40 flex justify-center pl-[max(1rem,env(safe-area-inset-left,0px))] pr-[max(1rem,env(safe-area-inset-right,0px))]"
      style={{ bottom: bottomOffset }}
    >
      <div
        role="group"
        aria-label={t('返回原位')}
        data-reader-interactive="true"
        className="reader-jump-back-pill paper-reveal-soft pointer-events-auto inline-flex items-center overflow-hidden rounded-full backdrop-blur-md"
        style={panelThemeVars}
      >
        <button
          type="button"
          data-reader-interactive="true"
          onClick={onReturn}
          title={t('返回跳转前位置 ({0})', formattedPercentage)}
          aria-label={t('返回原位 · {0}', formattedPercentage)}
          className="reader-jump-back-return"
        >
          <Undo2
            className="h-3.5 w-3.5 shrink-0"
            style={{ color: "var(--reader-panel-accent)" }}
            strokeWidth={1.75}
            aria-hidden="true"
          />
          <span>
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
          className="reader-jump-back-dismiss"
        >
          <X className="h-3.5 w-3.5 shrink-0" strokeWidth={1.75} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}
