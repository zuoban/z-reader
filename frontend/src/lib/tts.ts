import { recordTTSDiagnostic } from '@/lib/tts-diagnostics';
import { claimTTSAudioFocus } from '@/lib/tts-audio-focus';
import { canUseMP3MediaSource, deleteCachedTTSAudio, fetchTTSBoundariesMeta } from '@/lib/tts-request';
import { alignMarksToBoundaries } from './tts/boundaries';
import { TTSAudioPlayer } from './tts/audio-player';
import { readerAudio } from './tts/reader-audio';
import { TTSAudioFetcher } from './tts/fetcher';
import { TTSPreloadManager } from './tts/preloader';
import { loadTTSSettings, saveTTSSettings } from './tts/settings';
import { getTextFromSSML, isSSMLTooLarge } from './tts/ssml';
import { t } from '@/locales';
import type {
  CachedAudio,
  TTSMark,
  TTSMetricDetail,
  TTSSettings,
  TTSState,
} from './tts/types';

const STREAM_BOUNDS_RETRY_DELAYS_MS = [400, 800, 1500, 2500] as const;

function isMP3Blob(blob: Blob): boolean {
  const mediaType = blob.type.split(';', 1)[0].trim().toLowerCase();
  return !mediaType || mediaType === 'audio/mpeg' || mediaType === 'application/octet-stream';
}

export type {
  TTSHighlightMode,
  TTSMark,
  TTSSettings,
  TTSState,
  Voice,
} from './tts/types';
export { FALLBACK_ZH_VOICES } from './tts/types';
export {
  loadTTSSettings,
  mergeVoicesWithFallback,
  saveTTSSettings,
} from './tts/settings';
export {
  buildAzureSSML,
  getTextFromSSML,
  isSkippableTTSText,
} from './tts/ssml';

export class BackendTTS {
  private settings: TTSSettings;
  private state: TTSState = 'stopped';
  private playbackRequestId = 0;
  private playbackWaitController: AbortController | null = null;
  private gaplessAppendController: AbortController | null = null;
  private streamBoundsTimers = new Map<number, ReturnType<typeof setTimeout>>();
  private releaseAudioFocus: (() => void) | null = null;

  private onStateChange: ((state: TTSState) => void) | null = null;
  private onMarkChange: ((mark: TTSMark, index: number) => void) | null = null;
  private onEnd: (() => void) | null = null;
  private onDecodeError: ((ssml: string) => void) | null = null;
  private onTimeUpdate: ((currentTime: number, duration: number) => void) | null = null;
  private onPreloadTrigger: (() => void) | null = null;
  private onSegmentChange: ((ssml: string, marks: TTSMark[]) => void) | null = null;
  private onGaplessReady: (() => void) | null = null;
  private onGaplessAppendFailed: ((ssml: string, hadPartialBytes: boolean) => void) | null = null;

  private readonly fetcher = new TTSAudioFetcher();
  private readonly preloader: TTSPreloadManager;
  private readonly player: TTSAudioPlayer;

  constructor(createAudio?: () => HTMLAudioElement) {
    this.settings = loadTTSSettings();
    this.preloader = new TTSPreloadManager(this.fetcher, (event, detail) => {
      this.logMetric(event, detail);
    });
    this.player = new TTSAudioPlayer({
      getState: () => this.state,
      setState: (state) => this.setState(state),
      getPlaybackRequestId: () => this.playbackRequestId,
      getAdaptivePreloadConfig: (duration) => this.preloader.getAdaptivePreloadConfig(duration),
      logMetric: (event, detail) => this.logMetric(event, detail),
      onMarkChange: (mark, index) => this.onMarkChange?.(mark, index),
      onEnd: () => this.onEnd?.(),
      onDecodeError: (ssml, entry) => {
        this.preloader.deleteCorruptEntry(ssml, entry);
        void deleteCachedTTSAudio(ssml);
        this.onDecodeError?.(ssml);
      },
      onTimeUpdate: (time, duration) => this.onTimeUpdate?.(time, duration),
      onPreloadTrigger: () => this.onPreloadTrigger?.(),
      onSegmentChange: (ssml, marks) => this.onSegmentChange?.(ssml, marks),
      onGaplessReady: () => this.onGaplessReady?.(),
      onGaplessAppendFailed: (ssml, hadPartialBytes) =>
        this.onGaplessAppendFailed?.(ssml, hadPartialBytes),
    }, createAudio);
  }

