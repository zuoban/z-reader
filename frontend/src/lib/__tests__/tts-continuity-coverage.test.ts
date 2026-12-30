import { Blob as NodeBlob } from 'node:buffer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { ACCESS_GENERATION_KEY } from '@/lib/library-access';
import {
  canUseMP3MediaSource,
  deleteCachedTTSAudio,
  fetchTTSBoundaries,
  fetchTTSBoundariesMeta,
  parseTTSRetryAfter,
  requestTTSAudioSource,
  requestTTSChunkSource,
  retryTTSRequest,
  waitForRetry,
} from '@/lib/tts-request';
import { BackendTTS, backendTTS } from '@/lib/tts';
import { TTSSpeechBuffer } from '@/lib/tts-batch';
import { useTTS } from '@/hooks/useTTS';
import { installTestAudio, TestAudio } from '@/test/tts-audio';
import type { TTSMark } from '@/lib/tts';
import type { ReaderViewHandle } from '@/lib/types';

const makeBlob = (parts: BlobPart[], options?: BlobPropertyBag): Blob =>
  new NodeBlob(parts as ConstructorParameters<typeof NodeBlob>[0], options) as unknown as Blob;

vi.mock('@/lib/api', () => ({ getAuthHeaders: () => ({}), handleAuthResponse: () => {} }));

class MockSourceBuffer extends EventTarget {
  mode: AppendMode = 'segments';
  timestampOffset = 0;
  updating = false;
  ranges: Array<[number, number]> = [];
  durationPerAppend = 12;

  get buffered(): TimeRanges {
    return {
      length: this.ranges.length,
      start: (i: number) => this.ranges[i][0],
      end: (i: number) => this.ranges[i][1],
    };
  }

  appendBuffer(): void {
    const prev = this.ranges.at(-1)?.[1] ?? 0;
    const next = prev + this.durationPerAppend;
    if (this.ranges.length === 0) this.ranges.push([0, next]);
    else this.ranges[this.ranges.length - 1][1] = next;
    this.updating = true;
    queueMicrotask(() => {
      this.updating = false;
      this.dispatchEvent(new Event('updateend'));
    });
  }

  remove(_start: number, end: number): void {
    if (this.ranges.length) this.ranges[0][0] = Math.max(this.ranges[0][0], end);
    this.updating = true;
    queueMicrotask(() => {
      this.updating = false;
      this.dispatchEvent(new Event('updateend'));
    });
  }
}

class MockMediaSource extends EventTarget {
  static isTypeSupported(mime: string): boolean {
    return mime === 'audio/mpeg';
  }

  readyState: ReadyState = 'closed';
  sb: MockSourceBuffer | null = null;
  ended = false;

  constructor() {
    super();
    queueMicrotask(() => {
      this.readyState = 'open';
      this.dispatchEvent(new Event('sourceopen'));
    });
  }

  addSourceBuffer(): SourceBuffer {
    this.sb = new MockSourceBuffer();
    return this.sb as unknown as SourceBuffer;
  }

  endOfStream(): void {
    this.ended = true;
    this.readyState = 'ended';
  }
}

function makeFakeCache() {
  const store = new Map<string, Response>();
  const keyOf = (key: RequestInfo | URL) =>
    typeof key === 'string' ? key : key instanceof URL ? key.href : key.url;
  return {
    store,
    cache: {
      match: vi.fn(async (key: RequestInfo | URL) => store.get(keyOf(key))?.clone()),
      put: vi.fn(async (key: RequestInfo | URL, resp: Response) => {
        store.set(keyOf(key), resp.clone());
      }),
      keys: vi.fn(async () => Array.from(store.keys()).map((url) => ({ url }))),
      delete: vi.fn(async (key: RequestInfo | URL) => store.delete(keyOf(key))),
    },
  };
}

function mp3StreamResponse(bytes = new Uint8Array([0xff, 0xfb, 0x90, 0x00]), headers: Record<string, string> = {}) {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { 'Content-Type': 'audio/mpeg', ...headers } });
}

describe('tts-request streaming, chunk source, and cache cleanup coverage', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    localStorage.removeItem(ACCESS_GENERATION_KEY);
  });

  it('streams audio via requestTTSAudioSource and caches completed blob with boundary metadata', async () => {
    const { store, cache } = makeFakeCache();
    vi.stubGlobal('Blob', NodeBlob);
    vi.stubGlobal('MediaSource', MockMediaSource);
    vi.stubGlobal('caches', { open: vi.fn(async () => cache) });
    expect(canUseMP3MediaSource()).toBe(true);

    const bKey = 'a'.repeat(64);
    const fetchMock = vi.fn().mockResolvedValueOnce(
      mp3StreamResponse(new Uint8Array([0xff, 0xfb, 0x90, 0x01]), {
        'X-TTS-Key': bKey,
        'X-TTS-Boundaries': '1',
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const source = await requestTTSAudioSource('<speak>stream-1</speak>', new AbortController().signal);
    expect(source.kind).toBe('stream');
    if (source.kind !== 'stream') return;
    expect(source.boundaryKey).toBe(bKey);
    expect(source.hasBoundaries).toBe(true);

    const completed = await source.complete;
    expect(completed?.size).toBe(4);
    await vi.waitFor(() => expect(cache.put).toHaveBeenCalledTimes(1));

    // Subsequent call hits client cache blob without hitting fetch.
    const hit = await requestTTSAudioSource('<speak>stream-1</speak>', new AbortController().signal);
    expect(hit).toMatchObject({ kind: 'blob', source: 'client-cache', boundaryKey: bKey, hasBoundaries: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Boundary cache entry is deleted alongside audio entry.
    store.set(`${window.location.origin}/__tts_bounds_cache__/${bKey}`, new Response('{"w":[]}'));
    await deleteCachedTTSAudio('<speak>stream-1</speak>');
    expect(store.size).toBe(0);
  });

  it('handles requestTTSChunkSource for live reader, cache hit, non-MP3 blob, and abort', async () => {
    const { cache } = makeFakeCache();
    vi.stubGlobal('Blob', NodeBlob);
    vi.stubGlobal('caches', { open: vi.fn(async () => cache) });
    const bKey = 'b'.repeat(64);

    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(mp3StreamResponse(new Uint8Array([0xff, 0xfb, 0x90, 0x02]), {
        'X-TTS-Key': bKey,
        'X-TTS-Boundaries': '1',
      }))
      .mockResolvedValueOnce(new Response('RIFFwav', {
        status: 200,
        headers: { 'Content-Type': 'audio/wav' },
      })));

    const live = await requestTTSChunkSource('<speak>chunk-live</speak>', new AbortController().signal);
    expect(live.kind).toBe('reader');
    if (live.kind === 'reader') {
      const read = await live.reader.read();
      expect(read.value?.byteLength).toBe(4);
      live.finalize(new Blob([new Uint8Array([0xff, 0xfb, 0x90, 0x02])], { type: 'audio/mpeg' }));
      live.abort();
      await vi.waitFor(() => expect(cache.put).toHaveBeenCalledTimes(1));
    }

    const cached = await requestTTSChunkSource('<speak>chunk-live</speak>', new AbortController().signal);
    expect(cached).toMatchObject({ kind: 'blob', source: 'client-cache', boundaryKey: bKey });

    const wav = await requestTTSChunkSource('<speak>chunk-wav</speak>', new AbortController().signal);
    expect(wav.kind).toBe('blob');
    if (wav.kind === 'blob') expect(wav.blob.type).toBe('audio/wav');

    // fetchTTSBoundaries handles invalid key, 204, cached hit, and network failure.
    expect(await fetchTTSBoundaries('invalid')).toBeNull();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response(null, { status: 204 })));
    expect(await fetchTTSBoundaries('c'.repeat(64))).toBeNull();
    vi.stubGlobal('fetch', vi.fn().mockRejectedValueOnce(new Error('offline')));
    expect(await fetchTTSBoundaries('d'.repeat(64))).toBeNull();
  });

  it('evicts oldest audio and orphan boundary entries when client cache exceeds cap', async () => {
    const { store, cache } = makeFakeCache();
    vi.stubGlobal('Blob', NodeBlob);
    vi.stubGlobal('caches', { open: vi.fn(async () => cache) });
    for (let i = 0; i < 65; i += 1) {
      const bKey = String(i).padStart(64, '0');
      store.set(`${window.location.origin}/__tts_audio_cache__/${bKey}`, new Response('mp3', {
        headers: { 'Content-Type': 'audio/mpeg', 'X-TTS-Key': bKey },
      }));
      store.set(`${window.location.origin}/__tts_bounds_cache__/${bKey}`, new Response('{"w":[]}'));
    }
    store.set(`${window.location.origin}/__tts_bounds_cache__/${'e'.repeat(64)}`, new Response('{"w":[]}'));
    store.set(`${window.location.origin}/__tts_bounds_cache__/${'f'.repeat(64)}`, new Response('{"w":[]}'));
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(
      new Response('fresh', { status: 200, headers: { 'Content-Type': 'audio/mpeg', 'X-TTS-Cache': 'hit' } }),
    ));
    await requestTTSChunkSource('<speak>evict-trigger</speak>', new AbortController().signal);
    await vi.waitFor(() => expect(store.has(`${window.location.origin}/__tts_bounds_cache__/${'f'.repeat(64)}`)).toBe(false));
  });
});

