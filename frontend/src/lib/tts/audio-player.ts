import { reportClientMetric } from '@/lib/client-metrics';
import { getMediaSourceConstructor } from '@/lib/tts-request';
import { computeMarkBoundaries, findMarkIndexAtProgress } from './audio-cache';
import { findMarkIndexAtTime, findSentenceStartTime } from './boundaries';
import {
  findGaplessSegmentIndexAtTime,
  getBufferedRangeEnd,
  isTimeBuffered,
  TTSGaplessSession,
  type GaplessChunkSegment,
} from './mse-gapless';
import { t } from '@/locales';
import type {
  AdaptivePreloadConfig,
  CachedAudio,
  PlaybackSource,
  TTSMark,
  TTSMetricDetail,
  TTSState,
} from './types';

export interface AudioElementSnapshot {
  paused?: boolean;
  ended?: boolean;
  time?: number;
  duration?: number;
  readyState?: number;
}

interface GaplessSegmentCallbacks {
  onChunkCompleted: (blob: Blob) => void;
  onChunkSettled?: () => void;
}

function usesManagedMediaSource(mediaSource?: MediaSource | null): boolean {
  const managed = (globalThis as { ManagedMediaSource?: typeof MediaSource }).ManagedMediaSource;
  if (mediaSource) {
    if (typeof managed === 'function' && mediaSource instanceof managed) return true;
    return typeof MediaSource === 'undefined' || !(mediaSource instanceof MediaSource);
  }
  const ctor = getMediaSourceConstructor();
  if (!ctor) return false;
  if (typeof managed !== 'undefined' && ctor === managed) return true;
  return typeof MediaSource === 'undefined' || ctor !== MediaSource;
}

export interface TTSAudioPlayerHooks {
  getState: () => TTSState;
  setState: (state: TTSState) => void;
  getPlaybackRequestId: () => number;
  getAdaptivePreloadConfig: (duration: number) => AdaptivePreloadConfig;
  logMetric: (event: string, detail?: TTSMetricDetail) => void;
  onMarkChange: (mark: TTSMark, index: number) => void;
  onEnd: () => void;
  onDecodeError: (ssml: string, entry: CachedAudio) => void;
  onTimeUpdate: (currentTime: number, duration: number) => void;
  onPreloadTrigger: () => void;
  onSegmentChange?: (ssml: string, marks: TTSMark[]) => void;
  onGaplessReady?: () => void;
  onGaplessAppendFailed?: (ssml: string, hadPartialBytes: boolean) => void;
}

export class TTSAudioPlayer {
  private audio: HTMLAudioElement | null = null;
  private audioSource: PlaybackSource | null = null;
  private currentMarkIndex = 0;
  private marks: TTSMark[] = [];
  private markBoundaries: number[] = [];
  private markStartTimesSec: number[] | null = null;
  private speechId = 0;
  private replacingSource = false;
  private sourceStarted = false;
  private wantsPlayback = false;
  private preloadTriggered = false;
  private sessionStartedAt: number | null = null;
  private sessionPlayed = false;
  private lastEndedAt: number | null = null;
  private playbackRate = 1;
  private estimatedDuration = 0;
  private activeStreamAbort: (() => void) | null = null;
  private gaplessSession: TTSGaplessSession | null = null;
  private gaplessSegments: GaplessChunkSegment[] = [];
  private activeSegmentIndex = -1;
  private nextSegmentId = 1;

  constructor(
    private readonly hooks: TTSAudioPlayerHooks,
    private readonly createAudio = () => new Audio(),
  ) {}

  getSnapshot(): AudioElementSnapshot {
    return {
      paused: this.audio?.paused,
      ended: this.audio?.ended,
      time: this.audio?.currentTime,
      duration: this.audio?.duration,
      readyState: this.audio?.readyState,
    };
  }

  beginSession(): void {
    this.sessionStartedAt = performance.now();
    this.sessionPlayed = false;
    this.lastEndedAt = null;
  }

  hasEndedRecently(): boolean {
    return this.lastEndedAt !== null;
  }

  prepareSpeak(): void {
    this.sessionStartedAt ??= performance.now();
    ++this.speechId;
    this.wantsPlayback = true;
    this.preloadTriggered = false;
    this.replacingSource = true;
    this.sourceStarted = false;
    this.audio?.pause();
  }

