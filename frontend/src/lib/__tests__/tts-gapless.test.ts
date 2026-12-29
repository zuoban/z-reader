import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createID3v2Stripper,
  findGaplessSegmentIndexAtTime,
  getBufferedRangeEnd,
  isTimeBuffered,
  stripLeadingID3v2,
  TTSGaplessSession,
  type GaplessChunkSegment,
} from '@/lib/tts/mse-gapless';
import { TTSPreloadManager } from '@/lib/tts/preloader';
import type { TTSAudioFetcher } from '@/lib/tts/fetcher';
import { BackendTTS } from '@/lib/tts';
import { installTestAudio, TestAudio } from '@/test/tts-audio';
import { deferred } from '@/test/deferred';

vi.mock('@/lib/api', () => ({ getAuthHeaders: () => ({}), handleAuthResponse: () => {} }));

function makeRanges(ranges: Array<[number, number]>): TimeRanges {
  return {
    length: ranges.length,
    start: (i: number) => ranges[i][0],
    end: (i: number) => ranges[i][1],
  };
}

function makeID3v2Tag(payloadBytes: number[], version = 3, withFooter = false): Uint8Array {
  const len = payloadBytes.length;
  const header = new Uint8Array([
    0x49, 0x44, 0x33, version, 0,
    withFooter ? 0x10 : 0,
    (len >>> 21) & 0x7f,
    (len >>> 14) & 0x7f,
    (len >>> 7) & 0x7f,
    len & 0x7f,
  ]);
  const footerLen = withFooter ? 10 : 0;
  const out = new Uint8Array(10 + len + footerLen);
  out.set(header, 0);
  out.set(payloadBytes, 10);
  return out;
}

class FakeSourceBuffer extends EventTarget {
  mode: AppendMode = 'segments';
  timestampOffset = 0;
  updating = false;
  appended: Uint8Array[] = [];
  removed: Array<[number, number]> = [];
  ranges: Array<[number, number]> = [];
  secondsPerAppend = 12;
  quotaErrorOnce = false;

  get buffered(): TimeRanges {
    return makeRanges(this.ranges);
  }

  appendBuffer(data: BufferSource): void {
    if (this.quotaErrorOnce) {
      this.quotaErrorOnce = false;
      throw Object.assign(new Error('quota exceeded'), { name: 'QuotaExceededError' });
    }
    const bytes = data instanceof ArrayBuffer
      ? new Uint8Array(data.slice(0))
      : new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
    this.appended.push(bytes);
    const prevEnd = this.ranges.at(-1)?.[1] ?? 0;
    const nextEnd = prevEnd + this.secondsPerAppend;
    if (this.ranges.length === 0) this.ranges.push([0, nextEnd]);
    else this.ranges[this.ranges.length - 1][1] = nextEnd;
    this.updating = true;
    queueMicrotask(() => {
      this.updating = false;
      this.dispatchEvent(new Event('updateend'));
    });
  }

  remove(start: number, end: number): void {
    this.removed.push([start, end]);
    if (this.ranges.length) {
      this.ranges[0][0] = Math.max(this.ranges[0][0], end);
    }
    this.updating = true;
    queueMicrotask(() => {
      this.updating = false;
      this.dispatchEvent(new Event('updateend'));
    });
  }
}

class FakeMediaSource extends EventTarget {
  static instances: FakeMediaSource[] = [];
  static isTypeSupported(mime: string): boolean {
    return mime === 'audio/mpeg';
  }

  readyState: ReadyState = 'closed';
  sourceBuffer: FakeSourceBuffer | null = null;
  endedCount = 0;

  constructor() {
    super();
    FakeMediaSource.instances.push(this);
    queueMicrotask(() => {
      this.readyState = 'open';
      this.dispatchEvent(new Event('sourceopen'));
    });
  }

  addSourceBuffer(): SourceBuffer {
    const sb = new FakeSourceBuffer();
    this.sourceBuffer = sb;
    return sb as unknown as SourceBuffer;
  }

  endOfStream(): void {
    this.readyState = 'ended';
    this.endedCount += 1;
  }
}