  private logMetric(event: string, detail?: TTSMetricDetail): void {
    recordTTSDiagnostic(event, {
      state: this.state,
      ...this.player.getSnapshot(),
      ...detail,
    });
    if (process.env.NODE_ENV !== 'development') return;

    const payload = { ...this.preloader.getQueueMetrics(), ...detail };
    console.info(`[tts-metric] ${event}`, payload);
  }

  onPreloadTriggerCallback(cb: () => void): void {
    this.onPreloadTrigger = cb;
  }

  onSegmentChangeCallback(cb: ((ssml: string, marks: TTSMark[]) => void) | null): void {
    this.onSegmentChange = cb;
  }

  onGaplessReadyCallback(cb: (() => void) | null): void {
    this.onGaplessReady = cb;
  }

  onGaplessAppendFailedCallback(cb: ((ssml: string, hadPartialBytes: boolean) => void) | null): void {
    this.onGaplessAppendFailed = cb;
  }

  setSettings(settings: Partial<TTSSettings>): void {
    this.settings = { ...this.settings, ...settings };
    saveTTSSettings(this.settings);
  }

  getSettings(): TTSSettings {
    return this.settings;
  }

  setPlaybackRate(rate: number): void {
    this.player.setPlaybackRate(rate);
  }

  seekToSentence(sentenceIndex: number): boolean {
    return this.player.seekToSentence(sentenceIndex);
  }

  private clearStreamBoundsTimer(segmentId?: number): void {
    if (segmentId !== undefined) {
      const timer = this.streamBoundsTimers.get(segmentId);
      if (timer !== undefined) {
        clearTimeout(timer);
        this.streamBoundsTimers.delete(segmentId);
      }
      return;
    }
    for (const timer of this.streamBoundsTimers.values()) {
      clearTimeout(timer);
    }
    this.streamBoundsTimers.clear();
  }

  private async hydrateBoundaries(
    boundaryKey: string,
    marks: TTSMark[],
    entry: { startTimesSec?: number[]; boundariesComplete?: boolean },
    requestId: number,
    liveCheck?: () => boolean,
    segmentId?: number,
    attempt = 0,
  ): Promise<void> {
    const applyTimings = (startTimes: number[]) => {
      if (segmentId !== undefined) {
        this.player.setExactMarkTimingsForSegment(segmentId, startTimes);
      } else {
        this.player.setExactMarkTimings(startTimes);
      }
    };
    const isStillValid = () =>
      segmentId !== undefined
        ? this.player.isGaplessActive()
        : requestId === this.playbackRequestId;
    if (
      !liveCheck &&
      entry.boundariesComplete !== false &&
      entry.startTimesSec?.length === marks.length
    ) {
      if (isStillValid()) applyTimings(entry.startTimesSec);
      return;
    }
    const result = await fetchTTSBoundariesMeta(boundaryKey);
    if (!isStillValid()) return;
    if (result?.boundaries) {
      const startTimes = alignMarksToBoundaries(marks, result.boundaries);
      if (startTimes) {
        entry.startTimesSec = startTimes;
        entry.boundariesComplete = result.complete;
        applyTimings(startTimes);
      }
    }
    if (liveCheck && liveCheck() && (!result || !result.complete)) {
      const timerKey = segmentId ?? 0;
      this.clearStreamBoundsTimer(timerKey);
      const delay = STREAM_BOUNDS_RETRY_DELAYS_MS[
        Math.min(attempt, STREAM_BOUNDS_RETRY_DELAYS_MS.length - 1)
      ];
      const timer = setTimeout(() => {
        this.streamBoundsTimers.delete(timerKey);
        if (isStillValid() && liveCheck()) {
          void this.hydrateBoundaries(
            boundaryKey,
            marks,
            entry,
            requestId,
            liveCheck,
            segmentId,
            attempt + 1,
          );
        }
      }, delay);
      this.streamBoundsTimers.set(timerKey, timer);
    }
  }

  beginSession(): void {
    this.player.beginSession();
  }