  setPlaybackRate(rate: number): void {
    const clamped = Number.isFinite(rate) ? Math.max(0.25, Math.min(4, rate)) : 1;
    this.playbackRate = clamped;
    if (this.audio) this.applyPlaybackRate(this.audio);
  }

  setMarks(marks: TTSMark[], estimatedDuration = 0, startTimesSec?: number[] | null): void {
    this.marks = marks;
    this.markBoundaries = computeMarkBoundaries(marks);
    this.markStartTimesSec = startTimesSec && startTimesSec.length === marks.length
      ? startTimesSec
      : null;
    this.estimatedDuration = Number.isFinite(estimatedDuration) && estimatedDuration > 0
      ? estimatedDuration
      : 0;
  }

  setExactMarkTimings(startTimesSec: number[] | null): void {
    if (!startTimesSec || startTimesSec.length !== this.marks.length) {
      this.markStartTimesSec = null;
      return;
    }
    this.markStartTimesSec = startTimesSec;
    if (this.gaplessSession && this.activeSegmentIndex >= 0) {
      const seg = this.gaplessSegments[this.activeSegmentIndex];
      if (seg && seg.marks.length === startTimesSec.length) {
        seg.markStartTimesSec = startTimesSec;
      }
    }
    if (this.audio && !this.audio.error) {
      this.updateCurrentMark(this.audio);
    }
  }

  setExactMarkTimingsForSegment(segmentId: number, startTimesSec: number[] | null): void {
    if (!this.gaplessSession) {
      this.setExactMarkTimings(startTimesSec);
      return;
    }
    const segIndex = this.gaplessSegments.findIndex((item) => item.id === segmentId);
    if (segIndex < 0) return;
    const seg = this.gaplessSegments[segIndex];
    if (!startTimesSec || startTimesSec.length !== seg.marks.length) return;
    seg.markStartTimesSec = startTimesSec;
    seg.entry.startTimesSec = startTimesSec;
    if (segIndex === this.activeSegmentIndex) {
      this.markStartTimesSec = startTimesSec;
      if (this.audio && !this.audio.error) {
        this.updateCurrentMark(this.audio);
      }
    }
  }

  hasGaplessSession(): boolean {
    return this.gaplessSession !== null && !this.gaplessSession.isClosed && !this.gaplessSession.isEnded;
  }

  isGaplessActive(): boolean {
    return this.gaplessSession !== null && !this.gaplessSession.isClosed;
  }

  getActiveSegmentId(): number | null {
    if (!this.gaplessSession || this.activeSegmentIndex < 0) return null;
    return this.gaplessSegments[this.activeSegmentIndex]?.id ?? null;
  }

  seekToSentence(sentenceIndex: number): boolean {
    const audio = this.audio;
    if (!audio || !this.hasCurrentAudio()) return false;
    if (this.gaplessSession && this.gaplessSegments.length > 0) {
      const order: number[] = [];
      if (this.activeSegmentIndex >= 0) order.push(this.activeSegmentIndex);
      for (let i = 0; i < this.gaplessSegments.length; i += 1) {
        if (i !== this.activeSegmentIndex) order.push(i);
      }
      for (const idx of order) {
        const seg = this.gaplessSegments[idx];
        if (!seg.markStartTimesSec || !Number.isFinite(seg.startOffsetSec) || (idx > 0 && seg.bytesAppended === 0)) {
          continue;
        }
        const localStart = findSentenceStartTime(seg.marks, seg.markStartTimesSec, sentenceIndex);
        if (localStart === null) continue;
        const targetSec = seg.startOffsetSec + localStart;
        const maxEnd = seg.endOffsetSec !== null
          ? seg.endOffsetSec
          : getBufferedRangeEnd(audio.buffered);
        if (maxEnd <= 0 || targetSec > maxEnd - 0.05) continue;
        if (!isTimeBuffered(audio.buffered, targetSec)) continue;
        audio.currentTime = Math.max(0, targetSec);
        this.syncActiveGaplessSegment(audio.currentTime);
        this.updateCurrentMark(audio);
        return true;
      }
      return false;
    }
    if (!this.markStartTimesSec) return false;
    const startSec = findSentenceStartTime(this.marks, this.markStartTimesSec, sentenceIndex);
    if (startSec === null) return false;
    const maxSeekable = Number.isFinite(audio.duration) && audio.duration > 0
      ? audio.duration
      : getBufferedRangeEnd(audio.buffered);
    if (maxSeekable <= 0) return false;
    if (!Number.isFinite(audio.duration) && startSec > maxSeekable - 0.1) return false;
    const clamped = Math.max(0, Math.min(startSec, Math.max(0, maxSeekable - 0.05)));
    this.preloadTriggered = false;
    audio.currentTime = clamped;
    this.updateCurrentMark(audio);
    return true;
  }