function makeSegment(id: number, ssml: string, startOffsetSec = 0): GaplessChunkSegment {
  return {
    id,
    ssml,
    entry: { blob: new Blob([], { type: 'audio/mpeg' }), marks: [] },
    marks: [{ name: '0', text: `seg-${id}`, sentenceIndex: id }],
    markBoundaries: [1],
    markStartTimesSec: null,
    estimatedDuration: 12,
    startOffsetSec,
    endOffsetSec: null,
    appending: false,
    bytesAppended: 0,
    streamAborter: null,
  };
}

function makeMP3Response(bytes: Uint8Array, extraHeaders: Record<string, string> = {}): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'audio/mpeg', ...extraHeaders },
  });
}

describe('mse-gapless helpers', () => {
  it('strips ID3v2.3 and ID3v2.4 tags including fragmented headers and preserves raw MP3', () => {
    const mp3 = new Uint8Array([0xff, 0xfb, 0x90, 0x00, 0x01]);
    expect(Array.from(stripLeadingID3v2(mp3))).toEqual(Array.from(mp3));

    const v3 = makeID3v2Tag([1, 2, 3, 4], 3, false);
    const withV3 = new Uint8Array([...v3, ...mp3]);
    expect(Array.from(stripLeadingID3v2(withV3))).toEqual(Array.from(mp3));

    const v4Footer = makeID3v2Tag([5, 6], 4, true);
    const withV4 = new Uint8Array([...v4Footer, ...mp3]);
    const stripper = createID3v2Stripper();
    const out: number[] = [];
    for (let i = 0; i < withV4.length; i += 2) {
      out.push(...stripper.push(withV4.subarray(i, i + 2)));
    }
    expect(out).toEqual(Array.from(mp3));

    // Invalid synchsafe byte (0x80) emits bytes untouched.
    const invalid = new Uint8Array([0x49, 0x44, 0x33, 3, 0, 0, 0x80, 0, 0, 0, 0xff]);
    expect(Array.from(stripLeadingID3v2(invalid))).toEqual(Array.from(invalid));
  });

  it('tracks buffered ranges and maps timeline offsets to active segments', () => {
    const ranges = makeRanges([[5, 25], [30, 60]]);
    expect(getBufferedRangeEnd(ranges)).toBe(60);
    expect(isTimeBuffered(ranges, 10)).toBe(true);
    expect(isTimeBuffered(ranges, 27)).toBe(false);

    const segments = [
      makeSegment(1, 'a', 0),
      makeSegment(2, 'b', 12),
      makeSegment(3, 'c', 42),
    ];
    expect(findGaplessSegmentIndexAtTime(segments, 0)).toBe(0);
    expect(findGaplessSegmentIndexAtTime(segments, 11.99)).toBe(1);
    expect(findGaplessSegmentIndexAtTime(segments, 41.5)).toBe(1);
    expect(findGaplessSegmentIndexAtTime(segments, 50)).toBe(2);
  });
});

