import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from '@/lib/toast';
import { backendTTS, buildAzureSSML, getTextFromSSML, loadTTSSettings } from '@/lib/tts';
import {
  TTS_BUFFER_SECONDS,
  TTS_CHUNK_SECONDS,
  TTS_FIRST_CHUNK_SECONDS,
  TTS_SECOND_CHUNK_SECONDS,
  TTSSpeechBuffer,
} from '@/lib/tts-batch';
import { formatRemainingTime, normalizeMetadataText } from '@/lib/tts-helpers';
import { classifyTTSError, retryTTSRequest } from '@/lib/tts-request';
import { recordTTSDiagnostic } from '@/lib/tts-diagnostics';
import { parseReaderLocator } from '@/lib/reader-locator';
import { speechSpeed } from '@/lib/tts-text';
import { useTTSForegroundResume } from '@/hooks/useTTSForegroundResume';
import { useTTSMediaSession, type TTSMediaPositionState } from '@/hooks/useTTSMediaSession';
import { useTTSResumePrompt } from '@/hooks/useTTSResumePrompt';
import { useTTSSession } from '@/hooks/useTTSSession';
import { useTTSSleepTimer } from '@/hooks/useTTSSleepTimer';
import { useTTSVoices } from '@/hooks/useTTSVoices';
import { useWakeLock } from '@/hooks/useWakeLock';
import { t } from '@/locales';
import type { TTSMark, TTSSettings, TTSState } from '@/lib/tts';
import type { TTSAudioChunk } from '@/lib/tts-batch';
import type { TTSVisibleStatus } from '@/lib/tts-helpers';
import type { ReaderViewHandle } from '@/lib/types';

interface UseTTSOptions {
  viewRef: React.RefObject<ReaderViewHandle | null>;
  bookId?: string;
  voicesEnabled?: boolean;
  chapterTitle?: string;
  coverUrl?: string | null;
}

function extractSectionFromCfi(cfi?: string | null): number | null {
  if (!cfi) return null;
  const parsed = parseReaderLocator(cfi);
  if (parsed?.kind === 'reflow' || parsed?.kind === 'legacy-cfi') return parsed.section;
  return null;
}

interface PreparedFirstChunk {
  startCFI: string | undefined;
  synthesisKey: string;
  source: TTSSpeechBuffer;
  chunk: TTSAudioChunk | null;
  chunkPromise: Promise<TTSAudioChunk | null>;
  settled: boolean;
  adopted: boolean;
}

type ResumePromptState = {
  message?: string;
  requiresExplicitResume?: boolean;
} | null;

const LOCAL_RATE_MIN = -25;
const LOCAL_RATE_MAX = 100;

function isLocalPlaybackRate(rate: number): boolean {
  return Number.isFinite(rate) && rate >= LOCAL_RATE_MIN && rate <= LOCAL_RATE_MAX;
}

function canonicalSynthesisSettings(settings: TTSSettings): TTSSettings {
  return isLocalPlaybackRate(settings.rate) ? { ...settings, rate: 0 } : settings;
}

function effectivePlaybackRate(rate: number): number {
  return isLocalPlaybackRate(rate) ? speechSpeed(rate) : 1;
}

function nextChunkTargetSeconds(
  lastChunk: TTSAudioChunk | null,
  isFirstFollowUp: boolean,
): number {
  if (isFirstFollowUp && (lastChunk?.estimatedSeconds ?? 0) <= TTS_FIRST_CHUNK_SECONDS + 0.5) {
    return TTS_SECOND_CHUNK_SECONDS;
  }
  return TTS_CHUNK_SECONDS;
}

function requeuePendingChunks(pending: TTSAudioChunk[], chunks: TTSAudioChunk[]): void {
  if (!chunks.length) return;
  for (let i = chunks.length - 1; i >= 0; i -= 1) {
    const chunk = chunks[i];
    if (
      !pending.some(
        item =>
          item === chunk ||
          (item.startIndex === chunk.startIndex && item.endIndex === chunk.endIndex),
      )
    ) {
      pending.unshift(chunk);
    }
  }
  pending.sort((a, b) => a.startIndex - b.startIndex);
}