  private applyPlaybackRate(audio: HTMLAudioElement): void {
    const media = audio as {
      playbackRate: number;
      preservesPitch?: boolean;
      webkitPreservesPitch?: boolean;
      mozPreservesPitch?: boolean;
    };
    if ('preservesPitch' in media) media.preservesPitch = true;
    if ('webkitPreservesPitch' in media) media.webkitPreservesPitch = true;
    if ('mozPreservesPitch' in media) media.mozPreservesPitch = true;
    if (media.playbackRate !== this.playbackRate) {
      media.playbackRate = this.playbackRate;
    }
  }

  clearReplacing(): void {
    this.replacingSource = false;
  }

  hasCurrentAudio(): boolean {
    const source = this.audioSource;
    return Boolean(
      source &&
        this.isCurrentSource(source) &&
        !source.decodeFailed &&
        !this.audio?.ended &&
        !this.audio?.error,
    );
  }

  hasEnded(): boolean {
    const source = this.audioSource;
    return Boolean(
      source &&
        this.isCurrentSource(source) &&
        !source.decodeFailed &&
        !this.audio?.error &&
        this.audio?.ended,
    );
  }

  needsResume(): boolean {
    return this.hasCurrentAudio() && Boolean(this.audio?.paused);
  }

  async playGaplessChunk(options: {
    ssml: string;
    entry: CachedAudio;
    marks: TTSMark[];
    estimatedDuration: number;
    blob?: Blob;
    reader?: ReadableStreamDefaultReader<Uint8Array>;
    abortStream?: () => void;
    requestId: number;
    onChunkCompleted: (blob: Blob) => void;
    onChunkSettled?: () => void;
  }): Promise<number> {
    const {
      ssml, entry, marks, estimatedDuration, blob, reader, abortStream, requestId,
      onChunkCompleted, onChunkSettled,
    } = options;
    this.closeGaplessSession();
    const segmentId = this.nextSegmentId++;
    const segment: GaplessChunkSegment = {
      id: segmentId,
      ssml,
      entry,
      marks,
      markBoundaries: computeMarkBoundaries(marks),
      markStartTimesSec: entry.startTimesSec && entry.startTimesSec.length === marks.length
        ? entry.startTimesSec
        : null,
      estimatedDuration: Number.isFinite(estimatedDuration) && estimatedDuration > 0
        ? estimatedDuration
        : 0,
      startOffsetSec: Number.POSITIVE_INFINITY,
      endOffsetSec: null,
      appending: false,
      bytesAppended: 0,
      streamAborter: null,
    };
    const segmentCallbacks = new Map<number, GaplessSegmentCallbacks>();
    segmentCallbacks.set(segmentId, { onChunkCompleted, onChunkSettled });
    let rejectInitial: ((err: unknown) => void) | null = null;
    const initialFailure = new Promise<never>((_resolve, reject) => {
      rejectInitial = reject;
    });
    let initialSettled = false;
    const session = new TTSGaplessSession(
      () => this.audio?.currentTime ?? 0,
      {
        onError: (err, failedSeg) => {
          if (this.gaplessSession !== session) return;
          if (!failedSeg || (failedSeg.id === segmentId && failedSeg.bytesAppended === 0)) {
            this.hooks.logMetric('gapless.initial-error', { requestId });
            if (!initialSettled) {
              initialSettled = true;
              session.close();
              rejectInitial?.(err);
            } else {
              void session.finish();
            }
            return;
          }
          const idx = this.gaplessSegments.findIndex((item) => item.id === failedSeg.id);
          if (idx >= 0) {
            const trimFrom = failedSeg.bytesAppended > 0
              ? idx + 1
              : Math.max(idx, this.activeSegmentIndex + 1);
            if (trimFrom < this.gaplessSegments.length) {
              this.gaplessSegments.splice(trimFrom);
            }
          }
          void session.finish();
          this.hooks.onGaplessAppendFailed?.(failedSeg.ssml, failedSeg.bytesAppended > 0);
        },
        onSegmentAppended: () => {
          if (this.gaplessSession !== session) return;
          this.hooks.onGaplessReady?.();
        },
        onChunkCompleted: (seg, completedBlob) => {
          const cb = segmentCallbacks.get(seg.id);
          cb?.onChunkCompleted(completedBlob);
        },
        onChunkSettled: (seg) => {
          const cb = segmentCallbacks.get(seg.id);
          segmentCallbacks.delete(seg.id);
          cb?.onChunkSettled?.();
        },
      },
      (cutoffSec) => {
        if (this.gaplessSession !== session) return;
        let removed = 0;
        while (
          removed < this.activeSegmentIndex &&
          this.gaplessSegments[removed]?.endOffsetSec !== null &&
          (this.gaplessSegments[removed].endOffsetSec ?? 0) <= cutoffSec
        ) {
          removed += 1;
        }
        if (removed > 0) {
          this.gaplessSegments.splice(0, removed);
          this.activeSegmentIndex -= removed;
        }
      },
    );
    const audio = this.getOrCreateAudio();
    if (usesManagedMediaSource(session.mediaSource)) {
      // Safari 17.1+ ManagedMediaSource requires disableRemotePlayback before attaching src.
      (audio as HTMLAudioElement & { disableRemotePlayback?: boolean }).disableRemotePlayback = true;
    }
    this.gaplessSession = session;
    this.gaplessSegments = [segment];
    this.activeSegmentIndex = 0;
    this.registerGaplessCallback(session, segmentCallbacks);
    void session.enqueueChunk({ segment, blob, reader, abortStream });

    try {
      await Promise.race([
        this.playObjectSource(
          ssml,
          entry,
          session.objectUrl,
          requestId,
          () => session.close(),
          true,
        ),
        initialFailure,
      ]);
      initialSettled = true;
    } catch (err) {
      initialSettled = true;
      if (this.gaplessSession === session) this.closeGaplessSession();
      throw err;
    }
    return segmentId;
  }

