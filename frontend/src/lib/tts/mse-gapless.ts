import { getMediaSourceConstructor } from '@/lib/tts-request';
import type { CachedAudio, TTSMark } from './types';

export interface GaplessChunkSegment {
  id: number;
  ssml: string;
  entry: CachedAudio;
  marks: TTSMark[];
  markBoundaries: number[];
  markStartTimesSec: number[] | null;
  estimatedDuration: number;
  startOffsetSec: number;
  endOffsetSec: number | null;
  appending: boolean;
  bytesAppended: number;
  streamAborter: (() => void) | null;
}

export interface ID3v2Stripper {
  push(chunk: Uint8Array): Uint8Array;
}

/**
 * Strips a leading ID3v2 tag (if present) from an MP3 byte stream, even when
 * the tag spans multiple network packets. Used when concatenating MP3 chunks
 * into a single continuous MediaSource SourceBuffer.
 */
export function createID3v2Stripper(): ID3v2Stripper {
  let decided = false;
  let headerBuf = new Uint8Array(0);
  let remainingToSkip = 0;

  return {
    push(chunk: Uint8Array): Uint8Array {
      if (decided) {
        if (remainingToSkip <= 0) return chunk;
        if (chunk.byteLength <= remainingToSkip) {
          remainingToSkip -= chunk.byteLength;
          return new Uint8Array(0);
        }
        const sliced = chunk.subarray(remainingToSkip);
        remainingToSkip = 0;
        return sliced;
      }

      if (!chunk.byteLength) return chunk;
      const merged = new Uint8Array(headerBuf.byteLength + chunk.byteLength);
      merged.set(headerBuf, 0);
      merged.set(chunk, headerBuf.byteLength);

      if (merged.byteLength < 3) {
        headerBuf = merged;
        return new Uint8Array(0);
      }

      // Not an ID3v2 header: pass all buffered bytes straight through.
      if (merged[0] !== 0x49 || merged[1] !== 0x44 || merged[2] !== 0x33) {
        decided = true;
        headerBuf = new Uint8Array(0);
        return merged;
      }

      if (merged.byteLength < 10) {
        headerBuf = merged;
        return new Uint8Array(0);
      }

      if ((merged[6] | merged[7] | merged[8] | merged[9]) & 0x80) {
        // Invalid synchsafe length; emit bytes untouched rather than corrupting audio.
        decided = true;
        headerBuf = new Uint8Array(0);
        return merged;
      }

      const tagSize =
        ((merged[6] & 0x7f) << 21) |
        ((merged[7] & 0x7f) << 14) |
        ((merged[8] & 0x7f) << 7) |
        (merged[9] & 0x7f);
      const footerSize = merged[3] === 4 && (merged[5] & 0x10) !== 0 ? 10 : 0;
      const totalTagBytes = 10 + tagSize + footerSize;

      decided = true;
      headerBuf = new Uint8Array(0);
      if (merged.byteLength <= totalTagBytes) {
        remainingToSkip = totalTagBytes - merged.byteLength;
        return new Uint8Array(0);
      }
      return merged.subarray(totalTagBytes);
    },
  };
}

export function stripLeadingID3v2(bytes: Uint8Array): Uint8Array {
  return createID3v2Stripper().push(bytes);
}

export function getBufferedRangeEnd(buffered: TimeRanges | undefined | null): number {
  if (!buffered || buffered.length === 0) return 0;
  try {
    const end = buffered.end(buffered.length - 1);
    return Number.isFinite(end) && end > 0 ? end : 0;
  } catch {
    return 0;
  }
}