describe('BackendTTS MSE boundaries, WAV fallback, and non-MSE stream paths', () => {
  beforeEach(() => {
    TestAudio.instances = [];
    installTestAudio();
  });

  afterEach(() => {
    backendTTS.stop();
    backendTTS.clearPreload();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('falls back to playEntry for non-MP3 blobs (audio/wav) even when MediaSource is supported', async () => {
    vi.stubGlobal('MediaSource', MockMediaSource);
    const player = new BackendTTS();
    vi.stubGlobal('fetch', vi.fn(async () => new Response('RIFFwave', {
      status: 200,
      headers: { 'Content-Type': 'audio/wav' },
    })));
    await player.speak('<speak>wav-chunk</speak>', [{ name: '0', text: 'wav', sentenceIndex: 0 }]);
    expect(player.canAppendGapless()).toBe(false);
    expect(await player.appendGaplessChunk('<speak>wav-2</speak>', undefined)).toBe(false);
    expect(TestAudio.instances).toHaveLength(1);
    player.stop();
  });

  it('hydrates live boundaries with progressive backoff and updates gapless segments', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('MediaSource', MockMediaSource);
    const player = new BackendTTS();
    const bKey = 'f'.repeat(64);
    let boundsCalls = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (String(url).includes('/api/tts/boundaries')) {
        boundsCalls += 1;
        return new Response(JSON.stringify({ w: [{ o: 0, d: 200, t: '你好' }] }), {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'Cache-Control': boundsCalls < 2 ? 'no-store' : 'private, max-age=604800, immutable',
          },
        });
      }
      return mp3StreamResponse(new Uint8Array([0xff, 0xfb, 0x90, 0x03]), {
        'X-TTS-Key': bKey,
        'X-TTS-Boundaries': '1',
      });
    }));

    const onMarks = vi.fn();
    player.onMarkChangeCallback(onMarks);
    await player.speak('<speak>你好</speak>', [
      { name: '0', text: '你好', sentenceIndex: 0, weight: 1 },
    ], true, false, 12);
    expect(player.hasAudioOrInFlight('<speak>你好</speak>')).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    expect(boundsCalls).toBeGreaterThanOrEqual(1);
    expect(player.hasGaplessSession()).toBe(true);
    player.pause();
    expect(player.hasGaplessSession()).toBe(true);
    player.finishGapless();
    player.stop();
  });

  it('supports appendGaplessChunk failure recovery and cached blob appends', async () => {
    vi.stubGlobal('MediaSource', MockMediaSource);
    const player = new BackendTTS();
    const failCb = vi.fn();
    player.onGaplessAppendFailedCallback(failCb);
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(mp3StreamResponse())
      .mockResolvedValueOnce(mp3StreamResponse())
      .mockRejectedValueOnce(new Error('network boom')));

    await player.speak('<speak>c0</speak>', [{ name: '0', text: 'c0', sentenceIndex: 0 }], true, false, 12);
    await player.preloadMultiple(['<speak>c1</speak>']);
    expect(await player.appendGaplessChunk('<speak>c1</speak>', [{ name: '0', text: 'c1', sentenceIndex: 1 }], 12)).toBe(true);
    expect(await player.appendGaplessChunk('<speak>c2-fail</speak>', [{ name: '0', text: 'c2', sentenceIndex: 2 }], 12)).toBe(false);
    expect(failCb).toHaveBeenCalledWith('<speak>c2-fail</speak>', false);
    player.stop();
  });

  it('exercises useTTS gapless segment advance, backward swap, and append-failed fallback', async () => {
    vi.stubGlobal('MediaSource', MockMediaSource);
    vi.stubGlobal('fetch', vi.fn(async () => mp3StreamResponse()));
    const sentences = [
      { text: '甲'.repeat(48), ssml: '<speak>chunk-zero</speak>', cfi: 'cfi-0', sectionIndex: 0, words: [] },
      { text: '乙'.repeat(120), ssml: '<speak>chunk-one</speak>', cfi: 'cfi-1', sectionIndex: 0, words: [] },
      { text: '丙'.repeat(120), ssml: '<speak>chunk-two</speak>', cfi: 'cfi-2', sectionIndex: 0, words: [] },
    ];
    const view: ReaderViewHandle = {
      mode: 'reflow',
      book: { metadata: { title: 'Gapless Book', author: '' }, toc: [] },
      renderer: {
        getContents: () => [],
        scrollToAnchor: vi.fn(),
        clearHighlight: vi.fn(),
        next: vi.fn(),
        prev: vi.fn(),
        page: 1,
        pages: 1,
      },
      lastLocation: { cfi: 'cfi-0' },
      getTTSSentences: async function* () {
        for (const s of sentences) yield s;
      },
      resolveCFI: undefined,
      goTo: vi.fn(),
      goToFraction: vi.fn(),
      prev: vi.fn(),
      next: vi.fn(),
      close: vi.fn(),
    };
    const viewRef = { current: view };
    const { result, unmount } = renderHook(() => useTTS({ viewRef, bookId: 'gapless-book' }));
    await act(() => result.current.start());
    await waitFor(() => expect(result.current.state).toBe('playing'));
    const audio = TestAudio.instances[0];
    // Give queued gapless append microtasks a tick.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    // Cross into chunk 1 then jump back to chunk 0 to cover forward & backward segment handlers.
    await act(async () => {
      audio.tick(12.5);
    });
    await act(async () => {
      audio.tick(1.0);
    });
    unmount();
  });

  it('covers tts-request streaming error, abort, empty stream, and boundary cache branches', async () => {
    vi.stubGlobal('Blob', NodeBlob);
    const { store, cache } = makeFakeCache();
    vi.stubGlobal('caches', { open: vi.fn(async () => cache) });

    // 1. MediaSource open synchronously with addSourceBuffer throwing.
    class ThrowingMediaSource extends EventTarget {
      static isTypeSupported = () => true;
      readyState: ReadyState = 'open';
      addSourceBuffer() { throw new Error('unsupported'); }
      endOfStream() { this.readyState = 'ended'; }
    }
    vi.stubGlobal('MediaSource', ThrowingMediaSource);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(mp3StreamResponse()));
    const failedInit = await requestTTSAudioSource('<speak>throw-sb</speak>', new AbortController().signal);
    expect(failedInit.kind).toBe('stream');
    if (failedInit.kind === 'stream') expect(await failedInit.complete).toBeNull();

    // 2. Empty stream resolves null; reader error resolves null; abort cancels stream.
    vi.stubGlobal('MediaSource', MockMediaSource);
    const emptyBody = new ReadableStream<Uint8Array>({ start(c) { c.close(); } });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(
      new Response(emptyBody, { status: 200, headers: { 'Content-Type': 'audio/mpeg' } }),
    ));
    const emptySrc = await requestTTSAudioSource('<speak>empty-stream</speak>', new AbortController().signal);
    if (emptySrc.kind === 'stream') expect(await emptySrc.complete).toBeNull();

    const errBody = new ReadableStream<Uint8Array>({ start(c) { c.error(new Error('boom')); } });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(
      new Response(errBody, { status: 200, headers: { 'Content-Type': 'audio/mpeg' } }),
    ));
    const errSrc = await requestTTSAudioSource('<speak>err-stream</speak>', new AbortController().signal);
    if (errSrc.kind === 'stream') expect(await errSrc.complete).toBeNull();

    const abortCtrl = new AbortController();
    const pendingBody = new ReadableStream<Uint8Array>({
      start(c) {
        setTimeout(() => {
          try { c.enqueue(new Uint8Array([0xff, 0xfb, 0x90, 0x00])); } catch { /* cancelled */ }
        }, 5);
      },
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(
      new Response(pendingBody, { status: 200, headers: { 'Content-Type': 'audio/mpeg' } }),
    ));
    const abortSrc = await requestTTSAudioSource('<speak>abort-stream</speak>', abortCtrl.signal);
    abortCtrl.abort();
    if (abortSrc.kind === 'stream') {
      abortSrc.abort();
      expect(await abortSrc.complete).toBeNull();
    }

    // 3. fetchTTSBoundaries hits cache and handles corrupt/error cache reads.
    const cachedKey = '1'.repeat(64);
    store.set(`${window.location.origin}/__tts_bounds_cache__/${cachedKey}`, new Response(JSON.stringify({ w: [{ o: 0, d: 10, t: 'ok' }] })));
    expect(await fetchTTSBoundaries(cachedKey)).toEqual({ w: [{ o: 0, d: 10, t: 'ok' }] });
    store.set(`${window.location.origin}/__tts_bounds_cache__/${'2'.repeat(64)}`, new Response('not-json'));
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response('', { status: 200 })));
    expect(await fetchTTSBoundaries('2'.repeat(64))).toBeNull();

    // 4. Empty cached audio blob falls through to network; cache.open throwing is swallowed.
    vi.stubGlobal('caches', { open: vi.fn(async () => { throw new Error('quota'); }) });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(
      new Response(new Uint8Array([0xff, 0xfb, 0x90, 0x00]), { status: 200, headers: { 'Content-Type': 'audio/mpeg', 'X-TTS-Cache': 'hit' } }),
    ));
    const fallbackNet = await requestTTSChunkSource('<speak>cache-throw</speak>', new AbortController().signal);
    expect(fallbackNet.kind).toBe('blob');
    await deleteCachedTTSAudio('<speak>cache-throw</speak>');
  });

  it('covers BackendTTS live boundary retry timer, appendGaplessChunk cached/reader/error, and non-MSE boundary hits', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('MediaSource', MockMediaSource);
    const player = new BackendTTS();
    const bKey = '3'.repeat(64);
    let boundsHit = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (String(url).includes('/api/tts/boundaries')) {
        boundsHit += 1;
        return new Response(JSON.stringify({ w: [{ o: 0, d: 100, t: 'a' }] }), {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'Cache-Control': boundsHit < 3 ? 'no-store' : 'private, immutable',
          },
        });
      }
      return mp3StreamResponse(new Uint8Array([0xff, 0xfb, 0x90, 0x01]), {
        'X-TTS-Key': bKey,
        'X-TTS-Boundaries': '1',
      });
    }));

    player.setPlaybackRate(1.25);
    expect(player.seekToSentence(0)).toBe(false);
    await player.speak('<speak>live-0</speak>', [{ name: '0', text: 'a', sentenceIndex: 0 }], true, false, 12);
    // Drive progressive backoff retry timers (400ms, 800ms).
    await vi.advanceTimersByTimeAsync(1500);
    expect(boundsHit).toBeGreaterThanOrEqual(2);

    // Append live reader chunk with boundaries + complete it.
    expect(await player.appendGaplessChunk('<speak>live-1</speak>', [{ name: '0', text: 'a', sentenceIndex: 1 }], 12)).toBe(true);
    await vi.advanceTimersByTimeAsync(500);
    // Oversized SSML returns false immediately.
    expect(await player.appendGaplessChunk('<speak>' + 'x'.repeat(40000) + '</speak>', undefined)).toBe(false);
    player.stop();
  });

  it('covers useTTS gapless retry, exhausted finish, forward/backward segment swap, and cross-chunk jump', async () => {
    vi.useRealTimers();
    let onSeg: ((ssml: string, marks: TTSMark[]) => void) | null = null;
    let onReady: (() => void) | null = null;
    let onFail: ((ssml: string, partial: boolean) => void) | null = null;
    let appendResult = true;
    const finishSpy = vi.spyOn(backendTTS, 'finishGapless').mockImplementation(() => {});
    const canAppendSpy = vi.spyOn(backendTTS, 'canAppendGapless').mockReturnValue(true);
    const hasOrInFlightSpy = vi.spyOn(backendTTS, 'hasAudioOrInFlight').mockReturnValue(true);
    const appendSpy = vi.spyOn(backendTTS, 'appendGaplessChunk').mockImplementation(async () => appendResult);
    const segSpy = vi.spyOn(backendTTS, 'onSegmentChangeCallback').mockImplementation((cb) => { onSeg = cb; });
    const readySpy = vi.spyOn(backendTTS, 'onGaplessReadyCallback').mockImplementation((cb) => { onReady = cb; });
    const failSpy = vi.spyOn(backendTTS, 'onGaplessAppendFailedCallback').mockImplementation((cb) => { onFail = cb; });
    vi.stubGlobal('fetch', vi.fn(async () => new Response('RIFFwav', { status: 200, headers: { 'Content-Type': 'audio/wav' } })));

    const sentences = Array.from({ length: 6 }, (_, i) => {
      const text = i === 0 ? '甲'.repeat(48) : '乙'.repeat(120);
      return { text, ssml: `<speak>${text}</speak>`, cfi: `cfi-${i}`, sectionIndex: 0, words: [] };
    });
    const view: ReaderViewHandle = {
      mode: 'reflow',
      book: { metadata: { title: 'Spy Book', author: '' }, toc: [] },
      renderer: {
        getContents: () => [],
        scrollToAnchor: vi.fn(),
        clearHighlight: vi.fn(),
        next: vi.fn(),
        prev: vi.fn(),
        page: 1,
        pages: 1,
      },
      lastLocation: { cfi: 'cfi-0' },
      getTTSSentences: async function* () { for (const s of sentences) yield s; },
      resolveCFI: undefined,
      goTo: vi.fn(),
      goToFraction: vi.fn(),
      prev: vi.fn(),
      next: vi.fn(),
      close: vi.fn(),
    };
    try {
      localStorage.removeItem('z-reader-tts-diagnostics');
      const viewRef = { current: view };
      const { result, unmount } = renderHook(() => useTTS({ viewRef, bookId: 'spy-book' }));
      await act(() => result.current.start());
      await waitFor(() => expect(appendSpy).toHaveBeenCalled());
      const firstAppendedSSML = appendSpy.mock.calls[0][0];

      // Simulate onGaplessAppendFailed (no partial bytes -> requeue), then retry with appendResult=false.
      act(() => { onFail?.(firstAppendedSSML, false); });
      appendResult = false;
      act(() => { onReady?.(); });
      await act(async () => { await Promise.resolve(); });
      appendResult = true;
      act(() => { onReady?.(); });
      await act(async () => { await Promise.resolve(); });

      // Simulate forward segment transitions past playedChunksRef cap (4), then backward swap.
      for (const call of appendSpy.mock.calls) {
        act(() => { onSeg?.(call[0], []); });
        await act(async () => { await Promise.resolve(); });
      }
      act(() => { onSeg?.(firstAppendedSSML, []); });
      act(() => { onFail?.(firstAppendedSSML, true); });
      act(() => { onSeg?.(firstAppendedSSML, []); });

      // Cross-chunk fast path on next() with hasAudioOrInFlight returning true.
      await act(async () => { await result.current.next(); });
      unmount();
    } finally {
      finishSpy.mockRestore();
      canAppendSpy.mockRestore();
      hasOrInFlightSpy.mockRestore();
      appendSpy.mockRestore();
      segSpy.mockRestore();
      readySpy.mockRestore();
      failSpy.mockRestore();
    }
  });

  it('closes final coverage gaps in tts-request, tts, and useTTS', async () => {
    vi.stubGlobal('Blob', NodeBlob);
    const { store, cache } = makeFakeCache();
    vi.stubGlobal('caches', { open: vi.fn(async () => cache) });

    // tts-request: empty cached blob, oversize write, empty response.body fallback,
    // client-cache hit with non-empty blob, abort before read, updating sourceBuffer,
    // generation change mid-stream, and delete/retry branches.
    store.set(`${window.location.origin}/__tts_bounds_cache__/${'4'.repeat(64)}`, new Response(JSON.stringify({ x: 1 })));
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ x: 1 }), { status: 200 })));
    expect(await fetchTTSBoundaries('4'.repeat(64))).toBeNull();

    // Non-body response falls back to blob path in requestTTSAudioSource and requestTTSChunkSource.
    vi.stubGlobal('MediaSource', MockMediaSource);
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce({ ok: true, status: 200, headers: new Headers({ 'Content-Type': 'audio/mpeg' }), body: null, blob: async () => makeBlob(['mp3'], { type: 'audio/mpeg' }) })
      .mockResolvedValueOnce({ ok: true, status: 200, headers: new Headers({ 'Content-Type': 'audio/mpeg' }), body: null, blob: async () => makeBlob(['mp3'], { type: 'audio/mpeg' }) }));
    expect((await requestTTSAudioSource('<speak>nobody-1</speak>', new AbortController().signal)).kind).toBe('blob');
    expect((await requestTTSChunkSource('<speak>nobody-2</speak>', new AbortController().signal)).kind).toBe('blob');

    // Empty cached audio entry is ignored and refetched; requestTTSChunkSource abort listener fires cleanly.
    const emptyCtrl = new AbortController();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(mp3StreamResponse()));
    const rSrc = await requestTTSChunkSource('<speak>abort-reader</speak>', emptyCtrl.signal);
    emptyCtrl.abort();
    expect(rSrc.kind).toBe('reader');

    // Mid-stream abort right after receiving first byte + generation rotation mid-stream.
    let pushNext!: () => void;
    const gatedStream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array([0xff, 0xfb, 0x90, 0x00]));
        pushNext = () => { try { c.enqueue(new Uint8Array([0xff, 0xfb, 0x90, 0x01])); c.close(); } catch { /* closed */ } };
      },
    });
    const midCtrl = new AbortController();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(
      new Response(gatedStream, { status: 200, headers: { 'Content-Type': 'audio/mpeg' } }),
    ));
    const midSrc = await requestTTSAudioSource('<speak>mid-gen</speak>', midCtrl.signal);
    if (midSrc.kind === 'stream') {
      await new Promise((r) => setTimeout(r, 10));
      localStorage.setItem(ACCESS_GENERATION_KEY, 'rotated');
      pushNext();
      expect(await midSrc.complete).toBeNull();
    }
    localStorage.removeItem(ACCESS_GENERATION_KEY);

    // Wait for MediaSource close before endOfStream during stream pump.
    class ClosingSoonMS extends EventTarget {
      static isTypeSupported = () => true;
      readyState: ReadyState = 'open';
      addSourceBuffer() {
        const sb = new MockSourceBuffer();
        sb.updating = true;
        setTimeout(() => {
          this.readyState = 'ended';
          sb.updating = false;
          sb.dispatchEvent(new Event('updateend'));
        }, 5);
        return sb as unknown as SourceBuffer;
      }
      endOfStream() { this.readyState = 'ended'; }
    }
    vi.stubGlobal('MediaSource', ClosingSoonMS);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(mp3StreamResponse()));
    const closingSrc = await requestTTSAudioSource('<speak>closing-ms</speak>', new AbortController().signal);
    if (closingSrc.kind === 'stream') expect(await closingSrc.complete).toBeNull();

    // Also cover non-empty cached entry with invalid JSON + abort error in read.
    vi.stubGlobal('MediaSource', MockMediaSource);
    const cachePutSpy = cache.put;
    cachePutSpy.mockRejectedValueOnce(new Error('put fail'));
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(
      new Response(makeBlob(['ok'], { type: 'audio/mpeg' }), { status: 200, headers: { 'Content-Type': 'audio/mpeg', 'X-TTS-Cache': 'hit' } }),
    ));
    await requestTTSAudioSource('<speak>put-fail</speak>', new AbortController().signal);
    await vi.waitFor(() => expect(cachePutSpy).toHaveBeenCalled());
    await Promise.resolve();

    // BackendTTS: dev logMetric, oversized speak(), clearStreamBoundsTimer(),
    // appendGaplessChunk cached blob with startTimesSec, abort during fetchChunkSource,
    // non-MSE client-cache hit with boundaryKey, and hydrateBoundaries polling timer firing.
    vi.useFakeTimers();
    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'development';
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
    try {
      const player = new BackendTTS();
      await expect(player.speak('<speak>' + 'z'.repeat(40000) + '</speak>')).rejects.toThrow();

      // Slow pending live boundary poll fires timer and retries recursively.
      let poll = 0;
      const bKey = '5'.repeat(64);
      vi.stubGlobal('fetch', vi.fn(async (url: string) => {
        if (String(url).includes('/api/tts/boundaries')) {
          poll += 1;
          return new Response(JSON.stringify({ w: [{ o: 0, d: 200, t: 'hi' }] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
          });
        }
        const neverEnding = new ReadableStream<Uint8Array>({
          start(c) { c.enqueue(new Uint8Array([0xff, 0xfb, 0x90, 0x00])); },
        });
        return new Response(neverEnding, {
          status: 200,
          headers: { 'Content-Type': 'audio/mpeg', 'X-TTS-Key': bKey, 'X-TTS-Boundaries': '1' },
        });
      }));
      await player.speak('<speak>hi</speak>', [{ name: '0', text: 'hi', sentenceIndex: 0 }], true, false, 12);
      await vi.advanceTimersByTimeAsync(2000);
      expect(poll).toBeGreaterThanOrEqual(2);

      // Cached blob append via appendGaplessChunk (with preloaded entry & boundaryKey).
      vi.stubGlobal('fetch', vi.fn(async () => new Response(
        makeBlob([new Uint8Array([0xff, 0xfb, 0x90, 0x05])], { type: 'audio/mpeg' }),
        { status: 200, headers: { 'Content-Type': 'audio/mpeg', 'X-TTS-Cache': 'hit', 'X-TTS-Key': bKey, 'X-TTS-Boundaries': '1' } },
      )));
      await player.preloadMultiple(['<speak>pre-blob</speak>']);
      expect(await player.appendGaplessChunk('<speak>pre-blob</speak>', [{ name: '0', text: 'hi', sentenceIndex: 1 }], 12)).toBe(true);
      await player.speak('<speak>pre-blob</speak>', [{ name: '0', text: 'hi', sentenceIndex: 1 }], true, false, 12);

      // Stop while fetchChunkSource is in-flight hits controller.signal.aborted branch.
      let resolvePending: ((r: Response) => void) | undefined;
      vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((r) => { resolvePending = r; })));
      const abortedAppend = player.appendGaplessChunk('<speak>aborted-append</speak>', [{ name: '0', text: 'x', sentenceIndex: 2 }], 12);
      await vi.advanceTimersByTimeAsync(0);
      await Promise.resolve();
      player.stop();
      resolvePending?.(mp3StreamResponse());
      expect(await abortedAppend).toBe(false);

      // Non-MSE path fetching blob with client-cache hit + boundaryKey.
      vi.stubGlobal('MediaSource', undefined);
      const nonMse = new BackendTTS();
      vi.stubGlobal('fetch', vi.fn(async (url: string) => {
        if (String(url).includes('/api/tts/boundaries')) {
          return new Response(JSON.stringify({ w: [{ o: 0, d: 100, t: 'hi' }] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json', 'Cache-Control': 'private, immutable' },
          });
        }
        return new Response(makeBlob(['mp3'], { type: 'audio/mpeg' }), {
          status: 200,
          headers: { 'Content-Type': 'audio/mpeg', 'X-TTS-Key': bKey, 'X-TTS-Boundaries': '1' },
        });
      }));
      await nonMse.speak('<speak>non-mse-b</speak>', [{ name: '0', text: 'hi', sentenceIndex: 0 }]);
      await vi.advanceTimersByTimeAsync(100);
      await nonMse.speak('<speak>non-mse-b</speak>', [{ name: '0', text: 'hi', sentenceIndex: 0 }]);
      await vi.advanceTimersByTimeAsync(100);
      nonMse.stop();
    } finally {
      infoSpy.mockRestore();
      process.env.NODE_ENV = prevEnv;
      vi.useRealTimers();
    }
  });

  it('hits remaining edge branches in tts-request, tts, and useTTS', async () => {
    vi.stubGlobal('Blob', NodeBlob);
    const { store, cache } = makeFakeCache();
    vi.stubGlobal('caches', { open: vi.fn(async () => cache) });

    // tts-request: retry helpers (unsafe integer, abort during wait, pre/post abort).
    expect(parseTTSRetryAfter('99999999999999999')).toBe(0);
    const waitCtrl = new AbortController();
    const waitPromise = waitForRetry(1000, waitCtrl.signal);
    waitCtrl.abort();
    await expect(waitPromise).rejects.toMatchObject({ name: 'AbortError' });

    const preAborted = new AbortController();
    preAborted.abort();
    await expect(retryTTSRequest(async () => 'ok', { signal: preAborted.signal }))
      .rejects.toMatchObject({ name: 'AbortError' });

    const postAborted = new AbortController();
    await expect(retryTTSRequest(async () => {
      postAborted.abort();
      return 'late';
    }, { signal: postAborted.signal })).rejects.toMatchObject({ name: 'AbortError' });

    // fetchTTSBoundariesMeta returns null if access generation rotates mid-request.
    vi.stubGlobal('fetch', vi.fn(async () => {
      localStorage.setItem(ACCESS_GENERATION_KEY, 'gen-rotated-bounds');
      return new Response(JSON.stringify({ w: [{ o: 0, d: 10, t: 'a' }] }), { status: 200 });
    }));
    expect(await fetchTTSBoundariesMeta('9'.repeat(64))).toBeNull();
    localStorage.removeItem(ACCESS_GENERATION_KEY);

    // readClientCachedAudio: empty cached blob returns null; keyUrl disappearing returns null.
    const emptyKeySsml = '<speak>empty-cache-blob</speak>';
    const digest = await crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(`audio-16khz-32kbitrate-mono-mp3\0${emptyKeySsml}`),
    );
    const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
    store.set(`${window.location.origin}/__tts_audio_cache__/${hex}`, new Response('', {
      headers: { 'Content-Type': 'audio/mpeg' },
    }));
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(
      new Response(makeBlob(['ok'], { type: 'audio/mpeg' }), {
        status: 200,
        headers: { 'Content-Type': 'audio/mpeg', 'X-TTS-Cache': 'hit' },
      }),
    ));
    expect(await requestTTSChunkSource(emptyKeySsml, new AbortController().signal)).toMatchObject({ kind: 'blob', source: 'network' });
    await vi.waitFor(() => expect(cache.put).toHaveBeenCalledTimes(1));

    // writeClientCachedAudio ignores blobs > 8 MiB.
    const oversizeSsml = '<speak>oversize-cache</speak>';
    const oversizeDigest = await crypto.subtle.digest(
      'SHA-256',
      new TextEncoder().encode(`audio-16khz-32kbitrate-mono-mp3\0${oversizeSsml}`),
    );
    const oversizeHex = Array.from(new Uint8Array(oversizeDigest), (b) => b.toString(16).padStart(2, '0')).join('');
    const bigBlob = makeBlob([new Uint8Array(8 * 1024 * 1024 + 1)], { type: 'audio/mpeg' });
    cache.put.mockClear();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(
      new Response(bigBlob, { status: 200, headers: { 'Content-Type': 'audio/mpeg', 'X-TTS-Cache': 'hit' } }),
    ));
    await requestTTSChunkSource(oversizeSsml, new AbortController().signal);
    await new Promise((r) => setTimeout(r, 0));
    expect(cache.put.mock.calls.some(([url]) => String(url).includes(oversizeHex))).toBe(false);

    // Flip crypto.subtle on second read to cover readClientCachedAudio !keyUrl guard.
    const realCrypto = globalThis.crypto;
    let subtleReads = 0;
    const flakyCrypto = Object.create(realCrypto, {
      subtle: {
        get() {
          subtleReads += 1;
          return subtleReads === 1 ? realCrypto.subtle : undefined;
        },
      },
    });
    vi.stubGlobal('crypto', flakyCrypto);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(
      new Response(makeBlob(['ok'], { type: 'audio/mpeg' }), {
        status: 200,
        headers: { 'Content-Type': 'audio/mpeg', 'X-TTS-Cache': 'hit' },
      }),
    ));
    await requestTTSChunkSource('<speak>flaky-subtle</speak>', new AbortController().signal);
    vi.stubGlobal('crypto', realCrypto);

    // requestTTSChunkSource abort invokes reader.cancel().catch(() => {}).
    const rejectReader = {
      read: vi.fn(async () => ({ done: true, value: undefined })),
      cancel: vi.fn(async () => { throw new Error('cancel rejected'); }),
    };
    const abortReaderCtrl = new AbortController();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: new Headers({ 'Content-Type': 'audio/mpeg' }),
      body: { getReader: () => rejectReader },
      bodyUsed: false,
    }));
    await requestTTSChunkSource('<speak>reject-cancel</speak>', abortReaderCtrl.signal);
    abortReaderCtrl.abort();
    await Promise.resolve();
    expect(rejectReader.cancel).toHaveBeenCalledTimes(1);

    // createStreamingAudioSource: zero-byte chunk skipped + abort before sourceopen.
    vi.stubGlobal('MediaSource', MockMediaSource);
    const zeroFirst = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array(0));
        c.enqueue(new Uint8Array([0xff, 0xfb, 0x90, 0x00]));
        c.close();
      },
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(
      new Response(zeroFirst, { status: 200, headers: { 'Content-Type': 'audio/mpeg' } }),
    ));
    const zeroSrc = await requestTTSAudioSource('<speak>zero-first</speak>', new AbortController().signal);
    if (zeroSrc.kind === 'stream') expect((await zeroSrc.complete)?.size).toBe(4);

    // Abort before sourceopen hits pre-read aborted guard in runPump.
    class DelayedMediaSource extends EventTarget {
      static isTypeSupported = (mime: string) => mime === 'audio/mpeg';
      readyState: ReadyState = 'closed';
      constructor() {
        super();
        setTimeout(() => {
          this.readyState = 'open';
          this.dispatchEvent(new Event('sourceopen'));
        }, 5);
      }
      addSourceBuffer() { return new MockSourceBuffer() as unknown as SourceBuffer; }
      endOfStream() { this.readyState = 'ended'; }
    }
    vi.stubGlobal('MediaSource', DelayedMediaSource);
    const preReadCtrl = new AbortController();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(mp3StreamResponse()));
    const preReadSrc = await requestTTSAudioSource('<speak>pre-read-abort</speak>', preReadCtrl.signal);
    preReadCtrl.abort();
    if (preReadSrc.kind === 'stream') expect(await preReadSrc.complete).toBeNull();
    vi.stubGlobal('MediaSource', MockMediaSource);

    // BackendTTS: cached WAV in appendGaplessChunk returns false, client-cache hits for
    // both MSE and non-MSE speak(), promoteInFlight cancellation, pause-during-speak
    // cancellation with reader.abort(), waitForInFlight cancellation, and
    // appendGaplessChunk error/abort/null-segId paths.
    const player = new BackendTTS();
    vi.stubGlobal('MediaSource', MockMediaSource);
    const wavSsml = '<speak>cached-wav-gapless</speak>';
    vi.stubGlobal('fetch', vi.fn(async () => new Response('RIFFwave', {
      status: 200,
      headers: { 'Content-Type': 'audio/wav' },
    })));
    await player.preloadMultiple([wavSsml]);
    // Open a gapless session with MP3 first.
    vi.stubGlobal('fetch', vi.fn(async () => mp3StreamResponse()));
    await player.speak('<speak>session-head</speak>', [{ name: '0', text: 'head', sentenceIndex: 0 }], true, false, 12);
    expect(await player.appendGaplessChunk(wavSsml, [{ name: '0', text: 'w', sentenceIndex: 1 }], 12)).toBe(false);

    // Preload MP3 blob then append via cached branch and wait for onChunkCompleted.
    const cachedMp3 = '<speak>cached-mp3-gapless</speak>';
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      makeBlob([new Uint8Array([0xff, 0xfb, 0x90, 0x09])], { type: 'audio/mpeg' }),
      { status: 200, headers: { 'Content-Type': 'audio/mpeg', 'X-TTS-Cache': 'hit' } },
    )));
    await player.preloadMultiple([cachedMp3]);
    expect(await player.appendGaplessChunk(cachedMp3, [{ name: '0', text: 'm', sentenceIndex: 2 }], 12)).toBe(true);
    await new Promise((r) => setTimeout(r, 10));

    // promoteInFlight in speak() + client-cache hit in MSE speak().
    let resolveInFlight!: (r: Response) => void;
    const promoteSsml = '<speak>promote-me</speak>';
    vi.stubGlobal('fetch', vi.fn()
      .mockImplementationOnce(() => new Promise<Response>((r) => { resolveInFlight = r; }))
      .mockResolvedValueOnce(mp3StreamResponse()));
    const preloadP = player.preloadMultiple([promoteSsml]);
    await vi.waitFor(() => expect(resolveInFlight).toBeDefined());
    await player.speak(promoteSsml, [{ name: '0', text: 'p', sentenceIndex: 3 }], true, false, 12);
    resolveInFlight(new Response(makeBlob(['x'], { type: 'audio/mpeg' }), { status: 200 }));
    await preloadP;

    const mseCacheSsml = '<speak>mse-client-cache-hit</speak>';
    const putsBeforeMse = cache.put.mock.calls.length;
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response(
      makeBlob([new Uint8Array([0xff, 0xfb, 0x90, 0x0a])], { type: 'audio/mpeg' }),
      { status: 200, headers: { 'Content-Type': 'audio/mpeg', 'X-TTS-Cache': 'hit' } },
    )));
    await player.speak(mseCacheSsml, [{ name: '0', text: 'c', sentenceIndex: 4 }], true, false, 12);
    await vi.waitFor(() => expect(cache.put.mock.calls.length).toBeGreaterThan(putsBeforeMse));
    player.clearPreload();
    await player.speak(mseCacheSsml, [{ name: '0', text: 'c', sentenceIndex: 4 }], true, false, 12);

    // Pause while second MSE speak() is fetching reader keeps controller live but bumps
    // requestId -> triggers readerSource.abort() and AbortError.
    let resolveSecondSpeak: ((r: Response) => void) | undefined;
    vi.stubGlobal('fetch', vi.fn().mockImplementationOnce(
      () => new Promise<Response>((r) => { resolveSecondSpeak = r; }),
    ));
    const cancelledSpeak = player.speak('<speak>pause-mid-speak</speak>', [{ name: '0', text: 'x', sentenceIndex: 5 }], true, false, 12);
    await vi.waitFor(() => expect(resolveSecondSpeak).toBeDefined());
    player.pause();
    resolveSecondSpeak?.(mp3StreamResponse());
    await expect(cancelledSpeak).rejects.toMatchObject({ name: 'AbortError' });

    // appendGaplessChunk: clear gapless session via finishGapless after fetch resolves
    // (hits aborted/!canAppendGapless reader cleanup) and force append returning null.
    let resolveFinishAfter: ((r: Response) => void) | undefined;
    vi.stubGlobal('fetch', vi.fn().mockImplementationOnce(
      () => new Promise<Response>((r) => { resolveFinishAfter = r; }),
    ));
    const afterFinish = player.appendGaplessChunk('<speak>finish-during-fetch</speak>', [{ name: '0', text: 'f', sentenceIndex: 6 }], 12);
    await vi.waitFor(() => expect(resolveFinishAfter).toBeDefined());
    player.finishGapless();
    resolveFinishAfter?.(mp3StreamResponse());
    expect(await afterFinish).toBe(false);

    // Trigger onGaplessAppendFailed callback forwarding inside BackendTTS via throwing reader.
    const failSpy = vi.fn();
    player.onGaplessAppendFailedCallback(failSpy);
    vi.stubGlobal('fetch', vi.fn(async () => mp3StreamResponse()));
    await player.speak('<speak>throw-reader-head</speak>', [{ name: '0', text: 'h', sentenceIndex: 0 }], true, false, 12);
    const badBody = new ReadableStream<Uint8Array>({ start(c) { c.error(new Error('mid-stream err')); } });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(
      new Response(badBody, { status: 200, headers: { 'Content-Type': 'audio/mpeg' } }),
    ));
    await player.appendGaplessChunk('<speak>throw-reader-seg</speak>', [{ name: '0', text: 't', sentenceIndex: 1 }], 12);
    await new Promise((r) => setTimeout(r, 20));
    expect(failSpy).toHaveBeenCalled();

    // Non-MSE client-cache hit + waitForInFlight cancelled by stop().
    player.stop();
    vi.stubGlobal('MediaSource', undefined);
    const nonMse = new BackendTTS();
    const nonMseCacheSsml = '<speak>non-mse-cache-hit</speak>';
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response(
      makeBlob([new Uint8Array([0xff, 0xfb, 0x90, 0x0b])], { type: 'audio/mpeg' }),
      { status: 200, headers: { 'Content-Type': 'audio/mpeg', 'X-TTS-Cache': 'hit' } },
    )));
    const putsBeforeNonMse = cache.put.mock.calls.length;
    await nonMse.speak(nonMseCacheSsml, [{ name: '0', text: 'n', sentenceIndex: 0 }]);
    await vi.waitFor(() => expect(cache.put.mock.calls.length).toBeGreaterThan(putsBeforeNonMse));
    nonMse.clearPreload();
    await nonMse.speak(nonMseCacheSsml, [{ name: '0', text: 'n', sentenceIndex: 0 }]);
    nonMse.stop();

    // Non-MSE waitForInFlight interrupted by stop().
    let resolveSlowPreload: ((r: Response) => void) | undefined;
    const waitSsml = '<speak>wait-cancel</speak>';
    vi.stubGlobal('fetch', vi.fn().mockImplementationOnce(
      () => new Promise<Response>((r) => { resolveSlowPreload = r; }),
    ));
    const slowP = nonMse.preloadMultiple([waitSsml]);
    await vi.waitFor(() => expect(resolveSlowPreload).toBeDefined());
    const waitSpeak = nonMse.speak(waitSsml, [{ name: '0', text: 'w', sentenceIndex: 0 }]);
    const stopped = expect(waitSpeak).rejects.toMatchObject({ name: 'AbortError' });
    await new Promise((r) => setTimeout(r, 5));
    nonMse.stop();
    resolveSlowPreload?.(new Response(makeBlob(['ok'], { type: 'audio/mpeg' }), { status: 200 }));
    await Promise.all([slowP, stopped]);

    // appendGaplessChunk null segId path + cached blob null segId path.
    vi.stubGlobal('MediaSource', MockMediaSource);
    const nullPlayer = new BackendTTS();
    const internalPlayer = (nullPlayer as unknown as {
      player: { appendGaplessChunk: () => number | null; hasGaplessSession: () => boolean };
    }).player;
    const hasSpy = vi.spyOn(internalPlayer, 'hasGaplessSession').mockReturnValue(true);
    const appendNullSpy = vi.spyOn(internalPlayer, 'appendGaplessChunk').mockReturnValue(null);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(mp3StreamResponse()));
    expect(await nullPlayer.appendGaplessChunk('<speak>null-seg-reader</speak>', undefined, 12)).toBe(false);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response(
      makeBlob([new Uint8Array([0xff, 0xfb, 0x90, 0x0c])], { type: 'audio/mpeg' }),
      { status: 200, headers: { 'Content-Type': 'audio/mpeg', 'X-TTS-Cache': 'hit' } },
    )));
    await nullPlayer.preloadMultiple(['<speak>null-seg-blob</speak>']);
    expect(await nullPlayer.appendGaplessChunk('<speak>null-seg-blob</speak>', undefined, 12)).toBe(false);
    hasSpy.mockRestore();
    appendNullSpy.mockRestore();
    nullPlayer.stop();
  });

  it('covers useTTS multi-slice backward jump, cross-chunk fast path, and gapless retry edge cases', async () => {
    vi.useRealTimers();
    let onSeg: ((ssml: string, marks: TTSMark[]) => void) | null = null;
    let onReady: (() => void) | null = null;
    let onFail: ((ssml: string, partial: boolean) => void) | null = null;
    let onEnd: (() => void) | null = null;
    let onMark: ((mark: { name: string; text: string; sentenceIndex?: number; sentenceCfi?: string; cfi?: string }, idx: number) => void) | null = null;
    let appendResult = true;
    const canAppendSpy = vi.spyOn(backendTTS, 'canAppendGapless').mockReturnValue(true);
    const hasOrInFlightSpy = vi.spyOn(backendTTS, 'hasAudioOrInFlight').mockReturnValue(true);
    const seekSpy = vi.spyOn(backendTTS, 'seekToSentence').mockReturnValue(true);
    const appendSpy = vi.spyOn(backendTTS, 'appendGaplessChunk').mockImplementation(async () => appendResult);
    const segSpy = vi.spyOn(backendTTS, 'onSegmentChangeCallback').mockImplementation((cb) => { onSeg = cb; });
    const readySpy = vi.spyOn(backendTTS, 'onGaplessReadyCallback').mockImplementation((cb) => { onReady = cb; });
    const failSpy = vi.spyOn(backendTTS, 'onGaplessAppendFailedCallback').mockImplementation((cb) => { onFail = cb; });
    const endSpy = vi.spyOn(backendTTS, 'onEndCallback').mockImplementation((cb) => { onEnd = cb; });
    const markSpy = vi.spyOn(backendTTS, 'onMarkChangeCallback').mockImplementation((cb) => { onMark = cb; });
    vi.stubGlobal('fetch', vi.fn(async () => new Response('RIFFwav', { status: 200, headers: { 'Content-Type': 'audio/wav' } })));

    // First chunk contains a leading sentence + two multi-slice sentences; followed by 8 more chunks.
    const sentences = [
      { text: '丁丁丁丁', ssml: '<speak>pre</speak>', cfi: 'cfi-pre', sectionIndex: 0, words: [] },
      { text: '甲'.repeat(6), ssml: '<speak>s0</speak>', cfi: 'cfi-0a', originalSentence: { cfi: 'cfi-0', text: '甲'.repeat(12) }, sectionIndex: 0, words: [] },
      { text: '甲'.repeat(6), ssml: '<speak>s1</speak>', cfi: 'cfi-0b', originalSentence: { cfi: 'cfi-0', text: '甲'.repeat(12) }, sectionIndex: 0, words: [] },
      { text: '乙'.repeat(6), ssml: '<speak>s2</speak>', cfi: 'cfi-1a', originalSentence: { cfi: 'cfi-1', text: '乙'.repeat(12) }, sectionIndex: 0, words: [] },
      { text: '乙'.repeat(6), ssml: '<speak>s3</speak>', cfi: 'cfi-1b', originalSentence: { cfi: 'cfi-1', text: '乙'.repeat(12) }, sectionIndex: 0, words: [] },
      ...Array.from({ length: 24 }, (_, i) => {
        const text = '丙'.repeat(120);
        return { text, ssml: `<speak>${text}</speak>`, cfi: `cfi-c${i}`, sectionIndex: 0, words: [] };
      }),
    ];
    const view: ReaderViewHandle = {
      mode: 'reflow',
      book: { metadata: { title: 'Edge Book', author: '' }, toc: [] },
      renderer: {
        getContents: () => [],
        scrollToAnchor: vi.fn(),
        clearHighlight: vi.fn(),
        next: vi.fn(),
        prev: vi.fn(),
        page: 1,
        pages: 1,
      },
      lastLocation: { cfi: 'cfi-0a' },
      getTTSSentences: async function* () { for (const s of sentences) yield s; },
      resolveCFI: undefined,
      goTo: vi.fn(),
      goToFraction: vi.fn(),
      prev: vi.fn(),
      next: vi.fn(),
      close: vi.fn(),
    };
    try {
      const viewRef = { current: view };
      const { result, unmount } = renderHook(() => useTTS({ viewRef, bookId: 'edge-book' }));
      await act(() => result.current.start());
      await waitFor(() => expect(appendSpy).toHaveBeenCalled());

      // Backward jump across multi-slice sentence lands on slice 1 (sentenceIndex 1), stopping at cfi-pre.
      act(() => {
        onMark?.({ name: '4', text: '乙', sentenceIndex: 4, sentenceCfi: 'cfi-1', cfi: 'cfi-1b' }, 4);
      });
      await act(async () => { await result.current.prev(); });
      expect(seekSpy).toHaveBeenCalledWith(1);

      // Push 6 chunks forward to trigger playedChunksRef cap (>4), then jump back multiple
      // chunks so movedBack.length > 0.
      const seen: string[] = [];
      for (let i = 0; i < 6; i += 1) {
        const countBefore = appendSpy.mock.calls.length;
        const call = appendSpy.mock.calls.at(-1)?.[0];
        if (!call) break;
        seen.push(call);
        act(() => { onSeg?.(call, []); });
        if (i < 5) {
          await waitFor(() => expect(appendSpy.mock.calls.length).toBeGreaterThan(countBefore));
        }
      }
      let resolveSlowAppend: ((ok: boolean) => void) | undefined;
      if (seen.length >= 4) {
        // seen.at(-3) is still within the 4-item playedChunksRef window (seen[0] was evicted).
        act(() => { onSeg?.(seen.at(-3)!, []); });
        // Jump straight back forward across the multiple re-queued chunks (covers forwardIdx >= 1 loop)
        // while trapping the next gapless append so next() triggers generation mismatch inside tryAppendGapless.
        appendSpy.mockImplementationOnce(() => new Promise<boolean>((r) => { resolveSlowAppend = r; }));
        act(() => { onSeg?.(seen.at(-1)!, []); });
      }

      // Trigger onGaplessAppendFailed with hadPartialBytes=true while chunk is still appended,
      // then trigger onEnd() to consume gaplessRetryChunkRef.
      const activeAppended = appendSpy.mock.calls.at(-1)?.[0];
      if (activeAppended) {
        act(() => { onFail?.(activeAppended, true); });
        act(() => { onEnd?.(); });
        await act(async () => { await new Promise((r) => setTimeout(r, 5)); });
      }

      // Trigger tryAppendGapless returning false.
      appendResult = false;
      act(() => { onReady?.(); });
      await act(async () => { await new Promise((r) => setTimeout(r, 5)); });

      // Cross-chunk fast path on next() when hasAudioOrInFlight returns true.
      appendResult = true;
      await act(async () => { await result.current.next(); });

      // Trigger generation mismatch inside tryAppendGapless by bumping generation while append is pending.
      seekSpy.mockReturnValue(false);
      hasOrInFlightSpy.mockReturnValue(false);
      await waitFor(() => expect(resolveSlowAppend).toBeDefined());
      await act(async () => { await result.current.next(); });
      resolveSlowAppend?.(true);
      await act(async () => { await Promise.resolve(); });
      unmount();
    } finally {
      canAppendSpy.mockRestore();
      hasOrInFlightSpy.mockRestore();
      seekSpy.mockRestore();
      appendSpy.mockRestore();
      segSpy.mockRestore();
      readySpy.mockRestore();
      failSpy.mockRestore();
      endSpy.mockRestore();
      markSpy.mockRestore();
    }
  });

  it('closes final branch gaps in BackendTTS hydrateBoundaries/appendGaplessChunk and useTTS jump boundaries', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('MediaSource', MockMediaSource);
    const player = new BackendTTS();
    const bKey = '7'.repeat(64);
    let boundsCount = 0;
    let closeDelayedStream!: () => void;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (String(url).includes('/api/tts/boundaries')) {
        boundsCount += 1;
        if (boundsCount === 1) {
          return new Response(JSON.stringify({ w: [{ o: 0, d: 100, t: 'x' }] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
          });
        }
        return new Response(null, { status: 204 });
      }
      const delayedBody = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new Uint8Array([0xff, 0xfb, 0x90, 0x01]));
          closeDelayedStream = () => { try { c.close(); } catch { /* closed */ } };
        },
      });
      return new Response(delayedBody, {
        status: 200,
        headers: { 'Content-Type': 'audio/mpeg', 'X-TTS-Key': bKey, 'X-TTS-Boundaries': '1' },
      });
    }));

    // Live stream stays open past first 400ms boundary retry timer, then closes so
    // onChunkCompleted clears the active 800ms retry timer (covers clearStreamBoundsTimer).
    await player.speak('<speak>x</speak>', [{ name: '0', text: 'x', sentenceIndex: 0 }], true, false, 12);
    await vi.advanceTimersByTimeAsync(500);
    closeDelayedStream();
    await vi.advanceTimersByTimeAsync(100);
    expect(boundsCount).toBeGreaterThanOrEqual(2);

    // Cached entry hit in appendGaplessChunk (covers cached ? undefined branch).
    const cachedBlobSsml = '<speak>already-cached-gapless</speak>';
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (String(url).includes('/api/tts/boundaries')) {
        return new Response(null, { status: 204 });
      }
      return new Response(makeBlob([new Uint8Array([0xff, 0xfb, 0x90, 0x0d])], { type: 'audio/mpeg' }), {
        status: 200,
        headers: { 'Content-Type': 'audio/mpeg', 'X-TTS-Cache': 'hit', 'X-TTS-Key': bKey, 'X-TTS-Boundaries': '1' },
      });
    }));
    await player.speak(cachedBlobSsml, [{ name: '0', text: 'x', sentenceIndex: 0 }], true, false, 12);
    expect(await player.appendGaplessChunk(cachedBlobSsml, [{ name: '0', text: 'x', sentenceIndex: 1 }], 12)).toBe(true);

    // Un-preloaded non-streaming blob via appendGaplessChunk with boundaryKey (covers fetched.kind === 'blob').
    expect(await player.appendGaplessChunk('<speak>fresh-blob-gapless</speak>', [{ name: '0', text: 'x', sentenceIndex: 2 }], 12)).toBe(true);
    await vi.advanceTimersByTimeAsync(50);

    // promoteInFlight inside appendGaplessChunk.
    let resolvePromoted: ((r: Response) => void) | undefined;
    const promotedSsml = '<speak>promote-in-append</speak>';
    vi.stubGlobal('fetch', vi.fn()
      .mockImplementationOnce(() => new Promise<Response>((r) => { resolvePromoted = r; }))
      .mockResolvedValueOnce(mp3StreamResponse()));
    const preP = player.preloadMultiple([promotedSsml]);
    await vi.advanceTimersByTimeAsync(0);
    expect(await player.appendGaplessChunk(promotedSsml, [{ name: '0', text: 'x', sentenceIndex: 3 }], 12)).toBe(true);
    resolvePromoted?.(new Response(makeBlob(['x'], { type: 'audio/mpeg' }), { status: 200 }));
    await preP;
    player.stop();

    // useTTS: jump at start/end boundaries, getTTSPreviousCFI, and empty/single-chunk view.
    vi.useRealTimers();
    const getPrevCfi = vi.fn().mockResolvedValueOnce('prev-cfi').mockResolvedValueOnce(null);
    const goPrev = vi.fn();
    vi.stubGlobal('fetch', vi.fn(async () => new Response('RIFFwav', { status: 200, headers: { 'Content-Type': 'audio/wav' } })));
    const singleView: ReaderViewHandle = {
      mode: 'reflow',
      book: { metadata: { title: 'Single', author: '' }, toc: [] },
      renderer: {
        getContents: () => [],
        scrollToAnchor: vi.fn(),
        clearHighlight: vi.fn(),
        next: vi.fn(),
        prev: goPrev,
        page: 1,
        pages: 1,
      },
      lastLocation: { cfi: 'only-0' },
      getTTSPreviousCFI: getPrevCfi,
      getTTSSentences: async function* () {
        yield { text: '唯一一句', ssml: '<speak>唯一一句</speak>', cfi: 'only-0', sectionIndex: 0, words: [] };
      },
      resolveCFI: undefined,
      goTo: vi.fn(),
      goToFraction: vi.fn(),
      prev: vi.fn(),
      next: vi.fn(),
      close: vi.fn(),
    };
    const singleRef = { current: singleView };
    const { result: sRes, unmount: sUnmount } = renderHook(() => useTTS({ viewRef: singleRef, bookId: 'single-book' }));
    await act(() => sRes.current.start());
    await waitFor(() => expect(sRes.current.state).toBe('playing'));
    // prev() at sentence 0 triggers getTTSPreviousCFI -> begin('prev-cfi').
    await act(async () => { await sRes.current.prev(); });
    expect(getPrevCfi).toHaveBeenCalledWith('only-0');
    // Second prev() gets null previous CFI and stays on sentence 0.
    await act(async () => { await sRes.current.prev(); });
    // next() at end of single-sentence book stops cleanly (adjacent === null && direction > 0).
    await act(async () => { await sRes.current.next(); });
    expect(sRes.current.state).toBe('stopped');
    // start() when empty view stops cleanly.
    singleRef.current = { ...singleView, getTTSSentences: async function* () {} };
    await act(() => sRes.current.start());
    expect(sRes.current.state).toBe('stopped');
    // start() when generator throws sets resumePrompt (covers begin() catch).
    singleRef.current = {
      ...singleView,
      getTTSSentences: async function* () { throw new Error('start boom'); },
    };
    await act(() => sRes.current.start());
    expect(sRes.current.resumePromptVisible).toBe(true);
    act(() => { sRes.current.stop(); });
    // Throwing on getTTSPreviousCFI covers jump() catch; toggling non-audio setting covers updateSettings.
    getPrevCfi.mockRejectedValueOnce(new Error('prev boom'));
    singleRef.current = singleView;
    await act(() => sRes.current.start());
    await waitFor(() => expect(sRes.current.state).toBe('playing'));
    await act(async () => { await sRes.current.prev(); });
    expect(sRes.current.resumePromptVisible).toBe(true);
    act(() => { sRes.current.updateSettings({ highlightMode: 'sentence' }); });
    act(() => { sRes.current.updateSettings({ highlightMode: 'sentence' }); });
    act(() => { sRes.current.stop(); });
    // Trigger highlightRef when anchor() returns null (covers line 162).
    await act(async () => {
      TestAudio.instances.at(-1)?.tick(0.1);
      await new Promise((r) => setTimeout(r, 10));
    });
    // Generator that yields chunk 0 then throws covers preloadBuffer catch.
    singleRef.current = {
      ...singleView,
      resolveCFI: () => ({ index: 0, anchor: () => null }),
      renderer: {
        ...singleView.renderer,
        getContents: () => [{ index: 0, doc: document, root: document.body }],
      },
      getTTSSentences: async function* () {
        yield { text: '甲'.repeat(60), ssml: '<speak>甲</speak>', cfi: 'ok-0', sectionIndex: 0, words: [] };
        throw new Error('buf boom');
      },
    };
    await act(() => sRes.current.start());
    await waitFor(() => expect(sRes.current.state).toBe('playing'));
    await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
    // Remote playback rate exercises non-local branches in canonicalSynthesisSettings/effectivePlaybackRate.
    act(() => { sRes.current.updateSettings({ rate: 150 }); });
    await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
    // Stop while getTTSPreviousCFI is pending covers jump() stale-operation guard.
    let resolveStalePrev: ((v: string | null) => void) | undefined;
    getPrevCfi.mockImplementationOnce(() => new Promise<string | null>((r) => { resolveStalePrev = r; }));
    singleRef.current = singleView;
    act(() => { sRes.current.stop(); });
    await act(() => sRes.current.start());
    await waitFor(() => expect(sRes.current.state).toBe('playing'));
    const stalePrevP = act(async () => { await sRes.current.prev(); });
    await waitFor(() => expect(resolveStalePrev).toBeDefined());
    act(() => { sRes.current.stop(); });
    resolveStalePrev?.('stale-cfi');
    await stalePrevP;
    // Returning null from source.chunk during jump() stops playback cleanly (covers line 647).
    await act(() => sRes.current.start());
    await waitFor(() => expect(sRes.current.state).toBe('playing'));
    getPrevCfi.mockResolvedValueOnce(null);
    const chunkSpy = vi.spyOn(TTSSpeechBuffer.prototype, 'chunk').mockResolvedValueOnce(null);
    try {
      await act(async () => { await sRes.current.prev(); });
      expect(sRes.current.state).toBe('stopped');
    } finally {
      chunkSpy.mockRestore();
    }
    sUnmount();
  });
});