  private gaplessCompletedCallbacks = new WeakMap<
    TTSGaplessSession,
    Map<number, GaplessSegmentCallbacks>
  >();

  private registerGaplessCallback(
    session: TTSGaplessSession,
    map: Map<number, GaplessSegmentCallbacks>,
  ): void {
    this.gaplessCompletedCallbacks.set(session, map);
  }

  appendGaplessChunk(options: {
    ssml: string;
    entry: CachedAudio;
    marks: TTSMark[];
    estimatedDuration: number;
    blob?: Blob;
    reader?: ReadableStreamDefaultReader<Uint8Array>;
    abortStream?: () => void;
    onChunkCompleted: (blob: Blob) => void;
    onChunkSettled?: () => void;
  }): number | null {
    const session = this.gaplessSession;
    if (!session || session.isClosed || session.isEnded) return null;
    const {
      ssml, entry, marks, estimatedDuration, blob, reader, abortStream,
      onChunkCompleted, onChunkSettled,
    } = options;
    const segmentId = this.nextSegmentId++;
    const segment: GaplessChunkSegment = {
      id: segmentId,
      ssml,
      entry,
      marks,
      markBoundaries: computeMarkBoundaries(marks),
      markStartTimesSec: entry.startTimesSec && entry.startTimesSec.length === marks.length
        ? entry.startTimesSec
        : null,
      estimatedDuration: Number.isFinite(estimatedDuration) && estimatedDuration > 0
        ? estimatedDuration
        : 0,
      startOffsetSec: Number.POSITIVE_INFINITY,
      endOffsetSec: null,
      appending: false,
      bytesAppended: 0,
      streamAborter: null,
    };
    this.gaplessSegments.push(segment);
    this.gaplessCompletedCallbacks.get(session)?.set(segmentId, {
      onChunkCompleted,
      onChunkSettled,
    });
    void session.enqueueChunk({ segment, blob, reader, abortStream });
    return segmentId;
  }

  finishGaplessStream(): void {
    void this.gaplessSession?.finish();
  }