export function isTimeBuffered(
  buffered: TimeRanges | undefined | null,
  timeSec: number,
  toleranceSec = 0.05,
): boolean {
  if (!buffered || buffered.length === 0 || !Number.isFinite(timeSec) || timeSec < 0) {
    return false;
  }
  try {
    for (let i = 0; i < buffered.length; i += 1) {
      if (timeSec >= buffered.start(i) - toleranceSec && timeSec <= buffered.end(i) + toleranceSec) {
        return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

export function findGaplessSegmentIndexAtTime(
  segments: readonly GaplessChunkSegment[],
  timeSec: number,
): number {
  if (!segments.length) return -1;
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    const seg = segments[i];
    if (!Number.isFinite(seg.startOffsetSec)) {
      continue;
    }
    if (timeSec >= seg.startOffsetSec - 0.02) {
      return i;
    }
  }
  return 0;
}

export interface GaplessSessionCallbacks {
  onError: (err: unknown, segment: GaplessChunkSegment | null) => void;
  onSegmentAppended: (segment: GaplessChunkSegment) => void;
  onChunkCompleted: (segment: GaplessChunkSegment, blob: Blob) => void;
  onChunkSettled?: (segment: GaplessChunkSegment) => void;
}

export interface GaplessChunkInput {
  segment: GaplessChunkSegment;
  blob?: Blob;
  reader?: ReadableStreamDefaultReader<Uint8Array>;
  abortStream?: () => void;
}

/**
 * Serializes appends and buffer evictions onto a single continuous audio/mpeg
 * MediaSource SourceBuffer so consecutive TTS chunks play gaplessly on one
 * HTMLAudioElement without tearing down Android's active MediaSession.
 */
export class TTSGaplessSession {
  readonly mediaSource: MediaSource;
  readonly objectUrl: string;
  private sourceBuffer: SourceBuffer | null = null;
  private openPromise: Promise<void>;
  private resolveOpen: (() => void) | null = null;
  private removeOpenListener: (() => void) | null = null;
  private queue: Promise<void> = Promise.resolve();
  private closed = false;
  private endRequested = false;
  private ended = false;
  private abortedOnError = false;
  private hasAppendedAny = false;
  private activeAbort: (() => void) | null = null;

  constructor(
    private readonly getCurrentTime: () => number,
    private readonly callbacks: GaplessSessionCallbacks,
    private readonly onEvictBefore: (cutoffSec: number) => void,
  ) {
    const MediaSourceCtor = getMediaSourceConstructor() ?? MediaSource;
    this.mediaSource = new MediaSourceCtor();
    this.objectUrl = URL.createObjectURL(this.mediaSource);
    this.openPromise = new Promise<void>((resolve, reject) => {
      if (this.mediaSource.readyState === 'open') {
        try {
          this.initSourceBuffer();
          resolve();
        } catch (err) {
          reject(err);
        }
        return;
      }
      this.resolveOpen = resolve;
      const onOpen = () => {
        this.removeOpenListener = null;
        this.resolveOpen = null;
        try {
          if (this.closed) {
            resolve();
            return;
          }
          this.initSourceBuffer();
          resolve();
        } catch (err) {
          reject(err);
        }
      };
      this.mediaSource.addEventListener('sourceopen', onOpen, { once: true });
      this.removeOpenListener = () => {
        this.mediaSource.removeEventListener('sourceopen', onOpen);
      };
    });
  }

  private initSourceBuffer(): void {
    if (this.sourceBuffer) return;
    const sb = this.mediaSource.addSourceBuffer('audio/mpeg');
    try {
      sb.mode = 'sequence';
    } catch {
      // Fallback browsers keep default 'segments' mode; offset is set manually.
    }
    this.sourceBuffer = sb;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  get isEnded(): boolean {
    return this.ended || this.endRequested;
  }

  private waitUpdateEnd(sb: SourceBuffer): Promise<void> {
    if (!sb.updating) return Promise.resolve();
    return new Promise<void>((resolve) => {
      sb.addEventListener('updateend', () => resolve(), { once: true });
    });
  }

  private async evictOldAudio(sb: SourceBuffer, keepBehindSec: number): Promise<void> {
    if (this.closed || this.mediaSource.readyState !== 'open') return;
    const current = this.getCurrentTime();
    const cutoff = current - keepBehindSec;
    if (!Number.isFinite(cutoff) || cutoff <= 1) return;
    try {
      const buffered = sb.buffered;
      if (!buffered || buffered.length === 0) return;
      const firstStart = buffered.start(0);
      if (firstStart >= cutoff - 0.5) return;
      await this.waitUpdateEnd(sb);
      if (this.closed || this.mediaSource.readyState !== 'open') return;
      sb.remove(0, cutoff);
      await this.waitUpdateEnd(sb);
      this.onEvictBefore(cutoff);
    } catch {
      // Ignore non-fatal eviction errors; next append retry will handle quota pressure.
    }
  }

  private async appendBytesWithRetry(sb: SourceBuffer, bytes: Uint8Array): Promise<void> {
    if (!bytes.byteLength || this.closed || this.mediaSource.readyState !== 'open') return;
    await this.waitUpdateEnd(sb);
    if (this.closed || this.mediaSource.readyState !== 'open') return;
    try {
      sb.appendBuffer(bytes as BufferSource);
      await this.waitUpdateEnd(sb);
    } catch (err) {
      const name = err && typeof err === 'object' && 'name' in err ? String(err.name) : '';
      if (name !== 'QuotaExceededError') throw err;
      await this.evictOldAudio(sb, 5);
      await this.waitUpdateEnd(sb);
      if (this.closed || this.mediaSource.readyState !== 'open') return;
      sb.appendBuffer(bytes as BufferSource);
      await this.waitUpdateEnd(sb);
    }
  }

  enqueueChunk(input: GaplessChunkInput): Promise<boolean> {
    if (this.closed || this.endRequested || this.abortedOnError) {
      input.abortStream?.();
      this.callbacks.onChunkSettled?.(input.segment);
      return Promise.resolve(false);
    }
    const task = this.queue.then(() => this.runAppend(input));
    this.queue = task.then(() => {}, () => {});
    return task;
  }

  private async runAppend(input: GaplessChunkInput): Promise<boolean> {
    const { segment, blob, reader, abortStream } = input;
    if (this.closed || this.ended || this.abortedOnError) {
      abortStream?.();
      this.callbacks.onChunkSettled?.(segment);
      return false;
    }
    this.activeAbort = abortStream ?? null;
    segment.streamAborter = abortStream ?? null;
    segment.appending = true;
    try {
      await this.openPromise;
      if (this.closed || this.ended || this.mediaSource.readyState !== 'open') {
        abortStream?.();
        return false;
      }
      const sb = this.sourceBuffer;
      if (!sb) throw new Error('MediaSource buffer unavailable');

      await this.evictOldAudio(sb, 35);
      const startEnd = getBufferedRangeEnd(sb.buffered);
      segment.startOffsetSec = this.hasAppendedAny ? startEnd : 0;
      if (this.hasAppendedAny && sb.mode === 'segments') {
        await this.waitUpdateEnd(sb);
        try {
          sb.timestampOffset = startEnd;
        } catch {
          // Ignore if browser forbids timestampOffset update.
        }
      }

      const stripper = this.hasAppendedAny ? createID3v2Stripper() : null;
      const collected: Uint8Array[] = [];

      if (blob) {
        const raw = new Uint8Array(await blob.arrayBuffer());
        if (this.closed || this.ended) return false;
        const payload = stripper ? stripper.push(raw) : raw;
        if (payload.byteLength > 0) {
          await this.appendBytesWithRetry(sb, payload);
          segment.bytesAppended += payload.byteLength;
          this.hasAppendedAny = true;
        }
        segment.endOffsetSec = getBufferedRangeEnd(sb.buffered);
        this.callbacks.onChunkCompleted(segment, blob);
        this.callbacks.onSegmentAppended(segment);
        return true;
      }

      if (!reader) return false;
      const STREAM_CHUNK_IDLE_TIMEOUT_MS = 20_000;
      for (;;) {
        if (this.closed || this.ended) {
          abortStream?.();
          return false;
        }
        let idleTimer: ReturnType<typeof setTimeout> | null = null;
        const readResult = await Promise.race([
          reader.read(),
          new Promise<never>((_, reject) => {
            idleTimer = setTimeout(() => {
              abortStream?.();
              reject(new DOMException('TTS stream chunk timed out', 'TimeoutError'));
            }, STREAM_CHUNK_IDLE_TIMEOUT_MS);
          }),
        ]).finally(() => {
          if (idleTimer !== null) clearTimeout(idleTimer);
        });
        const { done, value } = readResult;
        if (done) break;
        if (!value || !value.byteLength) continue;
        if (this.closed || this.ended) {
          abortStream?.();
          return false;
        }
        collected.push(value);
        const payload = stripper ? stripper.push(value) : value;
        if (payload.byteLength > 0) {
          await this.appendBytesWithRetry(sb, payload);
          segment.bytesAppended += payload.byteLength;
          this.hasAppendedAny = true;
        }
      }

      if (this.closed) return false;
      segment.endOffsetSec = getBufferedRangeEnd(sb.buffered);
      if (collected.length > 0) {
        const completedBlob = new Blob(collected as BlobPart[], { type: 'audio/mpeg' });
        this.callbacks.onChunkCompleted(segment, completedBlob);
      }
      this.callbacks.onSegmentAppended(segment);
      return segment.bytesAppended > 0;
    } catch (err) {
      this.abortedOnError = true;
      abortStream?.();
      if (!this.closed) {
        this.callbacks.onError(err, segment);
      }
      return false;
    } finally {
      segment.appending = false;
      segment.streamAborter = null;
      if (this.activeAbort === abortStream) {
        this.activeAbort = null;
      }
      this.callbacks.onChunkSettled?.(segment);
    }
  }

  finish(): Promise<void> {
    if (this.endRequested) return this.queue;
    this.endRequested = true;
    const task = this.queue.then(async () => {
      if (this.closed || this.ended) return;
      this.ended = true;
      try {
        await this.openPromise;
        if (this.closed || this.mediaSource.readyState !== 'open') return;
        const sb = this.sourceBuffer;
        if (sb) await this.waitUpdateEnd(sb);
        if (!this.closed && this.mediaSource.readyState === 'open') {
          this.mediaSource.endOfStream();
        }
      } catch {
        // Ignore endOfStream failures when already detached/errored.
      }
    });
    this.queue = task.then(() => {}, () => {});
    return task;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.endRequested = true;
    this.removeOpenListener?.();
    this.removeOpenListener = null;
    this.resolveOpen?.();
    this.resolveOpen = null;
    this.activeAbort?.();
    this.activeAbort = null;
    try {
      if (this.mediaSource.readyState === 'open') {
        this.mediaSource.endOfStream();
      }
    } catch {
      // Ignore close errors.
    }
  }
}