  setState(state: TTSState): void {
    if (this.state === state) return;
    this.state = state;
    this.logMetric('state-change', { state });
    this.onStateChange?.(state);
  }

  getState(): TTSState {
    return this.state;
  }

  onStateChangeCallback(cb: (state: TTSState) => void): void {
    this.onStateChange = cb;
  }

  onMarkChangeCallback(cb: (mark: TTSMark, index: number) => void): void {
    this.onMarkChange = cb;
  }

  onEndCallback(cb: () => void): void {
    this.onEnd = cb;
  }

  onDecodeErrorCallback(cb: ((ssml: string) => void) | null): void {
    this.onDecodeError = cb;
  }

  onTimeUpdateCallback(cb: (currentTime: number, duration: number) => void): void {
    this.onTimeUpdate = cb;
  }

  clearCallbacks(): void {
    this.onStateChange = null;
    this.onMarkChange = null;
    this.onEnd = null;
    this.onDecodeError = null;
    this.onTimeUpdate = null;
    this.onPreloadTrigger = null;
    this.onSegmentChange = null;
    this.onGaplessReady = null;
    this.onGaplessAppendFailed = null;
  }

  private abortGaplessAppends(): void {
    this.gaplessAppendController?.abort();
    this.gaplessAppendController = null;
  }

  private createGaplessRequestController(): {
    sessionSignal: AbortSignal;
    controller: AbortController;
    detach: () => void;
  } {
    const sessionController = this.gaplessAppendController ??= new AbortController();
    const sessionSignal = sessionController.signal;
    const controller = new AbortController();
    if (sessionSignal.aborted) {
      controller.abort(sessionSignal.reason);
      return { sessionSignal, controller, detach: () => {} };
    }
    const onParentAbort = () => controller.abort(sessionSignal.reason);
    sessionSignal.addEventListener('abort', onParentAbort, { once: true });
    return {
      sessionSignal,
      controller,
      detach: () => sessionSignal.removeEventListener('abort', onParentAbort),
    };
  }

  canAppendGapless(): boolean {
    return canUseMP3MediaSource() && this.player.hasGaplessSession();
  }

  hasGaplessSession(): boolean {
    return this.player.hasGaplessSession();
  }

  hasAudioOrInFlight(ssml: string): boolean {
    return this.preloader.hasAudio(ssml) ||
      (canUseMP3MediaSource() && this.preloader.hasInFlight(ssml));
  }

  finishGapless(): void {
    this.player.finishGaplessStream();
  }

