import { ChevronUp, Square } from "lucide-react";
import { t } from '@/locales';

import { ReaderTTSControlTrigger } from "@/components/reader/ReaderTTSControlTrigger";
import type { ThemeColors } from "@/hooks/useReaderTheme";
import { getReaderStatusThemeVars } from "@/lib/reader-ui";
import type { TTSState } from "@/lib/tts";

interface ReaderTTSMiniPlayerProps {
  state: TTSState;
  isLoading?: boolean;
  uiScheme: ThemeColors;
  safeAreaPaddingBottom: string;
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
  onTogglePlayback,
  onStop,
  onExpand,
}: ReaderTTSMiniPlayerProps) {
  if (state === "stopped") return null;

  const label = state === "playing" ? t('正在朗读') : t('朗读已暂停');

  return (
    <div
      className="pointer-events-none fixed inset-x-0 z-40 flex justify-center pl-[max(1rem,env(safe-area-inset-left,0px))] pr-[max(1rem,env(safe-area-inset-right,0px))]"
      style={{ bottom: `calc(3.5rem + ${safeAreaPaddingBottom})` }}
    >
      <div
        role="group"
        aria-label={t('朗读迷你播放器')}
        data-reader-interactive="true"
        data-reader-tts-mini="true"
        data-state={state}
        className="reader-tts-mini pointer-events-auto"
        style={getReaderStatusThemeVars(uiScheme)}
      >
        <span className="reader-tts-mini-label" aria-live="polite">
          <span aria-hidden="true" className="reader-tts-mini-dot" data-state={state} />
          {label}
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
          className="reader-status-action"
          title={t('停止朗读')}
          aria-label={t('停止朗读')}
          onClick={onStop}
        >
          <Square className="size-3.5" strokeWidth={1.8} aria-hidden="true" />
        </button>
        <button
          type="button"
          data-reader-interactive="true"
          className="reader-status-action"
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