  private closeGaplessSession(): void {
    const session = this.gaplessSession;
    this.gaplessSession = null;
    this.gaplessSegments = [];
    this.activeSegmentIndex = -1;
    if (session) {
      session.close();
      const pending = this.gaplessCompletedCallbacks.get(session);
      if (pending) {
        const callbacks = Array.from(pending.values());
        pending.clear();
        for (const cb of callbacks) {
          cb.onChunkSettled?.();
        }
      }
    }
  }

  private syncActiveGaplessSegment(timeSec: number): GaplessChunkSegment | null {
    if (!this.gaplessSession || !this.gaplessSegments.length) return null;
    const nextIdx = findGaplessSegmentIndexAtTime(this.gaplessSegments, timeSec);
    if (nextIdx < 0) return null;
    const seg = this.gaplessSegments[nextIdx];
    if (nextIdx !== this.activeSegmentIndex) {
      this.activeSegmentIndex = nextIdx;
      this.marks = seg.marks;
      this.markBoundaries = seg.markBoundaries;
      this.markStartTimesSec = seg.markStartTimesSec;
      this.estimatedDuration = seg.estimatedDuration;
      this.currentMarkIndex = -1;
      this.preloadTriggered = false;
      if (this.audioSource) {
        this.audioSource.ssml = seg.ssml;
        this.audioSource.entry = seg.entry;
      }
      this.hooks.onSegmentChange?.(seg.ssml, seg.marks);
    }
    return seg;
  }

  async playEntry(
    ssml: string,
    entry: CachedAudio,
    requestId: number,
  ): Promise<void> {
    this.closeGaplessSession();
    await this.playObjectSource(ssml, entry, URL.createObjectURL(entry.blob), requestId, null);
  }

  async playStream(
    ssml: string,
    placeholderEntry: CachedAudio,
    mediaSource: MediaSource,
    abortStream: () => void,
    requestId: number,
  ): Promise<void> {
    this.closeGaplessSession();
    const audio = this.getOrCreateAudio();
    if (usesManagedMediaSource(mediaSource)) {
      // Safari 17.1+ ManagedMediaSource requires disableRemotePlayback on the media element.
      (audio as HTMLAudioElement & { disableRemotePlayback?: boolean }).disableRemotePlayback = true;
    }
    await this.playObjectSource(
      ssml,
      placeholderEntry,
      URL.createObjectURL(mediaSource),
      requestId,
      abortStream,
    );
  }

