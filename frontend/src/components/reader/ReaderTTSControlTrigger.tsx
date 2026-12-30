import { Loader2, Pause, Play, Volume2 } from "lucide-react";
import { t } from '@/locales';
import { prepareReaderOutput } from "@/lib/tts/reader-audio";
import type { ThemeColors } from "@/hooks/useReaderTheme";
import type { TTSState } from "@/lib/tts";

export type ReaderTTSSlot = "desktop-toolbar" | "mobile-menu" | "status-bar";

// Fetch only the lazy controls on intent; pointer down also warms the local audio sink
// without starting playback or sending any text over the network.
function preloadControls() {
  if (!navigator.onLine || (navigator as Navigator & { connection?: { saveData?: boolean } })
    .connection?.saveData) return;
  void import('./ReaderTTSRuntime').catch(() => {});
  void import('@/hooks/reader/ttsSentences').catch(() => {});
}

function handleIntentPointerDown() {
  preloadControls();
  prepareReaderOutput();
}

interface ReaderTTSControlTriggerProps {
  slot: ReaderTTSSlot;
  expanded: boolean;
  state: TTSState;
  isLoading?: boolean;
  uiScheme: ThemeColors;
  onClick: () => void;
  onTogglePlayback?: () => void;
}

export function ReaderTTSControlTrigger({
  slot,
  expanded,
  state,
  isLoading = false,
  uiScheme,
  onClick,
  onTogglePlayback,
}: ReaderTTSControlTriggerProps) {
  const isActive = state !== "stopped";
  const label = isLoading
    ? t('正在加载朗读控制')
    : state === "playing"
      ? t('朗读控制（正在播放）')
      : state === "paused"
        ? t('朗读控制（已暂停）')
        : t('朗读控制');

  const sharedProps = {
    type: "button" as const,
    disabled: isLoading,
    "data-reader-interactive": "true",
    "data-reader-tts-trigger": "true",
    "data-reader-tts-active": isActive ? "true" : undefined,
    title: isLoading ? t('正在加载朗读控制…') : label,
    "aria-label": label,
    "aria-busy": isLoading || undefined,
    "aria-expanded": expanded,
    "aria-haspopup": "dialog" as const,
    onPointerEnter: preloadControls,
    onPointerDown: handleIntentPointerDown,
    onFocus: preloadControls,
    onClick,
  };

  if (slot === "status-bar") {
    const playbackAction = isActive ? onTogglePlayback : undefined;
    const playbackLabel = state === "playing" ? t('暂停朗读') : t('继续朗读');
    const Icon = !playbackAction ? Volume2 : state === "playing" ? Pause : Play;
    return (
      <button
        {...sharedProps}
        {...(playbackAction && {
          onClick: playbackAction,
          title: playbackLabel,
          "aria-label": playbackLabel,
          "aria-expanded": undefined,
          "aria-haspopup": undefined,
        })}
        className="relative min-h-0 min-w-0 reader-status-action [&_svg]:size-3.5"
        style={isActive ? { color: uiScheme.link } : {}}
      >
        {isLoading ? (
          <Loader2
            className="h-4 w-4 animate-spin motion-reduce:animate-none"
            aria-hidden="true"
          />
        ) : (
          <Icon className="relative z-10 h-4 w-4" aria-hidden="true" />
        )}
        {state === "playing" && !isLoading && (
          <span aria-hidden="true" className="reader-tts-live-dot" />
        )}
      </button>
    );
  }

  const isMobileMenu = slot === "mobile-menu";

  return (
    <button
      {...sharedProps}
      className={
        isMobileMenu
          ? "reader-mobile-menu-item h-auto justify-start border-0"
          : "reader-chrome-btn relative"
      }
    >
      {isLoading ? (
        <>
          <Loader2
            className={
              isMobileMenu
                ? "h-4 w-4 shrink-0 animate-spin motion-reduce:animate-none"
                : "size-4 animate-spin motion-reduce:animate-none"
            }
            strokeWidth={1.5}
            aria-hidden="true"
          />
          <span className={isMobileMenu ? undefined : "sr-only"}>
            {isMobileMenu ? t('加载中…') : t('正在加载朗读控制')}
          </span>
        </>
      ) : (
        <>
          <Volume2
            className={isMobileMenu ? "size-4 opacity-80" : "size-4"}
            strokeWidth={1.5}
            style={isActive ? { color: uiScheme.link } : undefined}
            aria-hidden="true"
          />
          {!isMobileMenu && state === "playing" && (
            <span aria-hidden="true" className="reader-tts-live-dot" />
          )}
          <span className={isMobileMenu ? undefined : "sr-only"}>{t('朗读')}</span>
        </>
      )}
    </button>
  );
}
