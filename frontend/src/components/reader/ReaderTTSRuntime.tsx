'use client';

import { useEffect } from 'react';
import { TTSControls } from '@/components/TTSControls';
import { useTTS } from '@/hooks/useTTS';
import type { TTSControlsProps } from '@/components/TTSControls';
import type { ReaderViewHandle } from '@/lib/types';

export type ReaderTTSRuntimeState = Omit<ReturnType<typeof useTTS>, 'currentMark'>;

export interface ReaderTTSRuntimeProps {
  viewRef: React.RefObject<ReaderViewHandle | null>;
  bookId: string;
  onSync: (runtime: ReaderTTSRuntimeState | null) => void;
  controls: TTSControlsProps | null;
}

export function ReaderTTSRuntime({
  viewRef,
  bookId,
  onSync,
  controls,
}: ReaderTTSRuntimeProps) {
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
    voicesEnabled: true,
  });

  useEffect(() => {
    onSync({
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
    });
  }, [
    onSync,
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
  ]);

  useEffect(() => () => onSync(null), [onSync]);

  return controls ? <TTSControls {...controls} /> : null;
}