  async appendGaplessChunk(
    ssml: string,
    marks: TTSMark[] | undefined,
    estimatedDuration = 0,
  ): Promise<boolean> {
    if (!this.canAppendGapless() || isSSMLTooLarge(ssml)) return false;
    const speechMarks = marks?.length ? marks : [{ name: '0', text: getTextFromSSML(ssml) }];
    const cached = this.preloader.getCached(ssml);
    const preloaded = cached ? undefined : this.preloader.takePreloaded(ssml);
    const blob = cached?.blob ?? preloaded?.blob;
    const boundaryKey = cached?.boundaryKey ?? preloaded?.boundaryKey;
    const hasBoundaries = cached?.hasBoundaries ?? preloaded?.hasBoundaries ?? false;

    if (blob) {
      if (!isMP3Blob(blob)) return false;
      const entry = cached ?? { blob, marks: speechMarks, boundaryKey, hasBoundaries };
      if (!cached) this.preloader.setCached(ssml, entry);
      const segId = this.player.appendGaplessChunk({
        ssml,
        entry,
        marks: speechMarks,
        estimatedDuration,
        blob,
        onChunkCompleted: () => {},
      });
      if (segId === null) return false;
      this.preloader.recordPreloadHit();
      if (boundaryKey && hasBoundaries) {
        void this.hydrateBoundaries(
          boundaryKey, speechMarks, entry, this.playbackRequestId, undefined, segId,
        );
      }
      return true;
    }

    const { sessionSignal, controller, detach } = this.createGaplessRequestController();
    let handedOff = false;
    try {
      const promoteInFlight = this.preloader.hasInFlight(ssml);
      const fetched = await this.fetcher.fetchChunkSource(ssml, controller, false);
      if (promoteInFlight) this.preloader.cancelInFlight(ssml);
      if (sessionSignal.aborted || controller.signal.aborted || !this.canAppendGapless()) {
        if (fetched.kind === 'reader') fetched.abort();
        return false;
      }
      const placeholder: CachedAudio = {
        blob: fetched.kind === 'blob' ? fetched.blob : new Blob([], { type: 'audio/mpeg' }),
        marks: speechMarks,
        boundaryKey: fetched.boundaryKey,
        hasBoundaries: fetched.hasBoundaries,
      };
      let segId: number | null = null;
      let streamSettled = false;
      const streamId = fetched.kind === 'reader' ? this.preloader.beginActiveStreaming() : null;
      const settleStream = () => {
        if (streamSettled) return;
        streamSettled = true;
        detach();
        if (streamId !== null) {
          this.preloader.endActiveStreaming(streamId);
        }
        if (segId !== null) this.clearStreamBoundsTimer(segId);
      };
      segId = this.player.appendGaplessChunk({
        ssml,
        entry: placeholder,
        marks: speechMarks,
        estimatedDuration,
        blob: fetched.kind === 'blob' ? fetched.blob : undefined,
        reader: fetched.kind === 'reader' ? fetched.reader : undefined,
        abortStream: fetched.kind === 'reader'
          ? () => {
            fetched.abort();
            settleStream();
            controller.abort();
          }
          : undefined,
        onChunkCompleted: (completedBlob) => {
          settleStream();
          if (fetched.kind === 'reader') fetched.finalize(completedBlob);
          const finalized: CachedAudio = {
            blob: completedBlob,
            marks: speechMarks,
            boundaryKey: fetched.boundaryKey,
            hasBoundaries: fetched.hasBoundaries,
            startTimesSec: placeholder.startTimesSec,
            boundariesComplete: placeholder.boundariesComplete,
          };
          this.preloader.setCached(ssml, finalized);
          if (fetched.boundaryKey && fetched.hasBoundaries && segId !== null) {
            void this.hydrateBoundaries(
              fetched.boundaryKey, speechMarks, finalized, this.playbackRequestId, () => false, segId,
            );
          }
        },
        onChunkSettled: settleStream,
      });
      if (segId === null) {
        if (fetched.kind === 'reader') fetched.abort();
        settleStream();
        return false;
      }
      if (fetched.kind === 'reader') {
        handedOff = true;
      }
      if (fetched.boundaryKey && fetched.hasBoundaries) {
        const liveCheck = fetched.kind === 'reader'
          ? () => !streamSettled && this.player.isGaplessActive()
          : undefined;
        void this.hydrateBoundaries(
          fetched.boundaryKey, speechMarks, placeholder, this.playbackRequestId, liveCheck, segId,
        );
      }
      return true;
    } catch (error) {
      if (sessionSignal.aborted) return false;
      this.logMetric('gapless.append-failed', {
        message: error instanceof Error ? error.message : 'unknown',
      });
      this.player.finishGaplessStream();
      this.onGaplessAppendFailed?.(ssml, false);
      return false;
    } finally {
      if (!handedOff) detach();
    }
  }

