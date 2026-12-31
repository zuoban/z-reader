import { useCallback, useEffect, useState } from 'react';
import { ReaderListeningView } from '@/components/reader/ReaderListeningView';
import { useCoverUrl } from '@/hooks/useCoverUrl';
import type {
  ReaderFontFamily,
  ReaderThemePreset,
  ThemeColors,
} from '@/hooks/useReaderThemeState';
import { useTTS } from '@/hooks/useTTS';
import { useTTSChapterTranscript } from '@/hooks/useTTSChapterTranscript';
import type { SpeechProvider } from '@/lib/auth-api';
import type { TTSState } from '@/lib/tts';
import type { ReaderViewHandle } from '@/lib/types';

// Defer secondary metadata requests briefly after opening so they never contend
// with opening the view or starting the first /api/ssml synthesis request.
const SECONDARY_FETCH_DEFER_MS = 180;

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
  jumpToCFI: (cfi: string, options?: { autoPlay?: boolean }) => Promise<boolean>;
}

export interface ReaderTTSRuntimeProps {
  provider?: SpeechProvider;
  viewRef: React.RefObject<ReaderViewHandle | null>;
  bookId: string;
  bookTitle?: string;
  bookAuthor?: string;
  bookFormat?: string;
  chapterTitle?: string;
  percentage?: number;
  currentCFI?: string;
  sectionIndex?: number | null;
  sectionCount?: number;
  preset?: ReaderThemePreset;
  fontFamily?: ReaderFontFamily;
  fontSize?: number;
  lineHeight?: number;
  expanded: boolean;
  onExpandedChange: (expanded: boolean) => void;
  uiScheme: ThemeColors;
  overlayContainer: HTMLDivElement | null;
  hasParentSheetOpen?: boolean;
  isCurrentBookmarked?: boolean;
  canCreateBookmark?: boolean;
  isSavingBookmark?: boolean;
  onCreateBookmark?: () => void | Promise<unknown>;
  onOpenTOC?: () => void;
  onOpenThemeSettings?: () => void;
  onCyclePreset?: () => void;
  onToggleShortcuts?: () => void;
  onPrevChapter?: () => void | Promise<void>;
  onNextChapter?: () => void | Promise<void>;
  onSyncSummary: (summary: ReaderTTSBridgeSummary | null) => void;
  actionsRef: React.RefObject<ReaderTTSBridgeActions | null>;
}

export function ReaderTTSRuntime({
  provider,
  viewRef,
  bookId,
  bookTitle = '',
  bookAuthor = '',
  bookFormat = '',
  chapterTitle,
  percentage = 0,
  currentCFI = '',
  sectionIndex = null,
  sectionCount = 0,
  preset = 'light',
  fontFamily = 'editorial',
  fontSize = 17,
  lineHeight = 1.75,
  expanded,
  onExpandedChange,
  uiScheme,
  overlayContainer,
  hasParentSheetOpen = false,
  isCurrentBookmarked = false,
  canCreateBookmark = false,
  isSavingBookmark = false,
  onCreateBookmark,
  onOpenTOC,
  onOpenThemeSettings,
  onCyclePreset,
  onToggleShortcuts,
  onPrevChapter,
  onNextChapter,
  onSyncSummary,
  actionsRef,
}: ReaderTTSRuntimeProps) {
  const [voicesEnabled, setVoicesEnabled] = useState(false);
  const [coverReady, setCoverReady] = useState(false);

  const { coverUrl, ref: coverRef } = useCoverUrl(
    bookId,
    undefined,
    undefined,
    coverReady,
  );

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
    jumpToCFI,
    warmFirstChunk,
    clearPreparedChunk,
    voices,
    voicesLoading,
    voicesError,
    reloadVoices,
    currentMark,
    ttsStatus,
    sleepTimer,
    setSleepTimerForMinutes,
    setSleepTimerEndOfChapter,
    clearSleepTimer,
    resumePromptVisible,
    resumePromptMessage,
    restoreCurrentHighlight,
  } = useTTS({
    viewRef,
    bookId,
    chapterTitle,
    voicesEnabled,
    coverUrl,
  });

  const transcript = useTTSChapterTranscript({
    enabled: expanded,
    viewRef,
    sectionIndex,
    currentCFI,
    currentMark,
    state,
    rate: settings.rate,
    highlightMode: settings.highlightMode,
  });

  useEffect(() => {
    if (voicesEnabled || !expanded || preparing) return;
    const timer = window.setTimeout(() => {
      setVoicesEnabled(true);
    }, SECONDARY_FETCH_DEFER_MS);
    return () => window.clearTimeout(timer);
  }, [expanded, preparing, voicesEnabled]);

  useEffect(() => {
    if (!expanded || coverReady || preparing) return;
    const timer = window.setTimeout(() => {
      setCoverReady(true);
    }, SECONDARY_FETCH_DEFER_MS);
    return () => window.clearTimeout(timer);
  }, [coverReady, expanded, preparing]);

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
      jumpToCFI,
    };
    return () => {
      actionsRef.current = null;
    };
  }, [actionsRef, jumpToCFI, pause, restoreCurrentHighlight, resume, stop]);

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
    <ReaderListeningView
      expanded={expanded}
      onExpandedChange={onExpandedChange}
      provider={provider}
      bookId={bookId}
      bookTitle={bookTitle}
      bookAuthor={bookAuthor}
      bookFormat={bookFormat}
      chapterTitle={chapterTitle}
      percentage={percentage}
      sectionIndex={sectionIndex}
      sectionCount={sectionCount}
      coverUrl={coverUrl}
      coverRef={coverRef}
      state={state}
      preparing={preparing}
      settings={settings}
      voices={voices}
      voicesLoading={voicesLoading}
      voicesError={voicesError}
      onReloadVoices={reloadVoices}
      onStart={start}
      onStop={stop}
      onNext={next}
      onPrev={prev}
      onJumpToCFI={jumpToCFI}
      onUpdateSettings={updateSettings}
      onPreviewStart={handlePreviewStart}
      onResume={resume}
      resumePromptVisible={resumePromptVisible}
      resumePromptMessage={resumePromptMessage}
      ttsStatus={ttsStatus}
      sleepTimer={sleepTimer}
      onSleepTimerMinutes={setSleepTimerForMinutes}
      onSleepTimerEndOfChapter={setSleepTimerEndOfChapter}
      onClearSleepTimer={clearSleepTimer}
      paragraphs={transcript.paragraphs}
      sentences={transcript.sentences}
      transcriptLoading={transcript.loading}
      activeSentenceIndex={transcript.activeIndex}
      activeSentence={transcript.activeSentence}
      activeWordRange={transcript.activeWordRange}
      remainingSeconds={transcript.remainingSeconds}
      estimateRemainingFromIndex={transcript.estimateRemainingFromIndex}
      preset={preset}
      fontFamily={fontFamily}
      fontSize={fontSize}
      lineHeight={lineHeight}
      uiScheme={uiScheme}
      overlayContainer={overlayContainer}
      hasParentSheetOpen={hasParentSheetOpen}
      isCurrentBookmarked={isCurrentBookmarked}
      canCreateBookmark={canCreateBookmark}
      isSavingBookmark={isSavingBookmark}
      onCreateBookmark={onCreateBookmark}
      onOpenTOC={onOpenTOC}
      onOpenThemeSettings={onOpenThemeSettings}
      onCyclePreset={onCyclePreset}
      onToggleShortcuts={onToggleShortcuts}
      onPrevChapter={onPrevChapter}
      onNextChapter={onNextChapter}
    />
  );
}
