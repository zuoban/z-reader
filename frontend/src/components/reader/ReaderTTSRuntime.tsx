import { useCallback, useEffect, useState } from 'react';
import { TTSControls } from '@/components/TTSControls';
import type { ThemeColors } from '@/hooks/useReaderTheme';
import { useTTS } from '@/hooks/useTTS';
import type { SpeechProvider } from '@/lib/auth-api';
import type { TTSState } from '@/lib/tts';
import type { ReaderViewHandle } from '@/lib/types';

// Defer /api/voices briefly after opening controls so it never contends with
// opening the panel or starting the first /api/ssml synthesis request.
const VOICE_FETCH_DEFER_MS = 180;

export interface ReaderTTSBridgeSummary {
  state: TTSState;
  preparing: boolean;
  resumePromptVisible: boolean;
  resumePromptMessage: string;
}

export interface ReaderTTSBridgeActions {
  stop: () => void;
  resume: () => Promise<void>;
  pause: () => void;
  restoreCurrentHighlight: () => void;
}

export interface ReaderTTSRuntimeProps {
  provider?: SpeechProvider;
  viewRef: React.RefObject<ReaderViewHandle | null>;
  bookId: string;
  chapterTitle?: string;
  expanded: boolean;
  onExpandedChange: (expanded: boolean) => void;
  uiScheme: ThemeColors;
  overlayContainer: HTMLDivElement | null;
  onSyncSummary: (summary: ReaderTTSBridgeSummary | null) => void;
  actionsRef: React.RefObject<ReaderTTSBridgeActions | null>;
}

export function ReaderTTSRuntime({
  provider,
  viewRef,
  bookId,
  chapterTitle,
  expanded,
  onExpandedChange,
  uiScheme,
  overlayContainer,
  onSyncSummary,
  actionsRef,
}: ReaderTTSRuntimeProps) {
  const [voicesEnabled, setVoicesEnabled] = useState(false);

  const {
    state,
    preparing,
    settings,
    updateSettings,
    start,
    stop,
    next,
    prev,
    resume,
    pause,
    warmFirstChunk,
    clearPreparedChunk,
    voices,
    voicesLoading,
    voicesError,
    reloadVoices,
    ttsStatus,
    sleepTimer,
    setSleepTimerForMinutes,
    clearSleepTimer,
    resumePromptVisible,
    resumePromptMessage,
    restoreCurrentHighlight,
  } = useTTS({
    viewRef,
    bookId,
    chapterTitle,
    voicesEnabled,
  });

  useEffect(() => {
    if (voicesEnabled || !expanded || preparing) return;
    const timer = window.setTimeout(() => {
      setVoicesEnabled(true);
    }, VOICE_FETCH_DEFER_MS);
    return () => window.clearTimeout(timer);
  }, [expanded, preparing, voicesEnabled]);

  useEffect(() => {
    if (expanded && state === 'stopped') {
      warmFirstChunk();
      return;
    }
    if (!expanded && state === 'stopped') {
      clearPreparedChunk();
    }
  }, [
    clearPreparedChunk,
    expanded,
    settings.rate,
    settings.style,
    settings.voiceName,
    state,
    warmFirstChunk,
  ]);

  useEffect(() => {
    actionsRef.current = {
      stop,
      resume,
      pause,
      restoreCurrentHighlight,
    };
    return () => {
      actionsRef.current = null;
    };
  }, [actionsRef, pause, restoreCurrentHighlight, resume, stop]);

  useEffect(() => {
    onSyncSummary({
      state,
      preparing,
      resumePromptVisible,
      resumePromptMessage,
    });
  }, [
    onSyncSummary,
    state,
    preparing,
    resumePromptVisible,
    resumePromptMessage,
  ]);

  useEffect(() => () => onSyncSummary(null), [onSyncSummary]);

  const handlePreviewStart = useCallback(() => {
    if (state === 'playing' || preparing) {
      pause();
    }
  }, [pause, preparing, state]);

  return (
    <TTSControls
      provider={provider}
      expanded={expanded}
      onExpandedChange={onExpandedChange}
      state={state}
      preparing={preparing}
      onPreviewStart={handlePreviewStart}
      settings={settings}
      voices={voices}
      voicesLoading={voicesLoading}
      voicesError={voicesError}
      onReloadVoices={reloadVoices}
      onStart={start}
      onStop={stop}
      onNext={next}
      onPrev={prev}
      onUpdateSettings={updateSettings}
      uiScheme={uiScheme}
      resumePromptVisible={resumePromptVisible}
      resumePromptMessage={resumePromptMessage}
      ttsStatus={ttsStatus}
      sleepTimer={sleepTimer}
      onSleepTimerMinutes={setSleepTimerForMinutes}
      onClearSleepTimer={clearSleepTimer}
      onResume={resume}
      overlayContainer={overlayContainer}
    />
  );
}