  async speak(
    ssml: string,
    marks?: TTSMark[],
    isContinuous?: boolean,
    refreshAudio = false,
    estimatedDuration = 0,
  ): Promise<void> {
    if (isSSMLTooLarge(ssml)) throw new Error(t('当前段落过长，无法直接朗读'));
    this.releaseAudioFocus = claimTTSAudioFocus(this, () => this.pause());

    const requestId = ++this.playbackRequestId;
    this.clearStreamBoundsTimer();
    this.abortGaplessAppends();
    this.playbackWaitController?.abort();
    const waitController = new AbortController();
    this.playbackWaitController = waitController;
    this.fetcher.abortActive();
    this.preloader.clearActiveStreaming();
    this.player.prepareSpeak();
    const speechMarks = marks?.length ? marks : [{ name: '0', text: getTextFromSSML(ssml) }];
    const useGapless = canUseMP3MediaSource();

    try {
      const cached = refreshAudio ? undefined : this.preloader.getCached(ssml);
      const promoteInFlight = !refreshAudio && !cached &&
        !this.preloader.hasAudio(ssml) && this.preloader.hasInFlight(ssml) && useGapless;
      // On non-MSE browsers, share only this chunk's in-flight prefetch. When MSE
      // streaming is supported, skip blocking on the full blob download and join
      // the live backend flight from byte 0 instead.
      if (!refreshAudio && !cached && !promoteInFlight && this.preloader.hasInFlight(ssml)) {
        await this.preloader.waitForInFlight(ssml, waitController.signal);
        if (requestId !== this.playbackRequestId) {
          throw new DOMException('Playback was cancelled', 'AbortError');
        }
      }
      const preloaded = refreshAudio ? undefined : this.preloader.takePreloaded(ssml);
      let blob = cached?.blob ?? preloaded?.blob;
      let boundaryKey = cached?.boundaryKey ?? preloaded?.boundaryKey;
      let hasBoundaries = cached?.hasBoundaries ?? preloaded?.hasBoundaries ?? false;
      let readerSource: {
        reader: ReadableStreamDefaultReader<Uint8Array>;
        abort: () => void;
        finalize: (b: Blob) => void;
        controller: AbortController;
        detach: () => void;
        boundaryKey?: string;
        hasBoundaries?: boolean;
      } | null = null;
      let sourceLabel: 'cache' | 'preload' | 'network' = cached
        ? 'cache'
        : preloaded
          ? 'preload'
          : 'network';

      if (!blob) {
        this.preloader.recordPreloadMiss(isContinuous);
        if (this.player.hasEndedRecently()) this.logMetric('buffer-miss');
        const start = performance.now();
        if (useGapless) {
          const { controller, detach } = this.createGaplessRequestController();
          let keepController = false;
          try {
            const fetched = await this.fetcher.fetchChunkSource(ssml, controller, refreshAudio);
            if (promoteInFlight) this.preloader.cancelInFlight(ssml);
            this.preloader.recordSynthesisLatency(performance.now() - start);
            boundaryKey = fetched.boundaryKey;
            hasBoundaries = Boolean(fetched.hasBoundaries);
            if (fetched.kind === 'blob') {
              blob = fetched.blob;
              if (fetched.source === 'client-cache') sourceLabel = 'cache';
            } else {
              readerSource = { ...fetched, controller, detach };
              keepController = true;
            }
          } finally {
            if (!keepController) detach();
          }
        } else {
          const fetched = await this.fetcher.fetchActiveSource(ssml, refreshAudio);
          this.preloader.recordSynthesisLatency(performance.now() - start);
          if (fetched.source.kind === 'blob') {
            blob = fetched.source.blob;
            boundaryKey = fetched.source.boundaryKey;
            hasBoundaries = Boolean(fetched.source.hasBoundaries);
            if (fetched.source.source === 'client-cache') sourceLabel = 'cache';
          }
        }
      } else {
        this.preloader.recordPreloadHit();
      }
      if (requestId !== this.playbackRequestId) {
        readerSource?.abort();
        readerSource?.detach();
        readerSource?.controller.abort();
        throw new DOMException('Playback was cancelled', 'AbortError');
      }
      this.player.setMarks(speechMarks, estimatedDuration, cached?.startTimesSec);

      const canUseGaplessHere =
        useGapless && (readerSource !== null || (blob !== undefined && isMP3Blob(blob)));
      if (canUseGaplessHere) {
        const entry = cached ?? {
          blob: blob ?? new Blob([], { type: 'audio/mpeg' }),
          marks: speechMarks,
          boundaryKey,
          hasBoundaries,
        };
        if (blob && !cached) this.preloader.setCached(ssml, entry);
        let streamSettled = false;
        let segId: number | null = null;
        const activeReader = readerSource;
        const streamId = activeReader ? this.preloader.beginActiveStreaming() : null;
        const settleStream = () => {
          if (streamSettled) return;
          streamSettled = true;
          activeReader?.detach();
          if (streamId !== null) {
            this.preloader.endActiveStreaming(streamId);
          }
          if (segId !== null) this.clearStreamBoundsTimer(segId);
        };
        this.logMetric('speak.ready', {
          requestId,
          continuous: Boolean(isContinuous),
          source: sourceLabel,
          bytes: blob?.size ?? 0,
        });
        try {
          segId = await this.player.playGaplessChunk({
            ssml,
            entry,
            marks: speechMarks,
            estimatedDuration,
            blob,
            reader: activeReader?.reader,
            abortStream: activeReader
              ? () => {
                activeReader.abort();
                settleStream();
                activeReader.controller.abort();
              }
              : undefined,
            requestId,
            onChunkCompleted: (completedBlob) => {
              settleStream();
              if (activeReader) {
                activeReader.finalize(completedBlob);
                const finalized: CachedAudio = {
                  blob: completedBlob,
                  marks: speechMarks,
                  boundaryKey,
                  hasBoundaries,
                  startTimesSec: entry.startTimesSec,
                  boundariesComplete: entry.boundariesComplete,
                };
                this.preloader.setCached(ssml, finalized);
                if (boundaryKey && hasBoundaries && segId !== null) {
                  void this.hydrateBoundaries(
                    boundaryKey, speechMarks, finalized, requestId, () => false, segId,
                  );
                }
              }
            },
            onChunkSettled: settleStream,
          });
        } catch (err) {
          activeReader?.abort();
          settleStream();
          activeReader?.controller.abort();
          throw err;
        }
        if (boundaryKey && hasBoundaries && segId !== null) {
          const liveCheck = activeReader
            ? () => !streamSettled && this.player.isGaplessActive()
            : undefined;
          void this.hydrateBoundaries(
            boundaryKey, speechMarks, entry, requestId, liveCheck, segId,
          );
        }
        return;
      }

      const entry = cached ?? { blob: blob!, marks: speechMarks, boundaryKey, hasBoundaries };
      if (!cached) this.preloader.setCached(ssml, entry);
      if (boundaryKey && hasBoundaries) {
        void this.hydrateBoundaries(boundaryKey, speechMarks, entry, requestId);
      }
      this.logMetric('speak.ready', {
        requestId,
        continuous: Boolean(isContinuous),
        source: sourceLabel,
        bytes: entry.blob.size,
      });
      await this.player.playEntry(ssml, entry, requestId);
    } catch (error) {
      if (requestId === this.playbackRequestId) {
        this.player.clearReplacing();
        this.setState('paused');
      }
      throw error;
    }
  }