  private async playObjectSource(
    ssml: string,
    entry: CachedAudio,
    objectUrl: string,
    requestId: number,
    abortStream: (() => void) | null,
    isGapless = false,
  ): Promise<void> {
    const audio = this.getOrCreateAudio();
    const previousUrl = this.audioSource?.url;
    const previousAbort = this.activeStreamAbort;
    this.activeStreamAbort = abortStream;
    const source: PlaybackSource = {
      url: objectUrl,
      ssml,
      entry,
      speechId: this.speechId,
      decodeFailed: false,
    };
    this.audioSource = source;
    this.currentMarkIndex = -1;

    // `play` signals intent. `playing` waits for buffered audio and also fires
    // on resume and rebuffer, so only accept the first one in this session.
    audio.onplaying = () => {
      if (!this.wantsPlayback || !this.isCurrentSource(source) || source.decodeFailed ||
          audio.error || audio.paused || audio.ended) return;
      // A native resume after an external pause need not call startAudio again.
      if (this.sourceStarted && this.hooks.getState() === 'paused') {
        this.hooks.setState('playing');
        this.updateCurrentMark(audio);
      }
      if (this.sessionPlayed || this.sessionStartedAt === null || audio.muted || audio.volume === 0) return;
      this.sessionPlayed = true;
      const latencyMs = Math.round(performance.now() - this.sessionStartedAt);
      this.hooks.logMetric('first-audio', { latencyMs });
      if (latencyMs <= 180_000) void reportClientMetric({ tts_first_audio_ms: latencyMs });
    };
    audio.onplay = () => {
      if (!this.isCurrentSource(source) || source.decodeFailed || audio.error) return;
      if (!this.wantsPlayback) audio.pause();
    };
    audio.onended = () => {
      if (!this.isCurrentSource(source) || source.decodeFailed || audio.error || !audio.ended) {
        return;
      }
      this.hooks.logMetric('audio.ended', { requestId });
      this.lastEndedAt = performance.now();
      this.preloadTriggered = false;
      if (this.hooks.getState() === 'playing') this.hooks.onEnd();
    };
    audio.onerror = () => {
      // The same element may deliver an old error event after its src changes.
      // Changing src resets MediaError, so only act on an error still present.
      const code = audio.error?.code;
      if (!this.isCurrentSource(source) || !code) return;
      this.hooks.logMetric('audio.error', { requestId, code });
      if (code === 3 || code === 4) {
        this.handleDecodeError(source);
        return;
      }
      this.replacingSource = false;
      this.hooks.setState('paused');
    };
    audio.onpause = () => {
      this.hooks.logMetric('audio.pause', {
        requestId,
        paused: audio.paused,
        ended: audio.ended,
        replacing: this.replacingSource,
      });
      // A queued pause from the old source can arrive after play() has already
      // made the same element active again. Natural completion also emits pause.
      if (
        !this.isCurrentSource(source) ||
        this.replacingSource ||
        !audio.paused ||
        audio.ended
      ) {
        return;
      }
      if (this.hooks.getState() === 'playing') this.hooks.setState('paused');
    };
    audio.ontimeupdate = () => {
      if (!this.sourceStarted || !this.isCurrentSource(source) || source.decodeFailed || audio.error) return;
      const seg = isGapless ? this.syncActiveGaplessSegment(audio.currentTime) : null;
      this.updateCurrentMark(audio);
      const localTime = seg ? Math.max(0, audio.currentTime - seg.startOffsetSec) : audio.currentTime;
      const rawDuration = seg
        ? seg.endOffsetSec !== null
          ? Math.max(0, seg.endOffsetSec - seg.startOffsetSec)
          : 0
        : Number.isFinite(audio.duration) && audio.duration > 0
          ? audio.duration
          : 0;
      const effectiveDuration = rawDuration || (seg ? seg.estimatedDuration : this.estimatedDuration);
      const wallRemaining = effectiveDuration > 0
        ? Math.max(0, (effectiveDuration - localTime) / this.playbackRate)
        : 0;
      this.hooks.onTimeUpdate(localTime, rawDuration);
      const config = this.hooks.getAdaptivePreloadConfig(effectiveDuration / this.playbackRate);
      if (
        !this.preloadTriggered &&
        effectiveDuration > 0 &&
        (localTime >= effectiveDuration * config.progressThreshold ||
          wallRemaining <= config.remainingSeconds)
      ) {
        this.preloadTriggered = true;
        this.hooks.onPreloadTrigger();
      }
    };
    // Assign the new source directly. Emptying src/load() between sentences
    // tears down Android's active media session and is unnecessary here.
    previousAbort?.();
    audio.src = source.url;
    this.applyPlaybackRate(audio);
    if (previousUrl) URL.revokeObjectURL(previousUrl);
    try {
      await this.startAudio(audio, source, requestId);
      if (requestId !== this.hooks.getPlaybackRequestId()) {
        throw new DOMException('Playback was cancelled', 'AbortError');
      }
      const now = performance.now();
      if (this.lastEndedAt !== null) {
        this.hooks.logMetric('chunk-gap', { gapMs: Math.round(now - this.lastEndedAt) });
        this.lastEndedAt = null;
      }
      this.hooks.logMetric('audio.play-resolved', { requestId });
    } catch (error) {
      this.hooks.logMetric('audio.play-rejected', {
        requestId,
        name: error instanceof Error ? error.name : 'unknown',
      });
      throw error;
    }
  }

  pause(): void {
    this.wantsPlayback = false;
    this.replacingSource = false;
    this.audio?.pause();
  }

  async resume(requestId: number): Promise<void> {
    const source = this.audioSource;
    const audio = this.audio;
    if (!audio || !source || !this.hasCurrentAudio()) {
      throw new Error(t('当前音频需要重新准备'));
    }
    // Actual element state is authoritative, including when a browser has
    // paused playback before the page received the corresponding event.
    this.wantsPlayback = true;
    await this.startAudio(audio, source, requestId);
  }

