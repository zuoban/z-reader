import { ChevronUp, Square } from "lucide-react";

import { ReaderTTSControlTrigger } from "@/components/reader/ReaderTTSControlTrigger";
import { getReaderStatusThemeVars } from "@/lib/reader-ui";
import { cn } from "@/lib/utils";
import { t } from "@/locales";
import type { ThemeColors } from "@/hooks/useReaderTheme";
import type { TTSState } from "@/lib/tts";

interface ReaderTTSMiniPlayerProps {
  state: TTSState;
  isLoading?: boolean;
  uiScheme: ThemeColors;
  safeAreaPaddingBottom: string;
  isToolbarVisible?: boolean;
  mobileQuickDockVisible?: boolean;
  onTogglePlayback: () => void;
  onStop: () => void;
  onExpand: () => void;
}

/**
 * Collapsed read-aloud controls: a floating bar above the status bar that stays
 * reachable while the full "朗读控制" sheet is closed.
 */
export function ReaderTTSMiniPlayer({
  state,
  isLoading = false,
  uiScheme,
  safeAreaPaddingBottom,
  isToolbarVisible = false,
  mobileQuickDockVisible = false,
  onTogglePlayback,
  onStop,
  onExpand,
}: ReaderTTSMiniPlayerProps) {
  if (state === "stopped") return null;

  const label = state === "playing" ? t('正在朗读') : t('朗读已暂停');

  return (
    <div
      className={cn(
        "reader-floating-slot pointer-events-none fixed inset-x-0 z-40 flex justify-center pl-[max(1rem,env(safe-area-inset-left,0px))] pr-[max(1rem,env(safe-area-inset-right,0px))]",
        isToolbarVisible && mobileQuickDockVisible && "reader-floating-above-mobile-dock",
      )}
      style={{ bottom: `calc(3.5rem + ${safeAreaPaddingBottom})` }}
    >
      <div
        role="group"
        aria-label={t('朗读迷你播放器')}
        data-reader-interactive="true"
        data-reader-tts-mini="true"
        data-state={state}
        className="reader-tts-mini pointer-events-auto touch-manipulation select-none"
        style={getReaderStatusThemeVars(uiScheme)}
      >
        <span className="reader-tts-mini-label" aria-live="polite">
          <span aria-hidden="true" className="reader-tts-mini-dot" data-state={state} />
          <span className="truncate">{label}</span>
        </span>
        <ReaderTTSControlTrigger
          slot="status-bar"
          expanded={false}
          state={state}
          isLoading={isLoading}
          uiScheme={uiScheme}
          onClick={onExpand}
          onTogglePlayback={onTogglePlayback}
        />
        <button
          type="button"
          data-reader-interactive="true"
          className="reader-status-action touch-manipulation select-none"
          title={t('停止朗读')}
          aria-label={t('停止朗读')}
          onClick={onStop}
        >
          <Square className="size-3.5" strokeWidth={1.8} aria-hidden="true" />
        </button>
        <button
          type="button"
          data-reader-interactive="true"
          className="reader-status-action touch-manipulation select-none"
          title={t('展开朗读控制')}
          aria-label={t('展开朗读控制')}
          aria-haspopup="dialog"
          onClick={onExpand}
        >
          <ChevronUp className="size-4" strokeWidth={1.8} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}