  hasAudio(ssml: string): boolean {
    return this.preloader.hasAudio(ssml);
  }

  hasCurrentAudio(): boolean {
    return this.player.hasCurrentAudio();
  }

  hasEnded(): boolean {
    return this.player.hasEnded();
  }

  needsResume(): boolean {
    return this.player.needsResume();
  }

  async preloadMultiple(ssmlList: string[]): Promise<void> {
    return this.preloader.preloadMultiple(ssmlList);
  }

  clearPreload(): void {
    this.preloader.clearAll();
  }

  clearPreloadQueueOnly(): void {
    this.preloader.clearPreloadQueue();
  }

  getPreloadQueueLength(): number {
    return this.preloader.getPreloadQueueLength();
  }

  pause(): void {
    this.releaseAudioFocus?.();
    this.releaseAudioFocus = null;
    this.playbackWaitController?.abort();
    ++this.playbackRequestId;
    if (!this.player.isGaplessActive() || !this.player.hasCurrentAudio()) {
      this.clearStreamBoundsTimer();
      this.abortGaplessAppends();
      this.fetcher.abortActive();
      this.preloader.clearActiveStreaming();
    }
    this.player.pause();
    this.setState('paused');
  }

  async resume(): Promise<void> {
    if (!this.player.hasCurrentAudio()) throw new Error(t('当前音频需要重新准备'));
    this.releaseAudioFocus = claimTTSAudioFocus(this, () => this.pause());
    const requestId = ++this.playbackRequestId;
    await this.player.resume(requestId);
  }

  stop(): void {
    this.releaseAudioFocus?.();
    this.releaseAudioFocus = null;
    this.clearStreamBoundsTimer();
    this.abortGaplessAppends();
    this.playbackWaitController?.abort();
    this.playbackWaitController = null;
    ++this.playbackRequestId;
    this.fetcher.abortActive();
    this.preloader.clearActiveStreaming();
    this.setState('stopped');
    this.player.stop();
  }
}

export const backendTTS = new BackendTTS(readerAudio);