  stop(): void {
    this.wantsPlayback = false;
    this.replacingSource = false;
    this.closeGaplessSession();
    this.activeStreamAbort?.();
    this.activeStreamAbort = null;
    const source = this.audioSource;
    this.audioSource = null;
    this.sourceStarted = false;
    if (this.audio) {
      this.audio.onplay = null;
      this.audio.onplaying = null;
      this.audio.onpause = null;
      this.audio.onended = null;
      this.audio.onerror = null;
      this.audio.ontimeupdate = null;
      this.audio.pause();
      this.audio.removeAttribute('src');
      this.audio.load();
    }
    if (source) URL.revokeObjectURL(source.url);
    this.preloadTriggered = false;
    this.currentMarkIndex = -1;
    this.marks = [];
    this.markBoundaries = [];
    this.markStartTimesSec = null;
    this.sessionStartedAt = null;
    this.sessionPlayed = false;
    this.lastEndedAt = null;
  }

  private getOrCreateAudio(): HTMLAudioElement {
    if (!this.audio) {
      this.audio = this.createAudio();
      if (usesManagedMediaSource()) {
        (this.audio as HTMLAudioElement & { disableRemotePlayback?: boolean }).disableRemotePlayback = true;
      }
      this.audio.preload = 'auto';
      this.audio.autoplay = false;
      this.audio.setAttribute('playsinline', 'true');
      this.audio.setAttribute('webkit-playsinline', 'true');
      this.audio.crossOrigin = 'anonymous';
    }
    return this.audio;
  }

  private isCurrentSource(source: PlaybackSource): boolean {
    return (
      this.audioSource === source &&
      this.speechId === source.speechId &&
      this.audio?.src === source.url
    );
  }

  private handleDecodeError(source: PlaybackSource): void {
    if (!this.isCurrentSource(source) || source.decodeFailed) return;
    source.decodeFailed = true;
    this.replacingSource = false;
    this.closeGaplessSession();
    this.audio?.pause();
    this.hooks.setState('paused');
    this.hooks.onDecodeError(source.ssml, source.entry);
  }

  private updateCurrentMark(audio: HTMLAudioElement): void {
    if (!this.sourceStarted || !this.marks.length) return;
    const seg = this.gaplessSession && this.activeSegmentIndex >= 0
      ? this.gaplessSegments[this.activeSegmentIndex]
      : null;
    const localTime = seg ? Math.max(0, audio.currentTime - seg.startOffsetSec) : audio.currentTime;
    let index: number;
    if (this.markStartTimesSec && this.markStartTimesSec.length === this.marks.length) {
      index = findMarkIndexAtTime(this.markStartTimesSec, localTime);
    } else {
      const rawDuration = seg
        ? seg.endOffsetSec !== null
          ? Math.max(0, seg.endOffsetSec - seg.startOffsetSec)
          : seg.estimatedDuration
        : Number.isFinite(audio.duration) && audio.duration > 0
          ? audio.duration
          : this.estimatedDuration;
      const progress = rawDuration > 0
        ? Math.min(localTime / rawDuration, 1)
        : 0;
      index = findMarkIndexAtProgress(this.markBoundaries, this.marks.length, progress);
    }
    if (this.currentMarkIndex !== index) {
      this.currentMarkIndex = index;
      this.hooks.onMarkChange(this.marks[index], index);
    }
  }

  private async startAudio(
    audio: HTMLAudioElement,
    source: PlaybackSource,
    requestId: number,
  ): Promise<void> {
    this.applyPlaybackRate(audio);
    try {
      if (audio.paused) await audio.play();
    } catch (error) {
      const name = error && typeof error === 'object' && 'name' in error ? error.name : '';
      if (
        requestId === this.hooks.getPlaybackRequestId() &&
        (audio.error?.code === 3 || audio.error?.code === 4 || name === 'NotSupportedError')
      ) {
        this.handleDecodeError(source);
      }
      throw error;
    }
    if (requestId !== this.hooks.getPlaybackRequestId() || !this.wantsPlayback) {
      throw new DOMException('Playback was cancelled', 'AbortError');
    }
    if (audio.error?.code === 3 || audio.error?.code === 4) this.handleDecodeError(source);
    if (source.decodeFailed) throw new Error(t('音频解码失败'));
    // `play` fires before decoding. Wait for play() to resolve before doing
    // reader layout, highlighting and session persistence on the main thread.
    this.replacingSource = false;
    this.sourceStarted = true;
    this.hooks.setState('playing');
    this.updateCurrentMark(audio);
  }
}