export function useTTS({
  viewRef,
  bookId,
  voicesEnabled = false,
  chapterTitle,
  coverUrl,
}: UseTTSOptions) {
  const [state, setState] = useState<TTSState>('stopped');
  const stateRef = useRef<TTSState>('stopped');
  const [settings, setSettings] = useState<TTSSettings>(loadTTSSettings);
  const settingsRef = useRef(settings);
  const [currentMark, setCurrentMark] = useState<TTSMark | null>(null);
  const currentMarkRef = useRef<TTSMark | null>(null);
  const [preparing, setPreparing] = useState(false);
  const [resumePrompt, setResumePromptState] = useState<ResumePromptState>(null);
  const resumePromptRef = useRef<ResumePromptState>(null);
  const setResumePrompt = useCallback((next: ResumePromptState) => {
    resumePromptRef.current = next;
    setResumePromptState(next);
  }, []);
  const resumePromptVisible = resumePrompt !== null;
  const resumePromptMessage = resumePrompt?.message ?? t('朗读被系统中断，点击继续朗读。');
  const [ttsStatus, setTTSStatus] = useState<TTSVisibleStatus>({
    headline: t('准备朗读'), detail: t('选择开始后从当前位置朗读'), tone: 'idle',
  });
  const sourceRef = useRef<TTSSpeechBuffer | null>(null);
  const preparedChunkRef = useRef<PreparedFirstChunk | null>(null);
  const currentChunkRef = useRef<TTSAudioChunk | null>(null);
  const decodeRecoveryRef = useRef<{
    ssml: string;
    pending: boolean;
  } | null>(null);
  const pendingRef = useRef<TTSAudioChunk[]>([]);
  const appendedChunksRef = useRef<TTSAudioChunk[]>([]);
  const playedChunksRef = useRef<TTSAudioChunk[]>([]);
  const appendingGaplessRef = useRef(false);
  const gaplessRetryChunkRef = useRef<TTSAudioChunk | null>(null);
  const sourceExhaustedRef = useRef(false);
  const generationRef = useRef(0);
  const operationRef = useRef(0);
  const fillingRef = useRef<{ generation: number; next: Promise<void> } | null>(null);
  const retryControllerRef = useRef<AbortController | null>(null);
  const durationRatioRef = useRef(new Map<string, number>());
  const measuredChunkRef = useRef<TTSAudioChunk | null>(null);
  const lastHighlightCFIRef = useRef<string | null>(null);
  const pendingStartCFIRef = useRef<string | null>(null);
  const chapterSleepSectionRef = useRef<number | null>(null);
  const lastMediaPositionRef = useRef<{ position: number; duration: number; rate: number } | null>(
    null,
  );
  const updateMediaPositionRef = useRef<(next: TTSMediaPositionState | null) => void>(() => {});
  const chunkTransitionRef = useRef<number | null>(null);
  const resumingRef = useRef<number | null>(null);
  const shouldResumeOnForegroundRef = useRef(false);
  const startRef = useRef<() => Promise<void>>(async () => {});
  const stopRef = useRef<(reason?: 'sleep') => void>(() => {});
  const nextRef = useRef<() => Promise<void>>(async () => {});
  const prevRef = useRef<() => Promise<void>>(async () => {});
  const playChunkRef = useRef<
    (chunk: TTSAudioChunk, op: number, options?: { resumeFromCurrentMark?: boolean }) => Promise<boolean>
  >(async () => false);
  const preloadRef = useRef<() => Promise<void>>(async () => {});
  const tryAppendGaplessRef = useRef<() => Promise<void>>(async () => {});
  const advanceRef = useRef<() => Promise<void>>(async () => {});
  const highlightRef = useRef<() => Promise<void>>(async () => {});
  const isLikelyIOS = useMemo(() => typeof navigator !== 'undefined' &&
    (/iPad|iPhone|iPod/.test(navigator.userAgent) ||
      (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)), []);
  const { voices, voicesLoading, voicesError, loadVoices } = useTTSVoices(
    settings.voiceName, voicesEnabled,
  );
  const { requestWakeLock, releaseWakeLock } = useWakeLock();
  const dismissResumePrompt = useCallback(() => {
    setResumePrompt(null);
    toast.dismiss('tts-resume-hint');
  }, [setResumePrompt]);
  const { loadTTSSession, saveTTSSession, flushTTSSession: writeTTSSession, clearTTSSession } = useTTSSession({
    bookId, viewRef, currentMarkRef,
  });
  const flushTTSSession = useCallback(() => {
    if (currentMarkRef.current || stateRef.current !== 'stopped') writeTTSSession();
  }, [writeTTSSession]);
  const handleSleepExpire = useCallback(() => stopRef.current('sleep'), []);
  const {
    sleepTimer,
    sleepTimerRef,
    setSleepTimerForMinutes: rawSetSleepTimerForMinutes,
    setSleepTimerEndOfChapter: rawSetSleepTimerEndOfChapter,
    clearSleepTimer: rawClearSleepTimer,
  } = useTTSSleepTimer({ onExpire: handleSleepExpire, updateVisibleStatus: setTTSStatus });
  const setSleepTimerForMinutes = useCallback((minutes: number) => {
    chapterSleepSectionRef.current = null;
    rawSetSleepTimerForMinutes(minutes);
  }, [rawSetSleepTimerForMinutes]);
  const setSleepTimerEndOfChapter = useCallback(() => {
    chapterSleepSectionRef.current = extractSectionFromCfi(
      currentMarkRef.current?.sentenceCfi ||
      currentMarkRef.current?.cfi ||
      pendingStartCFIRef.current ||
      viewRef.current?.lastLocation?.cfi,
    );
    rawSetSleepTimerEndOfChapter();
  }, [rawSetSleepTimerEndOfChapter, viewRef]);
  const clearSleepTimer = useCallback(() => {
    chapterSleepSectionRef.current = null;
    rawClearSleepTimer();
  }, [rawClearSleepTimer]);
  const logTTS = useCallback((event: string, detail?: Record<string, unknown>) => {
    recordTTSDiagnostic(event, detail as Record<string, string | number | boolean | null>);
    if (process.env.NODE_ENV === 'development') console.info(`[tts] ${event}`, detail ?? {});
  }, []);
  const synthesisKey = useCallback(() => {
    const synth = canonicalSynthesisSettings(settingsRef.current);
    return JSON.stringify([synth.voiceName, synth.rate, synth.style]);
  }, []);
  const sleepExpired = useCallback(() => {
    const timer = sleepTimerRef.current;
    if (timer.mode !== 'minutes' || !timer.endsAt || Date.now() < timer.endsAt) return false;
    handleSleepExpire();
    return true;
  }, [handleSleepExpire, sleepTimerRef]);

  const syncHighlight = useCallback(async () => {
    if (document.visibilityState !== 'visible') return;
    const mark = currentMarkRef.current;
    const view = viewRef.current;
    const cfi = settingsRef.current.highlightMode === 'sentence'
      ? mark?.sentenceCfi || mark?.cfi : mark?.cfi;
    if (!mark || !cfi || !view?.resolveCFI || lastHighlightCFIRef.current === cfi) return;
    const generation = generationRef.current;
    try {
      const { index, anchor } = view.resolveCFI(cfi);
      let content = view.renderer?.getContents?.().find(item => item.index === index);
      if (!content) {
        await view.goTo?.(cfi);
        content = view.renderer?.getContents?.().find(item => item.index === index);
      }
      if (!content || generation !== generationRef.current ||
          mark !== currentMarkRef.current || document.visibilityState !== 'visible') return;
      const range = anchor(content.doc, content.root);
      if (!range) return;
      mark.range = range;
      lastHighlightCFIRef.current = cfi;
      view.renderer?.scrollToAnchor?.(range, true);
    } catch (error) {
      logTTS('highlight-unavailable', { message: error instanceof Error ? error.message : 'unknown' });
    }
  }, [logTTS, viewRef]);
  useEffect(() => { highlightRef.current = syncHighlight; }, [syncHighlight]);
  const restoreCurrentHighlight = useCallback(() => {
    lastHighlightCFIRef.current = null;
    void highlightRef.current();
  }, []);

  const clearPreparedChunk = useCallback(() => {
    const prepared = preparedChunkRef.current;
    if (!prepared) return;
    preparedChunkRef.current = null;
    if (!prepared.adopted) prepared.source.dispose();
  }, []);

  const resolveStartCFI = useCallback((fromCFI?: string): string | undefined => {
    return (
      fromCFI ||
      pendingStartCFIRef.current ||
      currentMarkRef.current?.cfi ||
      currentMarkRef.current?.sentenceCfi ||
      loadTTSSession()?.cfi ||
      viewRef.current?.lastLocation?.cfi
    );
  }, [loadTTSSession, viewRef]);

  // Strictly local first-chunk extraction when the TTS panel opens while idle:
  // never calls /api/ssml or /api/tts and never starts audio playback.
  const warmFirstChunk = useCallback(() => {
    if (
      stateRef.current !== 'stopped' ||
      currentChunkRef.current !== null ||
      chunkTransitionRef.current !== null
    ) {
      return;
    }
    const view = viewRef.current;
    if (!view?.getTTSSentences) return;
    const startCFI = resolveStartCFI();
    const key = synthesisKey();
    const existing = preparedChunkRef.current;
    if (existing && existing.startCFI === startCFI && existing.synthesisKey === key) {
      return;
    }
    clearPreparedChunk();
    let source: TTSSpeechBuffer;
    try {
      source = new TTSSpeechBuffer(view.getTTSSentences(startCFI));
    } catch {
      return;
    }
    const synthSettings = canonicalSynthesisSettings(settingsRef.current);
    const chunkPromise = source.chunk(0, TTS_FIRST_CHUNK_SECONDS, synthSettings);
    const entry: PreparedFirstChunk = {
      startCFI,
      synthesisKey: key,
      source,
      chunk: null,
      chunkPromise,
      settled: false,
      adopted: false,
    };
    preparedChunkRef.current = entry;
    void chunkPromise.then(
      (chunk) => {
        if (preparedChunkRef.current !== entry) {
          if (!entry.adopted) source.dispose();
          return;
        }
        if (!chunk) {
          preparedChunkRef.current = null;
          source.dispose();
          return;
        }
        entry.chunk = chunk;
        entry.settled = true;
      },
      () => {
        if (preparedChunkRef.current === entry) {
          preparedChunkRef.current = null;
          source.dispose();
        } else if (!entry.adopted) {
          source.dispose();
        }
      },
    );
  }, [clearPreparedChunk, resolveStartCFI, synthesisKey, viewRef]);

  const resetBuffer = useCallback(() => {
    clearPreparedChunk();
    retryControllerRef.current?.abort();
    retryControllerRef.current = null;
    setPreparing(false);
    ++generationRef.current;
    ++operationRef.current;
    chunkTransitionRef.current = null;
    resumingRef.current = null;
    sourceRef.current?.dispose();
    sourceRef.current = null;
    currentChunkRef.current = null;
    decodeRecoveryRef.current = null;
    pendingRef.current = [];
    appendedChunksRef.current = [];
    playedChunksRef.current = [];
    appendingGaplessRef.current = false;
    gaplessRetryChunkRef.current = null;
    sourceExhaustedRef.current = false;
    fillingRef.current = null;
    measuredChunkRef.current = null;
    lastHighlightCFIRef.current = null;
    lastMediaPositionRef.current = null;
    backendTTS.stop();
    backendTTS.clearPreloadQueueOnly();
  }, [clearPreparedChunk]);

  const stop = useCallback((reason?: 'sleep') => {
    shouldResumeOnForegroundRef.current = false;
    pendingStartCFIRef.current = null;
    chapterSleepSectionRef.current = null;
    if (reason === 'sleep') {
      if (currentMarkRef.current) flushTTSSession();
    } else {
      clearTTSSession();
    }
    resetBuffer();
    clearSleepTimer();
    if (reason === 'sleep') {
      setTTSStatus({ headline: t('睡眠定时已结束'), detail: t('已自动停止朗读'), tone: 'idle' });
    }
    dismissResumePrompt();
    currentMarkRef.current = null;
    setCurrentMark(null);
    window.getSelection()?.removeAllRanges();
    viewRef.current?.renderer?.clearHighlight?.();
    viewRef.current?.renderer?.getContents?.().forEach(({ doc }) => {
      doc.getSelection?.()?.removeAllRanges();
    });
    void releaseWakeLock();
  }, [clearSleepTimer, clearTTSSession, dismissResumePrompt, flushTTSSession,
    releaseWakeLock, resetBuffer, viewRef]);
  useEffect(() => { stopRef.current = stop; }, [stop]);

  const pause = useCallback(() => {
    retryControllerRef.current?.abort();
    retryControllerRef.current = null;
    setPreparing(false);
    shouldResumeOnForegroundRef.current = false;
    ++operationRef.current;
    chunkTransitionRef.current = null;
    resumingRef.current = null;
    backendTTS.pause();
    dismissResumePrompt();
    flushTTSSession();
    void releaseWakeLock();
  }, [dismissResumePrompt, releaseWakeLock, flushTTSSession]);

  const tryAppendGapless = useCallback(async () => {
    if (
      appendingGaplessRef.current ||
      gaplessRetryChunkRef.current !== null ||
      !backendTTS.canAppendGapless() ||
      !shouldResumeOnForegroundRef.current ||
      decodeRecoveryRef.current?.pending
    ) {
      return;
    }
    const appendedCount = appendedChunksRef.current.length;
    if (appendedCount >= 2) return;
    if (appendedCount === 1 && appendedChunksRef.current[0].estimatedSeconds >= 6) return;
    const nextChunk = pendingRef.current[0];
    if (!nextChunk) {
      if (sourceExhaustedRef.current) backendTTS.finishGapless();
      return;
    }
    const generation = generationRef.current;
    appendingGaplessRef.current = true;
    pendingRef.current.shift();
    appendedChunksRef.current.push(nextChunk);
    try {
      const ok = await backendTTS.appendGaplessChunk(
        nextChunk.ssml, nextChunk.marks, nextChunk.estimatedSeconds,
      );
      if (generation !== generationRef.current) return;
      if (!ok) {
        const idx = appendedChunksRef.current.indexOf(nextChunk);
        if (idx >= 0) appendedChunksRef.current.splice(idx, 1);
        if (gaplessRetryChunkRef.current !== nextChunk) {
          requeuePendingChunks(pendingRef.current, [nextChunk]);
        }
      }
    } finally {
      if (generation === generationRef.current) {
        appendingGaplessRef.current = false;
      }
    }
  }, []);
  useEffect(() => { tryAppendGaplessRef.current = tryAppendGapless; }, [tryAppendGapless]);

  const preloadBuffer = useCallback(async () => {
    const source = sourceRef.current;
    const chunk = currentChunkRef.current;
    const generation = generationRef.current;
    if (!source || !chunk) return;
    if (fillingRef.current?.generation === generation) return;
    const entry = { generation, next: Promise.resolve() };
    fillingRef.current = entry;
    const ratio = durationRatioRef.current.get(synthesisKey()) ?? 1;
    const targetBufferSeconds = (TTS_BUFFER_SECONDS * effectivePlaybackRate(settingsRef.current.rate)) / ratio;
    const bufferSeconds = (chunks: TTSAudioChunk[]) =>
      chunks.reduce((sum, item) => sum + item.estimatedSeconds * ratio, 0);
    const preloadPending = () => {
      // Shift chunk N+1 into the active continuous MediaSource first so we don't
      // fire a duplicate background full-blob download that gets cancelled immediately.
      void tryAppendGaplessRef.current();
      const pending = pendingRef.current.map(item => item.ssml);
      if (pending.length) {
        void backendTTS.preloadMultiple(pending).then(() => {
          if (generation !== generationRef.current) return;
          const ready = pendingRef.current.filter(item => backendTTS.hasAudio(item.ssml));
          logTTS('buffer-ready', { seconds: Math.round(bufferSeconds(ready)), chunks: ready.length });
        });
      }
    };
    const queuedRetryChunks = () => {
      const retry = gaplessRetryChunkRef.current;
      return retry && retry !== currentChunkRef.current ? [retry] : [];
    };
    try {
      preloadPending();
      const synthSettings = canonicalSynthesisSettings(settingsRef.current);
      while (
        generation === generationRef.current &&
        bufferSeconds([
          ...appendedChunksRef.current,
          ...queuedRetryChunks(),
          ...pendingRef.current,
        ]) < targetBufferSeconds
      ) {
        const lastQueued =
          pendingRef.current.at(-1) ??
          gaplessRetryChunkRef.current ??
          appendedChunksRef.current.at(-1) ??
          currentChunkRef.current;
        const from = lastQueued?.endIndex;
        if (from === undefined) break;
        const isFirstFollowUp =
          pendingRef.current.length === 0 &&
          appendedChunksRef.current.length === 0 &&
          queuedRetryChunks().length === 0;
        const chunkTarget = nextChunkTargetSeconds(currentChunkRef.current, isFirstFollowUp);
        const read = source.chunk(from + 1, chunkTarget, synthSettings)
          .then(next => {
            if (generation !== generationRef.current) return false;
            if (!next) {
              sourceExhaustedRef.current = true;
              if (
                pendingRef.current.length === 0 &&
                gaplessRetryChunkRef.current === null &&
                backendTTS.canAppendGapless()
              ) {
                backendTTS.finishGapless();
              }
              return false;
            }
            pendingRef.current.push(next);
            preloadPending();
            return true;
          });
        // Continuation waits only until the next chunk is queued, even if a
        // later chapter read is still in progress.
        entry.next = read.then(() => {}, () => {});
        if (!await read) break;
      }
    } catch (error) {
      if (generation === generationRef.current) {
        logTTS('buffer-error', { message: error instanceof Error ? error.message : 'unknown' });
      }
    } finally {
      if (fillingRef.current === entry) fillingRef.current = null;
    }
  }, [logTTS, synthesisKey]);
  useEffect(() => { preloadRef.current = preloadBuffer; }, [preloadBuffer]);

  const resolveUnplayedChunk = useCallback(async (chunk: TTSAudioChunk): Promise<TTSAudioChunk> => {
    const markIndex = currentMarkRef.current?.sentenceIndex;
    if (
      markIndex === undefined ||
      markIndex <= chunk.startIndex ||
      markIndex > chunk.endIndex
    ) {
      return chunk;
    }
    const source = sourceRef.current;
    if (!source) return chunk;
    const trimmed = await source.chunk(
      markIndex,
      Math.max(TTS_CHUNK_SECONDS, chunk.estimatedSeconds),
      canonicalSynthesisSettings(settingsRef.current),
      chunk.endIndex,
    );
    return trimmed ?? chunk;
  }, []);

  const playChunk = useCallback(async (
    chunk: TTSAudioChunk,
    operation: number,
    options?: { resumeFromCurrentMark?: boolean },
  ) => {
    const active = () => operation === operationRef.current && shouldResumeOnForegroundRef.current;
    const isSameChunk = currentChunkRef.current === chunk;
    if (!isSameChunk) decodeRecoveryRef.current = null;
    const recovery = decodeRecoveryRef.current;
    retryControllerRef.current?.abort();
    const controller = new AbortController();
    retryControllerRef.current = controller;
    setPreparing(true);
    try {
      let targetChunk = chunk;
      if (options?.resumeFromCurrentMark) {
        targetChunk = await resolveUnplayedChunk(chunk);
        if (!active() || sleepExpired()) return false;
        if (targetChunk !== chunk && recovery?.pending) {
          recovery.ssml = targetChunk.ssml;
        }
      }
      currentChunkRef.current = targetChunk;
      if (gaplessRetryChunkRef.current) {
        const priorRetry = gaplessRetryChunkRef.current;
        gaplessRetryChunkRef.current = null;
        if (priorRetry !== chunk && priorRetry.startIndex > targetChunk.endIndex) {
          requeuePendingChunks(pendingRef.current, [priorRetry]);
        }
      }
      let ssml = recovery?.pending ? recovery.ssml : targetChunk.ssml;
      let fallback = ssml !== targetChunk.ssml;
      let retried = false;
      for (;;) {
        if (!active() || sleepExpired()) return false;
        setTTSStatus({ headline: t('正在准备朗读'), detail: t('音频准备好后会自动播放'), tone: 'active' });
        try {
          backendTTS.setPlaybackRate(effectivePlaybackRate(settingsRef.current.rate));
          await retryTTSRequest(
            () => backendTTS.speak(
              ssml,
              targetChunk.marks,
              true,
              recovery?.pending,
              targetChunk.estimatedSeconds,
            ),
            {
              signal: controller.signal,
              onRetry: (attempt, delayMs, kind) => {
                retried = true;
                logTTS('request-retry', { attempt, delayMs, kind });
                setTTSStatus({ headline: t('正在重试朗读'),
                  detail: t('{0} 秒后重试，可随时停止', Math.ceil(delayMs / 1000)), tone: 'warning' });
              },
            },
          );
        } catch (error) {
          if (!active() || classifyTTSError(error) === 'cancelled') return false;
          if (!fallback && classifyTTSError(error) === 'invalid-ssml') {
            fallback = true;
            ssml = buildAzureSSML(
              getTextFromSSML(targetChunk.ssml),
              canonicalSynthesisSettings(settingsRef.current),
            );
            continue;
          }
          throw error;
        }
        if (!active() || decodeRecoveryRef.current !== recovery) return false;
        if (recovery) recovery.pending = false;
        if (resumePromptVisible || retried) logTTS('recovery-success');
        dismissResumePrompt();
        void preloadRef.current();
        return true;
      }
    } catch (error) {
      if (!active() || decodeRecoveryRef.current !== recovery ||
          classifyTTSError(error) === 'cancelled') return false;
      const kind = classifyTTSError(error);
      logTTS('play-failed', { kind });
      backendTTS.pause();
      flushTTSSession();
      const message = kind === 'timeout'
        ? t('语音请求超时，点击继续可从当前片段恢复。')
        : t('朗读暂时中断，点击继续可从当前片段恢复。');
      if (recovery?.pending) {
        setTTSStatus({ headline: t('无法重新获取音频'), detail: message, tone: 'warning' });
      }
      setResumePrompt({
        message,
        requiresExplicitResume: Boolean(recovery?.pending || kind !== 'permission'),
      });
      return false;
    } finally {
      if (retryControllerRef.current === controller) retryControllerRef.current = null;
      if (operation === operationRef.current) setPreparing(false);
    }
  }, [
    dismissResumePrompt,
    flushTTSSession,
    logTTS,
    resolveUnplayedChunk,
    resumePromptVisible,
    setResumePrompt,
    sleepExpired,
  ]);
  useEffect(() => { playChunkRef.current = playChunk; }, [playChunk]);

  const advance = useCallback(async () => {
    if (chunkTransitionRef.current !== null || decodeRecoveryRef.current?.pending ||
        !shouldResumeOnForegroundRef.current || sleepExpired()) return;
    const operation = operationRef.current;
    chunkTransitionRef.current = operation;
    try {
      // Wait only for an already running buffer fill, never for reader layout.
      const retryChunk = gaplessRetryChunkRef.current;
      if (retryChunk) {
        appendedChunksRef.current = [];
        playedChunksRef.current = [];
        await playChunkRef.current(retryChunk, operation, { resumeFromCurrentMark: true });
        return;
      }
      if (!pendingRef.current.length && !appendedChunksRef.current.length) {
        await fillingRef.current?.next;
      }
      if (operation !== operationRef.current || !shouldResumeOnForegroundRef.current) return;
      const chunk = pendingRef.current.shift() ?? await sourceRef.current?.chunk(
        (appendedChunksRef.current.at(-1)?.endIndex ?? currentChunkRef.current?.endIndex ?? -1) + 1,
        nextChunkTargetSeconds(currentChunkRef.current, true),
        canonicalSynthesisSettings(settingsRef.current),
      );
      if (operation !== operationRef.current || !shouldResumeOnForegroundRef.current) return;
      if (!chunk) { stopRef.current(); return; }
      appendedChunksRef.current = [];
      playedChunksRef.current = [];
      await playChunkRef.current(chunk, operation);
    } catch (error) {
      if (operation !== operationRef.current) return;
      logTTS('continuation-error', { message: error instanceof Error ? error.message : 'unknown' });
      shouldResumeOnForegroundRef.current = false;
      backendTTS.pause();
      flushTTSSession();
      setResumePrompt({ message: t('暂时无法读取后续正文，点击继续可重新加载。'), requiresExplicitResume: true });
    } finally {
      if (chunkTransitionRef.current === operation) chunkTransitionRef.current = null;
    }
  }, [flushTTSSession, logTTS, setResumePrompt, sleepExpired]);
  useEffect(() => { advanceRef.current = advance; }, [advance]);

  const begin = useCallback(async (fromCFI?: string) => {
    const view = viewRef.current;
    if (!view?.getTTSSentences) {
      setTTSStatus({ headline: t('当前文档暂不支持朗读'), tone: 'warning' });
      return;
    }
    const startCFI = resolveStartCFI(fromCFI);
    pendingStartCFIRef.current = null;
    if (sleepTimerRef.current.mode === 'chapter') {
      chapterSleepSectionRef.current = extractSectionFromCfi(startCFI);
    }
    const key = synthesisKey();
    let prepared: PreparedFirstChunk | null = null;
    const candidate = preparedChunkRef.current;
    if (candidate && candidate.startCFI === startCFI && candidate.synthesisKey === key) {
      candidate.adopted = true;
      preparedChunkRef.current = null;
      prepared = candidate;
    }
    resetBuffer();
    backendTTS.beginSession();
    shouldResumeOnForegroundRef.current = true;
    const operation = operationRef.current;
    const source = prepared
      ? prepared.source
      : new TTSSpeechBuffer(view.getTTSSentences(startCFI));
    sourceRef.current = source;
    chunkTransitionRef.current = operation;
    setPreparing(true);
    try {
      const chunk = prepared
        ? (prepared.settled ? prepared.chunk : await prepared.chunkPromise)
        : await source.chunk(
            0, TTS_FIRST_CHUNK_SECONDS, canonicalSynthesisSettings(settingsRef.current),
          );
      if (operation !== operationRef.current || !shouldResumeOnForegroundRef.current) return;
      if (!chunk) { stopRef.current(); return; }
      if (await playChunkRef.current(chunk, operation)) void requestWakeLock();
    } catch (error) {
      if (operation !== operationRef.current) return;
      logTTS('start-error', { message: error instanceof Error ? error.message : 'unknown' });
      backendTTS.pause();
      setResumePrompt({ requiresExplicitResume: true });
    } finally {
      if (chunkTransitionRef.current === operation) chunkTransitionRef.current = null;
      if (operation === operationRef.current) setPreparing(false);
    }
  }, [logTTS, requestWakeLock, resetBuffer, resolveStartCFI, setResumePrompt, sleepTimerRef, synthesisKey, viewRef]);

  const resume = useCallback(async () => {
    // Chapter reads can still be pending before a synthesis controller exists.
    if (chunkTransitionRef.current !== null || resumingRef.current !== null) return;
    if (sleepExpired()) return;
    shouldResumeOnForegroundRef.current = true;
    if (stateRef.current === 'playing' && !backendTTS.needsResume() && !backendTTS.hasEnded()) return;
    const operation = ++operationRef.current;
    resumingRef.current = operation;
    const recovery = decodeRecoveryRef.current;
    try {
      const chunk = currentChunkRef.current;
      if (!recovery?.pending && backendTTS.hasCurrentAudio()) {
        await backendTTS.resume();
      } else if (!recovery?.pending && backendTTS.hasEnded()) {
        await advanceRef.current();
      } else if (chunk) {
        if (!await playChunkRef.current(chunk, operation, { resumeFromCurrentMark: true })) return;
      } else {
        await begin();
        return;
      }
      if (operation !== operationRef.current || backendTTS.getState() !== 'playing') return;
      dismissResumePrompt();
      await requestWakeLock();
      void highlightRef.current();
      void preloadRef.current();
    } catch (error) {
      if (operation !== operationRef.current || decodeRecoveryRef.current !== recovery) return;
      const kind = classifyTTSError(error);
      logTTS('resume-error', { kind, message: error instanceof Error ? error.message : 'unknown' });
      backendTTS.pause();
      setResumePrompt({
        message: kind === 'permission' ? t('朗读被系统中断，轻触即可继续。') : undefined,
        requiresExplicitResume: kind !== 'permission',
      });
    } finally {
      if (resumingRef.current === operation) resumingRef.current = null;
    }
  }, [begin, dismissResumePrompt, logTTS, requestWakeLock, setResumePrompt, sleepExpired]);
  useEffect(() => { startRef.current = resume; }, [resume]);
  const start = useCallback(async () => {
    if (preparing || (stateRef.current === 'playing' && !backendTTS.needsResume())) {
      pause();
      return false;
    }
    if (stateRef.current === 'paused' || currentChunkRef.current) await resume();
    else await begin();
    return backendTTS.getState() === 'playing' && !backendTTS.needsResume();
  }, [begin, pause, preparing, resume]);

  const jumpToCFI = useCallback(async (
    cfi: string,
    options?: { autoPlay?: boolean },
  ): Promise<boolean> => {
    if (!cfi) return false;
    const autoPlay = options?.autoPlay ?? true;
    const targetSection = extractSectionFromCfi(cfi);
    if (sleepTimerRef.current.mode === 'chapter' && targetSection !== null) {
      chapterSleepSectionRef.current = targetSection;
    }
    if (!autoPlay) {
      pendingStartCFIRef.current = cfi;
      currentMarkRef.current = null;
      setCurrentMark(null);
      if (stateRef.current === 'paused' || currentChunkRef.current) {
        resetBuffer();
        backendTTS.pause();
      } else {
        clearPreparedChunk();
        warmFirstChunk();
      }
      return false;
    }
    if (
      stateRef.current === 'playing' &&
      !decodeRecoveryRef.current?.pending &&
      currentChunkRef.current
    ) {
      const seekableChunks = [
        ...playedChunksRef.current,
        currentChunkRef.current,
        ...appendedChunksRef.current,
      ];
      let targetIdx: number | null = null;
      for (const chunk of seekableChunks) {
        const matched = chunk.marks.find(
          (item) => item.sentenceCfi === cfi || item.cfi === cfi,
        );
        if (matched?.sentenceIndex !== undefined) {
          targetIdx = matched.sentenceIndex;
          break;
        }
      }
      if (targetIdx !== null && backendTTS.seekToSentence(targetIdx)) {
        lastMediaPositionRef.current = null;
        shouldResumeOnForegroundRef.current = true;
        flushTTSSession();
        return true;
      }
    }
    await begin(cfi);
    return backendTTS.getState() === 'playing' && !backendTTS.needsResume();
  }, [begin, clearPreparedChunk, flushTTSSession, resetBuffer, sleepTimerRef, warmFirstChunk]);

  const jump = useCallback(async (direction: number) => {
    if (!sourceRef.current || !currentChunkRef.current) return;
    // Fast path: seek directly inside the active audio element when exact
    // boundary timestamps cover the target semantic sentence (< 5 ms, keeps all preloads).
    if (!decodeRecoveryRef.current?.pending) {
      const currentChunk = currentChunkRef.current;
      const curIdx = currentMarkRef.current?.sentenceIndex ?? currentChunk.startIndex;
      const curSentenceCfi = currentMarkRef.current?.sentenceCfi;
      const step = direction < 0 ? -1 : 1;
      let targetIdx = curIdx + step;
      if (curSentenceCfi) {
        while (targetIdx >= currentChunk.startIndex && targetIdx <= currentChunk.endIndex) {
          const mark = currentChunk.marks.find(item => item.sentenceIndex === targetIdx);
          if (!mark || mark.sentenceCfi !== curSentenceCfi) break;
          targetIdx += step;
        }
      }
      // For backward jumps across a multi-slice sentence, land on its first slice.
      if (step < 0 && targetIdx >= currentChunk.startIndex) {
        const targetCfi = currentChunk.marks.find(item => item.sentenceIndex === targetIdx)?.sentenceCfi;
        if (targetCfi) {
          while (targetIdx - 1 >= currentChunk.startIndex) {
            const prevMark = currentChunk.marks.find(item => item.sentenceIndex === targetIdx - 1);
            if (!prevMark || prevMark.sentenceCfi !== targetCfi) break;
            targetIdx -= 1;
          }
        }
      }
      const seekableStart = playedChunksRef.current[0]?.startIndex ?? currentChunk.startIndex;
      const seekableEnd = appendedChunksRef.current.at(-1)?.endIndex ?? currentChunk.endIndex;
      if (
        targetIdx >= seekableStart &&
        targetIdx <= seekableEnd &&
        backendTTS.seekToSentence(targetIdx)
      ) {
        lastMediaPositionRef.current = null;
        shouldResumeOnForegroundRef.current = true;
        flushTTSSession();
        return;
      }
      // Fast path across chunk boundary: reuse the already-downloaded or in-flight
      // next chunk without wiping remaining preloads or blocking on a full blob.
      if (
        step > 0 &&
        targetIdx > currentChunk.endIndex &&
        pendingRef.current[0]?.startIndex === targetIdx &&
        backendTTS.hasAudioOrInFlight(pendingRef.current[0].ssml)
      ) {
        const nextChunk = pendingRef.current.shift()!;
        appendedChunksRef.current = [];
        playedChunksRef.current = [];
        gaplessRetryChunkRef.current = null;
        const operation = ++operationRef.current;
        retryControllerRef.current?.abort();
        retryControllerRef.current = null;
        chunkTransitionRef.current = operation;
        resumingRef.current = null;
        shouldResumeOnForegroundRef.current = true;
        flushTTSSession();
        try {
          await playChunkRef.current(nextChunk, operation);
        } finally {
          if (chunkTransitionRef.current === operation) chunkTransitionRef.current = null;
        }
        return;
      }
    }
    const operation = ++operationRef.current;
    ++generationRef.current;
    retryControllerRef.current?.abort();
    retryControllerRef.current = null;
    fillingRef.current = null;
    chunkTransitionRef.current = operation;
    resumingRef.current = null;
    const source = sourceRef.current;
    shouldResumeOnForegroundRef.current = true;
    backendTTS.pause();
    pendingRef.current = [];
    appendedChunksRef.current = [];
    playedChunksRef.current = [];
    appendingGaplessRef.current = false;
    gaplessRetryChunkRef.current = null;
    sourceExhaustedRef.current = false;
    backendTTS.clearPreloadQueueOnly();
    flushTTSSession();
    try {
      let checkedPrevious = false;
      if (direction < 0 && (currentMarkRef.current?.sentenceIndex ?? 0) <= source.firstSentenceIndex) {
        checkedPrevious = true;
        const cfi = currentMarkRef.current?.sentenceCfi || currentMarkRef.current?.cfi;
        const previous = cfi ? await viewRef.current?.getTTSPreviousCFI?.(cfi) : null;
        if (operation !== operationRef.current) return;
        if (previous) { await begin(previous); return; }
      }
      const currentIndex = currentMarkRef.current?.sentenceIndex ?? currentChunkRef.current.startIndex;
      const adjacent = await source.adjacentSentenceIndex(currentIndex,
        direction < 0 ? -1 : 1, canonicalSynthesisSettings(settingsRef.current));
      if (operation !== operationRef.current) return;
      if (adjacent === null && direction > 0) { stopRef.current(); return; }
      if (adjacent === null && direction < 0 && !checkedPrevious) {
        const cfi = currentMarkRef.current?.sentenceCfi || currentMarkRef.current?.cfi;
        const previous = cfi ? await viewRef.current?.getTTSPreviousCFI?.(cfi) : null;
        if (operation !== operationRef.current) return;
        if (previous) { await begin(previous); return; }
      }
      const index = adjacent ?? currentIndex;
      const chunk = await source.chunk(
        index, TTS_FIRST_CHUNK_SECONDS, canonicalSynthesisSettings(settingsRef.current),
      );
      if (operation !== operationRef.current) return;
      if (chunk) await playChunkRef.current(chunk, operation);
      else stopRef.current();
    } catch {
      if (operation === operationRef.current) setResumePrompt({ requiresExplicitResume: true });
    } finally {
      if (chunkTransitionRef.current === operation) chunkTransitionRef.current = null;
    }
  }, [begin, flushTTSSession, setResumePrompt, viewRef]);
  const next = useCallback(() => jump(1), [jump]);
  const prev = useCallback(() => jump(-1), [jump]);
  useEffect(() => { nextRef.current = next; prevRef.current = prev; }, [next, prev]);

  const updateSettings = useCallback((changes: Partial<TTSSettings>) => {
    const previous = settingsRef.current;
    const updated = { ...previous, ...changes };
    if (Object.keys(changes).every(key =>
      updated[key as keyof TTSSettings] === previous[key as keyof TTSSettings])) return;
    settingsRef.current = updated;
    backendTTS.setSettings(updated);
    const nextSpeed = effectivePlaybackRate(updated.rate);
    backendTTS.setPlaybackRate(nextSpeed);
    setSettings(updated);
    flushTTSSession();
    const prevSynth = canonicalSynthesisSettings(previous);
    const nextSynth = canonicalSynthesisSettings(updated);
    const audioChanged = prevSynth.voiceName !== nextSynth.voiceName ||
      prevSynth.rate !== nextSynth.rate || prevSynth.style !== nextSynth.style;
    if (!audioChanged) {
      if (previous.rate !== updated.rate && lastMediaPositionRef.current && stateRef.current !== 'stopped') {
        lastMediaPositionRef.current = { ...lastMediaPositionRef.current, rate: nextSpeed };
        updateMediaPositionRef.current({
          duration: lastMediaPositionRef.current.duration,
          position: lastMediaPositionRef.current.position,
          playbackRate: nextSpeed,
        });
      }
      if (previous.highlightMode !== updated.highlightMode) {
        lastHighlightCFIRef.current = null;
        void highlightRef.current();
      }
      return;
    }
    clearPreparedChunk();
    if (shouldResumeOnForegroundRef.current) {
      void begin(currentMarkRef.current?.cfi || currentMarkRef.current?.sentenceCfi);
    } else if (stateRef.current === 'paused') {
      resetBuffer();
      backendTTS.pause();
    }
  }, [begin, clearPreparedChunk, resetBuffer, flushTTSSession]);

  useEffect(() => {
    backendTTS.setPlaybackRate(effectivePlaybackRate(settingsRef.current.rate));
    backendTTS.onStateChangeCallback(nextState => {
      stateRef.current = nextState;
      setState(nextState);
      setTTSStatus({
        headline: nextState === 'playing' ? t('正在朗读') : nextState === 'paused'
          ? t('朗读已暂停') : t('朗读已停止'),
        detail: nextState === 'playing' ? t('后续音频正在提前准备') : undefined,
        tone: nextState === 'playing' ? 'active' : 'idle',
      });
      if (nextState !== 'stopped') saveTTSSession();
      if (nextState === 'stopped') lastMediaPositionRef.current = null;
      if (nextState === 'paused') void releaseWakeLock();
    });
    backendTTS.onMarkChangeCallback((mark, index) => {
      if (sleepTimerRef.current.mode === 'chapter') {
        const markSection = extractSectionFromCfi(mark.sentenceCfi || mark.cfi);
        if (markSection !== null) {
          if (chapterSleepSectionRef.current === null) {
            chapterSleepSectionRef.current = markSection;
          } else if (markSection !== chapterSleepSectionRef.current) {
            currentMarkRef.current = { ...mark };
            stopRef.current('sleep');
            return;
          }
        }
      }
      currentMarkRef.current = { ...mark };
      saveTTSSession(index === 0);
      if (document.visibilityState === 'visible') {
        setCurrentMark({ ...mark });
        void highlightRef.current();
      }
    });
    backendTTS.onEndCallback(() => { void advanceRef.current(); });
    backendTTS.onDecodeErrorCallback(ssml => {
      if (!currentChunkRef.current) return;
      const repeated = decodeRecoveryRef.current !== null;
      decodeRecoveryRef.current = { ssml, pending: true };
      const message = repeated
        ? t('重新获取的音频仍无法播放。可点击继续重试当前片段，或跳过这一句。')
        : t('当前音频解码失败。点击继续可重新获取当前片段。');
      logTTS('decode-failed', { repeated });
      flushTTSSession();
      setTTSStatus({ headline: t('音频解码失败'), detail: message, tone: 'warning' });
      setResumePrompt({ message, requiresExplicitResume: true });
    });
    backendTTS.onPreloadTriggerCallback(() => { void preloadRef.current(); });
    backendTTS.onSegmentChangeCallback((ssml) => {
      const forwardIdx = appendedChunksRef.current.findIndex(item => item.ssml === ssml);
      if (forwardIdx >= 0) {
        if (currentChunkRef.current) {
          playedChunksRef.current.push(currentChunkRef.current);
          for (let i = 0; i < forwardIdx; i += 1) {
            playedChunksRef.current.push(appendedChunksRef.current[i]);
          }
          if (playedChunksRef.current.length > 4) {
            playedChunksRef.current.splice(0, playedChunksRef.current.length - 4);
          }
        }
        const entered = appendedChunksRef.current[forwardIdx];
        appendedChunksRef.current.splice(0, forwardIdx + 1);
        currentChunkRef.current = entered;
        measuredChunkRef.current = null;
        lastMediaPositionRef.current = null;
        if (
          gaplessRetryChunkRef.current &&
          gaplessRetryChunkRef.current.endIndex <= entered.endIndex
        ) {
          gaplessRetryChunkRef.current = null;
        }
        void tryAppendGaplessRef.current();
        void preloadRef.current();
        return;
      }
      const backIdx = playedChunksRef.current.findIndex(item => item.ssml === ssml);
      if (backIdx >= 0) {
        const entered = playedChunksRef.current[backIdx];
        const movedBack = playedChunksRef.current.splice(backIdx + 1);
        playedChunksRef.current.splice(backIdx, 1);
        const current = currentChunkRef.current;
        if (current && current !== gaplessRetryChunkRef.current) {
          appendedChunksRef.current.unshift(...movedBack, current);
        } else if (movedBack.length) {
          appendedChunksRef.current.unshift(...movedBack);
        }
        currentChunkRef.current = entered;
        measuredChunkRef.current = null;
        lastMediaPositionRef.current = null;
        return;
      }
      if (gaplessRetryChunkRef.current?.ssml === ssml) {
        const retryChunk = gaplessRetryChunkRef.current;
        if (currentChunkRef.current && currentChunkRef.current !== retryChunk) {
          playedChunksRef.current.push(currentChunkRef.current);
        }
        if (appendedChunksRef.current.length) {
          playedChunksRef.current.push(...appendedChunksRef.current.splice(0));
        }
        if (playedChunksRef.current.length > 4) {
          playedChunksRef.current.splice(0, playedChunksRef.current.length - 4);
        }
        currentChunkRef.current = retryChunk;
        measuredChunkRef.current = null;
        lastMediaPositionRef.current = null;
      }
    });
    backendTTS.onGaplessReadyCallback(() => {
      void tryAppendGaplessRef.current();
    });
    backendTTS.onGaplessAppendFailedCallback((ssml, hadPartialBytes) => {
      const idx = appendedChunksRef.current.findIndex(item => item.ssml === ssml);
      if (idx >= 0) {
        const [failed, ...afterFailed] = appendedChunksRef.current.splice(idx);
        const prevRetry = gaplessRetryChunkRef.current;
        if (prevRetry && prevRetry.endIndex < failed.startIndex) {
          requeuePendingChunks(pendingRef.current, [failed, ...afterFailed]);
          return;
        }
        const toRequeue = [...afterFailed];
        if (prevRetry && prevRetry.startIndex > failed.endIndex) {
          gaplessRetryChunkRef.current = null;
          toRequeue.push(prevRetry);
        }
        requeuePendingChunks(pendingRef.current, toRequeue);
        if (hadPartialBytes) {
          gaplessRetryChunkRef.current = failed;
        } else {
          requeuePendingChunks(pendingRef.current, [failed]);
        }
        return;
      }
      if (currentChunkRef.current?.ssml === ssml) {
        const failed = currentChunkRef.current;
        const stranded = appendedChunksRef.current.splice(0);
        const prevRetry = gaplessRetryChunkRef.current;
        const toRequeue = [...stranded];
        if (prevRetry && prevRetry.startIndex > failed.endIndex) {
          toRequeue.push(prevRetry);
        }
        requeuePendingChunks(pendingRef.current, toRequeue);
        gaplessRetryChunkRef.current = failed;
      }
    });
    backendTTS.onTimeUpdateCallback((time, duration) => {
      const chunk = currentChunkRef.current;
      if (chunk && measuredChunkRef.current !== chunk && duration > 0 && chunk.estimatedSeconds > 0) {
        measuredChunkRef.current = chunk;
        const key = synthesisKey();
        const observed = Math.max(0.5, Math.min(2, duration / chunk.estimatedSeconds));
        const prior = durationRatioRef.current.get(key);
        durationRatioRef.current.set(key, prior === undefined ? observed :
          0.7 * prior + 0.3 * observed);
        logTTS('duration-calibration', { estimatedSeconds: chunk.estimatedSeconds,
          duration, ratio: durationRatioRef.current.get(key) });
      }
      if (sleepExpired()) return;
      const effectiveDuration = Number.isFinite(duration) && duration > 0
        ? duration
        : chunk?.estimatedSeconds ?? 0;
      const speed = effectivePlaybackRate(settingsRef.current.rate);
      if (effectiveDuration > 0 && Number.isFinite(time)) {
        const clampedPosition = Math.min(Math.max(0, time), effectiveDuration);
        const prevPos = lastMediaPositionRef.current;
        if (
          !prevPos ||
          Math.abs(prevPos.duration - effectiveDuration) >= 0.25 ||
          prevPos.rate !== speed ||
          Math.abs(prevPos.position - clampedPosition) >= 1
        ) {
          lastMediaPositionRef.current = {
            position: clampedPosition,
            duration: effectiveDuration,
            rate: speed,
          };
          updateMediaPositionRef.current({
            duration: effectiveDuration,
            position: clampedPosition,
            playbackRate: speed,
          });
        }
      }
      if (document.visibilityState !== 'visible') return;
      const detail = formatRemainingTime(Math.max(0, effectiveDuration - time) / speed);
      setTTSStatus(previous => previous.headline === t('正在朗读') && previous.detail === detail
        ? previous : { headline: t('正在朗读'), detail, tone: 'active' });
    });
    return () => {
      shouldResumeOnForegroundRef.current = false;
      flushTTSSession();
      currentMarkRef.current = null;
      setCurrentMark(null);
      setResumePrompt(null);
      resetBuffer();
      backendTTS.clearCallbacks();
      backendTTS.clearPreload();
      clearSleepTimer();
      void releaseWakeLock();
    };
  }, [clearSleepTimer, flushTTSSession, logTTS, releaseWakeLock, resetBuffer,
    saveTTSSession, setResumePrompt, sleepExpired, sleepTimerRef, synthesisKey]);

  const attemptForegroundResume = useCallback((fromGesture: boolean) => {
    if (document.visibilityState !== 'visible' || !shouldResumeOnForegroundRef.current) return;
    if (retryControllerRef.current || sleepExpired()) return;
    saveTTSSession();
    const latestMark = currentMarkRef.current;
    if (latestMark) {
      setCurrentMark((prev) =>
        prev?.cfi === latestMark.cfi && prev?.sentenceIndex === latestMark.sentenceIndex
          ? prev
          : { ...latestMark },
      );
    }
    void highlightRef.current();
    // Lifecycle events still restore the session and highlight, but a failed
    // decode or active resume prompt waits for a user gesture or explicit resume.
    if (decodeRecoveryRef.current?.pending) return;
    const activePrompt = resumePromptRef.current;
    if (activePrompt && (!fromGesture || activePrompt.requiresExplicitResume)) return;
    if (backendTTS.needsResume() || stateRef.current === 'paused' || backendTTS.hasEnded()) {
      void resume();
    } else if (stateRef.current === 'playing') void requestWakeLock();
  }, [requestWakeLock, resume, saveTTSSession, sleepExpired]);
  const foregroundResume = useCallback(
    () => attemptForegroundResume(false),
    [attemptForegroundResume],
  );
  const gestureResume = useCallback(
    () => attemptForegroundResume(true),
    [attemptForegroundResume],
  );
  useTTSForegroundResume({
    stateRef, shouldResumeOnForegroundRef, logTTS,
    attemptResumeAfterInterruption: foregroundResume, releaseWakeLock, saveSession: flushTTSSession,
  });
  useTTSResumePrompt({
    resumePromptVisible, resumePromptMessage, isLikelyIOS,
    requiresExplicitResume: resumePrompt?.requiresExplicitResume ?? false,
    shouldResumeOnForegroundRef, onResumeAttempt: gestureResume,
  });
  const { updatePositionState } = useTTSMediaSession({
    viewRef, state, currentMark, chapterTitle, coverUrl, normalizeMetadataText, onPause: pause,
    startRef, stopRef, nextRef, prevRef,
  });
  useEffect(() => {
    updateMediaPositionRef.current = updatePositionState;
  }, [updatePositionState]);

  return {
    state, preparing, settings, updateSettings, start, stop, next, prev, resume, pause,
    jumpToCFI, warmFirstChunk, clearPreparedChunk,
    voices, voicesLoading, voicesError, reloadVoices: loadVoices,
    currentMark, ttsStatus, sleepTimer, setSleepTimerForMinutes, setSleepTimerEndOfChapter,
    clearSleepTimer, resumePromptVisible, resumePromptMessage, restoreCurrentHighlight,
  };
}