describe('TTSGaplessSession', () => {
  beforeEach(() => {
    FakeMediaSource.instances = [];
    vi.stubGlobal('MediaSource', FakeMediaSource);
    vi.stubGlobal('URL', Object.assign(URL, {
      createObjectURL: vi.fn(() => `blob:mse-${FakeMediaSource.instances.length}`),
      revokeObjectURL: vi.fn(),
    }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('concatenates chunks sequentially, strips mid-stream ID3, evicts old audio, and retries quota errors', async () => {
    let currentTime = 0;
    const evicted: number[] = [];
    const appended: GaplessChunkSegment[] = [];
    const completed: Array<{ id: number; size: number }> = [];
    const onError = vi.fn();
    const session = new TTSGaplessSession(
      () => currentTime,
      {
        onError,
        onSegmentAppended: (seg) => appended.push(seg),
        onChunkCompleted: (seg, blob) => completed.push({ id: seg.id, size: blob.size }),
      },
      (cutoff) => evicted.push(cutoff),
    );

    const mp3 = new Uint8Array([0xff, 0xfb, 0x90, 0x00]);
    const id3 = makeID3v2Tag([0xaa, 0xbb, 0xcc], 3, false);
    const chunk0 = makeSegment(1, '<speak>0</speak>');
    const chunk1 = makeSegment(2, '<speak>1</speak>');
    const chunk2 = makeSegment(3, '<speak>2</speak>');

    expect(await session.enqueueChunk({ segment: chunk0, blob: new Blob([mp3]) })).toBe(true);
    const ms = FakeMediaSource.instances[0];
    const sb = ms.sourceBuffer!;
    sb.quotaErrorOnce = true;
    currentTime = 50;
    expect(await session.enqueueChunk({
      segment: chunk1,
      blob: new Blob([new Uint8Array([...id3, ...mp3])]),
    })).toBe(true);
    expect(await session.enqueueChunk({ segment: chunk2, blob: new Blob([mp3]) })).toBe(true);
    await session.finish();

    expect(onError).not.toHaveBeenCalled();
    expect(appended.map((s) => s.startOffsetSec)).toEqual([0, 12, 24]);
    expect(appended.map((s) => s.endOffsetSec)).toEqual([12, 24, 36]);
    // Mid-stream ID3 stripped on chunk1; raw MP3 kept.
    expect(Array.from(sb.appended[1])).toEqual(Array.from(mp3));
    expect(evicted.length).toBeGreaterThanOrEqual(1);
    expect(sb.removed.some(([start, end]) => start === 0 && end === 45)).toBe(true);
    expect(completed).toHaveLength(3);
    expect(ms.endedCount).toBe(1);
  });
});

describe('TTSPreloadManager streaming concurrency', () => {
  it('caps background preload concurrency to 1 while active stream runs and widens when idle', async () => {
    const first = deferred<{ blob: Blob; boundaryKey?: string; hasBoundaries?: boolean }>();
    const second = deferred<{ blob: Blob; boundaryKey?: string; hasBoundaries?: boolean }>();
    const fetcher = {
      fetchWithControllerMeta: vi.fn()
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(second.promise),
    } as unknown as TTSAudioFetcher;
    const manager = new TTSPreloadManager(fetcher, vi.fn());
    manager.setActiveStreaming(true);

    const all = manager.preloadMultiple(['<speak>1</speak>', '<speak>2</speak>']);
    expect(fetcher.fetchWithControllerMeta).toHaveBeenCalledTimes(1);

    manager.setActiveStreaming(false);
    expect(fetcher.fetchWithControllerMeta).toHaveBeenCalledTimes(2);

    first.resolve({ blob: new Blob(['a']) });
    second.resolve({ blob: new Blob(['b']) });
    await all;
  });
});

describe('BackendTTS continuous MSE playback', () => {
  let player: BackendTTS;

  beforeEach(() => {
    TestAudio.instances = [];
    FakeMediaSource.instances = [];
    installTestAudio();
    vi.stubGlobal('MediaSource', FakeMediaSource);
    player = new BackendTTS();
  });

  afterEach(() => {
    player.stop();
    player.clearPreload();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('promotes an in-flight preload directly to streaming without blocking on full completion', async () => {
    const mp3 = new Uint8Array([0xff, 0xfb, 0x90, 0x00]);
    let preloadSignal: AbortSignal | undefined;
    let callCount = 0;
    vi.stubGlobal('fetch', vi.fn((_url, options) => {
      callCount += 1;
      if (callCount === 1) {
        preloadSignal = options?.signal;
        return new Promise<Response>(() => {});
      }
      return Promise.resolve(makeMP3Response(mp3));
    }));

    void player.preloadMultiple(['<speak>slow-90s</speak>']);
    await player.speak('<speak>slow-90s</speak>', undefined, true);

    expect(callCount).toBe(2);
    expect(preloadSignal?.aborted).toBe(true);
    expect(player.getState()).toBe('playing');
    expect(TestAudio.instances).toHaveLength(1);
  });

  it('plays consecutive chunks on one MediaSource URL without swapping audio.src', async () => {
    const mp3 = new Uint8Array([0xff, 0xfb, 0x90, 0x00]);
    vi.stubGlobal('fetch', vi.fn(async () => makeMP3Response(mp3)));
    const segmentChanges: string[] = [];
    player.onSegmentChangeCallback((ssml) => segmentChanges.push(ssml));

    await player.speak('<speak>chunk-0</speak>', [
      { name: '0', text: 'zero', sentenceIndex: 0, weight: 1 },
    ], true, false, 12);
    const audio = TestAudio.instances[0];
    expect(audio.sources).toHaveLength(1);
    expect(player.canAppendGapless()).toBe(true);

    const appended = await player.appendGaplessChunk('<speak>chunk-1</speak>', [
      { name: '0', text: 'one', sentenceIndex: 1, weight: 1 },
    ], 12);
    expect(appended).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 10));

    // Crossing from chunk 0 into chunk 1 emits onSegmentChange without touching audio.src.
    audio.tick(12.5);
    expect(audio.sources).toHaveLength(1);
    expect(audio.loadCalls).toBe(0);
    expect(segmentChanges).toEqual(['<speak>chunk-1</speak>']);
  });

  it('preloads without creating an unattached MediaSource and plays gaplessly when sourceopen only fires on audio attach', async () => {
    const urlToMediaSource = new Map<string, AttachOnlyMediaSource>();
    class AttachOnlyMediaSource extends EventTarget {
      static instances: AttachOnlyMediaSource[] = [];
      static isTypeSupported(mime: string): boolean {
        return mime === 'audio/mpeg';
      }
      readyState: ReadyState = 'closed';
      sourceBuffer: FakeSourceBuffer | null = null;
      endedCount = 0;

      constructor() {
        super();
        AttachOnlyMediaSource.instances.push(this);
        // Realistic browser behavior: NEVER auto-open before being attached to an <audio> element.
      }

      openOnAttach(): void {
        if (this.readyState !== 'closed') return;
        this.readyState = 'open';
        this.dispatchEvent(new Event('sourceopen'));
      }

      addSourceBuffer(): SourceBuffer {
        const sb = new FakeSourceBuffer();
        this.sourceBuffer = sb;
        return sb as unknown as SourceBuffer;
      }

      endOfStream(): void {
        this.readyState = 'ended';
        this.endedCount += 1;
      }
    }

    class AttachAwareAudio extends TestAudio {
      override get src() { return super.src; }
      override set src(value: string) {
        super.src = value;
        const ms = urlToMediaSource.get(value);
        if (ms) queueMicrotask(() => ms.openOnAttach());
      }
    }

    let urlSeq = 0;
    const NativeURL = URL;
    vi.stubGlobal('MediaSource', AttachOnlyMediaSource);
    vi.stubGlobal('Audio', AttachAwareAudio);
    vi.stubGlobal('URL', class extends NativeURL {
      static createObjectURL = vi.fn((obj: Blob | MediaSource) => {
        const url = `blob:attach-only-${++urlSeq}`;
        if (obj instanceof AttachOnlyMediaSource) urlToMediaSource.set(url, obj);
        return url;
      });
      static revokeObjectURL = vi.fn((url: string) => {
        urlToMediaSource.delete(url);
      });
    });

    const mp3 = new Uint8Array([0xff, 0xfb, 0x90, 0x00]);
    const bKey1 = 'e'.repeat(64);
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (String(url).includes('/api/tts/boundaries')) {
        return new Response(JSON.stringify({ w: [{ o: 0, d: 300, t: 'one' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return makeMP3Response(mp3, { 'X-TTS-Key': bKey1, 'X-TTS-Boundaries': '1' });
    }));

    const attachedPlayer = new BackendTTS();
    try {
      // Background preload MUST complete without creating any unattached MediaSource.
      await attachedPlayer.preloadMultiple(['<speak>chunk-preloaded</speak>']);
      expect(AttachOnlyMediaSource.instances).toHaveLength(0);
      expect(attachedPlayer.hasAudio('<speak>chunk-preloaded</speak>')).toBe(true);

      // Live playback creates & attaches 1 MediaSource; sourceopen fires via audio.src assignment.
      await attachedPlayer.speak('<speak>chunk-head</speak>', [
        { name: '0', text: 'head', sentenceIndex: 0, weight: 1 },
      ], true, false, 12);
      expect(AttachOnlyMediaSource.instances).toHaveLength(1);
      expect(AttachOnlyMediaSource.instances[0].readyState).toBe('open');
      expect(attachedPlayer.canAppendGapless()).toBe(true);

      // Appending the preloaded chunk consumes it cleanly without creating a second MediaSource.
      const appended = await attachedPlayer.appendGaplessChunk('<speak>chunk-preloaded</speak>', [
        { name: '0', text: 'one', sentenceIndex: 1, weight: 1 },
      ], 12);
      expect(appended).toBe(true);
      expect(AttachOnlyMediaSource.instances).toHaveLength(1);
    } finally {
      attachedPlayer.stop();
      attachedPlayer.clearPreload();
    }
  });
});
