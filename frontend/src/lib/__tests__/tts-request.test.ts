import { Blob as NodeBlob } from 'node:buffer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ACCESS_GENERATION_KEY } from '@/lib/library-access';
import { TTSAudioFetcher } from '@/lib/tts/fetcher';
import { TTSPreloadManager } from '@/lib/tts/preloader';
import { TTS_REQUEST_TIMEOUT_MS } from '@/lib/tts/types';
import {
  classifyTTSError, fetchTTSAudioBlob, fetchTTSBoundariesMeta, parseTTSRetryAfter,
  requestTTSAudio, requestTTSAudioSource, retryTTSRequest, TTSRequestError,
} from '@/lib/tts-request';
import { deferred } from '@/test/deferred';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  localStorage.removeItem(ACCESS_GENERATION_KEY);
});

describe('speech response validation', () => {
  it.each([
    new Blob([]),
    new Blob(['{}'], { type: 'application/problem+json' }),
    new Blob(['<html>'], { type: 'text/html;charset=utf-8' }),
  ])('rejects empty or non-audio responses before playback', async (blob) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, blob: async () => blob }));
    await expect(requestTTSAudio('text', new AbortController().signal))
      .rejects.toMatchObject({ status: 502, code: 'invalid_audio' });
  });

  it('keeps speech on origin and accepts binary audio', async () => {
    const audio = new Blob(['mp3'], { type: 'application/octet-stream' });
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, blob: async () => audio });
    vi.stubGlobal('fetch', fetchMock);
    await expect(requestTTSAudio('text', new AbortController().signal)).resolves.toBe(audio);
    expect(fetchMock).toHaveBeenCalledWith('/api/ssml', expect.objectContaining({
      credentials: 'same-origin', redirect: 'error',
    }));
    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(body.output_format).toBe('audio-16khz-32kbitrate-mono-mp3');
  });

  it('preserves the current 401 error even when authentication rotates access', async () => {
    localStorage.setItem(ACCESS_GENERATION_KEY, 'expired');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(
      new Response('unauthorized', { status: 401 }),
    ));
    await expect(requestTTSAudio('text', new AbortController().signal))
      .rejects.toMatchObject({ status: 401, name: 'TTSRequestError' });
    expect(localStorage.getItem(ACCESS_GENERATION_KEY)).not.toBe('expired');
  });

  it('preserves cancellation even if discarding the stale 401 body fails', async () => {
    const response = deferred<Response>();
    const cancel = vi.fn().mockRejectedValue(new Error('already closed'));
    vi.stubGlobal('fetch', vi.fn().mockReturnValue(response.promise));
    const pending = requestTTSAudio('text', new AbortController().signal);
    localStorage.setItem(ACCESS_GENERATION_KEY, 'new');
    response.resolve({ status: 401, body: { cancel } } as unknown as Response);
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(cancel).toHaveBeenCalledOnce();
    expect(localStorage.getItem(ACCESS_GENERATION_KEY)).toBe('new');
  });

  it('ignores a stale error body without imposing a cooldown on the next session', async () => {
    const body = deferred<unknown>();
    const json = vi.fn(() => body.promise);
    const fetcher = new TTSAudioFetcher();
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce({ ok: false, status: 429, json, headers: new Headers({
        'Retry-After': '50',
      }) })
      .mockResolvedValueOnce({ ok: true, blob: async () => new Blob(['mp3']) }));
    const pending = fetcher.fetchActive('old', false);
    await vi.waitFor(() => expect(json).toHaveBeenCalledOnce());
    localStorage.setItem(ACCESS_GENERATION_KEY, 'new');
    body.resolve({});
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await expect(fetcher.fetchActive('new', false)).resolves.toHaveProperty('size', 3);
  });
});

describe('speech request recovery policy', () => {
  it('distinguishes timeout, cancellation, permission, and invalid input', () => {
    expect(classifyTTSError({ name: 'AbortError' })).toBe('cancelled');
    expect(classifyTTSError({ name: 'TimeoutError' })).toBe('timeout');
    expect(classifyTTSError({ name: 'NotAllowedError' })).toBe('permission');
    expect(classifyTTSError(new TTSRequestError(400, 'invalid_ssml'))).toBe('invalid-ssml');
    expect(classifyTTSError(new TTSRequestError(400))).toBe('permanent');
    expect(classifyTTSError(new TTSRequestError(401))).toBe('unauthorized');
    expect(classifyTTSError(new TypeError('Failed to fetch'))).toBe('network');
    expect(classifyTTSError(new Error('unexpected'))).toBe('permanent');
  });

  it('parses Retry-After seconds and dates without accepting invalid values', () => {
    expect(parseTTSRetryAfter('30')).toBe(30_000);
    expect(parseTTSRetryAfter('0.0001')).toBe(1);
    expect(parseTTSRetryAfter('1.001000')).toBe(1001);
    expect(parseTTSRetryAfter('2.007')).toBe(2007);
    expect(parseTTSRetryAfter('9'.repeat(400))).toBe(0);
    expect(parseTTSRetryAfter('Tue, 20 Oct 2026 14:00:10 GMT',
      Date.parse('2026-10-20T14:00:00Z'))).toBe(10_000);
    expect(parseTTSRetryAfter('-1')).toBe(0);
    expect(parseTTSRetryAfter('12/31/2099', 0)).toBe(0);
    expect(parseTTSRetryAfter('nonsense')).toBe(0);
    expect(parseTTSRetryAfter(null)).toBe(0);
  });

  it('waits for Retry-After before recovering the same request', async () => {
    vi.useFakeTimers();
    let attempts = 0;
    const onRetry = vi.fn();
    const result = retryTTSRequest(async () => {
      if (++attempts === 1) throw new TTSRequestError(429, 'busy', 3000);
      return 'audio';
    }, { signal: new AbortController().signal, onRetry });
    await vi.advanceTimersByTimeAsync(2999);
    expect(attempts).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toBe('audio');
    expect(onRetry).toHaveBeenCalledWith(1, 3000, 'rate-limit');
  });

  it('retries a timeout with bounded backoff and propagates exhausted errors', async () => {
    vi.useFakeTimers();
    let attempts = 0;
    const timeout = Object.assign(new Error('timeout'), { name: 'TimeoutError' });
    const result = retryTTSRequest(async () => { attempts++; throw timeout; }, {
      signal: new AbortController().signal,
    });
    const rejected = expect(result).rejects.toBe(timeout);
    await vi.runAllTimersAsync();
    await rejected;
    expect(attempts).toBe(3);
  });

  it('cancels backoff immediately without making another request', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    let attempts = 0;
    const result = retryTTSRequest(async () => {
      attempts++;
      throw new TTSRequestError(503);
    }, { signal: controller.signal });
    const rejected = expect(result).rejects.toMatchObject({ name: 'AbortError' });
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    await rejected;
    await vi.runAllTimersAsync();
    expect(attempts).toBe(1);
  });

  it.each([400, 401, 403, 404, 413, 422])('does not retry permanent HTTP %i', async status => {
    let attempts = 0;
    const error = new TTSRequestError(status);
    await expect(retryTTSRequest(async () => { attempts++; throw error; }, {
      signal: new AbortController().signal,
    })).rejects.toBe(error);
    expect(attempts).toBe(1);
  });

  it('surfaces a long rate-limit delay instead of retrying before the allowed time', async () => {
    let attempts = 0;
    const error = new TTSRequestError(429, 'busy', 120_000);
    await expect(retryTTSRequest(async () => { attempts++; throw error; }, {
      signal: new AbortController().signal,
    })).rejects.toBe(error);
    expect(attempts).toBe(1);
  });

  it('reuses Cache Storage entries without hitting fetch and bypasses on refresh', async () => {
    const store = new Map<string, Response>();
    const fakeCache = {
      match: vi.fn(async (key: string) => store.get(key)?.clone()),
      put: vi.fn(async (key: string, resp: Response) => { store.set(key, resp.clone()); }),
      keys: vi.fn(async () => Array.from(store.keys(), url => ({ url }))),
      delete: vi.fn(async (key: string) => store.delete(key)),
    };
    vi.stubGlobal('caches', { open: vi.fn(async () => fakeCache) });
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('first-mp3', { status: 200, headers: { 'Content-Type': 'audio/mpeg' } }))
      .mockResolvedValueOnce(new Response('fresh-mp3', { status: 200, headers: { 'Content-Type': 'audio/mpeg' } }));
    vi.stubGlobal('fetch', fetchMock);

    const first = await requestTTSAudio('<speak>cache-me</speak>', new AbortController().signal);
    expect(await first.text()).toBe('first-mp3');
    await vi.waitFor(() => expect(fakeCache.put).toHaveBeenCalledTimes(1));

    const hit = await requestTTSAudio('<speak>cache-me</speak>', new AbortController().signal);
    expect(await hit.text()).toBe('first-mp3');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const refreshed = await requestTTSAudio('<speak>cache-me</speak>', new AbortController().signal, true);
    expect(await refreshed.text()).toBe('fresh-mp3');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    // Refresh writes in the background. Keep this cache installed until that write settles.
    await vi.waitFor(() => expect(fakeCache.keys).toHaveBeenCalledTimes(2));
  });

  it('skips full audio cache scan on steady-state writes and does not persist in-flight boundaries', async () => {
    const store = new Map<string, Response>();
    const matchSpy = vi.fn(async (key: string) => store.get(key)?.clone());
    const fakeCache = {
      match: matchSpy,
      put: vi.fn(async (key: string, resp: Response) => { store.set(key, resp.clone()); }),
      keys: vi.fn(async () => Array.from(store.keys()).map((url) => ({ url }))),
      delete: vi.fn(async (key: string) => store.delete(key)),
    };
    vi.stubGlobal('caches', { open: vi.fn(async () => fakeCache) });

    const bKey = 'c'.repeat(64);
    store.set(`${window.location.origin}/__tts_audio_cache__/existing`, new Response('old', {
      headers: { 'Content-Type': 'audio/mpeg', 'X-TTS-Key': bKey },
    }));
    store.set(`${window.location.origin}/__tts_bounds_cache__/${bKey}`, new Response('{"w":[]}', {
      headers: { 'Content-Type': 'application/json' },
    }));

    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('new-mp3', {
        status: 200,
        headers: { 'Content-Type': 'audio/mpeg', 'X-TTS-Key': 'd'.repeat(64), 'X-TTS-Boundaries': '1' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ w: [{ o: 10, d: 20, t: 'a' }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ w: [{ o: 10, d: 20, t: 'a' }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'private, max-age=604800, immutable' },
      }));
    vi.stubGlobal('fetch', fetchMock);

    await requestTTSAudio('<speak>steady-write</speak>', new AbortController().signal);
    await vi.waitFor(() => expect(fakeCache.put).toHaveBeenCalledTimes(1));
    // Only the lookup for the new entry itself ran — no rescan of existing audio entries.
    expect(matchSpy).toHaveBeenCalledTimes(1);

    const live = await fetchTTSBoundariesMeta('d'.repeat(64));
    expect(live?.complete).toBe(false);
    expect(store.has(`${window.location.origin}/__tts_bounds_cache__/${'d'.repeat(64)}`)).toBe(false);

    const finalBounds = await fetchTTSBoundariesMeta('d'.repeat(64));
    expect(finalBounds?.complete).toBe(true);
    expect(store.has(`${window.location.origin}/__tts_bounds_cache__/${'d'.repeat(64)}`)).toBe(true);
  });
});

class AttachGatedSourceBuffer extends EventTarget {
  updating = false;
  appended: Uint8Array[] = [];

  appendBuffer(data: BufferSource): void {
    const bytes = data instanceof ArrayBuffer
      ? new Uint8Array(data.slice(0))
      : new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
    this.appended.push(bytes);
    this.updating = true;
    queueMicrotask(() => {
      this.updating = false;
      this.dispatchEvent(new Event('updateend'));
    });
  }
}

/**
 * Realistic MediaSource test double: NEVER auto-fires `sourceopen` in its
 * constructor or microtask. `sourceopen` only fires when explicitly attached.
 */
class AttachGatedMediaSource extends EventTarget {
  static instances: AttachGatedMediaSource[] = [];
  static isTypeSupported(mime: string): boolean {
    return mime === 'audio/mpeg';
  }

  readyState: ReadyState = 'closed';
  sourceBuffer: AttachGatedSourceBuffer | null = null;
  addSourceBufferCalls = 0;
  sourceOpenListenerCount = 0;
  endedCount = 0;

  constructor() {
    super();
    AttachGatedMediaSource.instances.push(this);
  }

  override addEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | AddEventListenerOptions,
  ): void {
    if (type === 'sourceopen') this.sourceOpenListenerCount += 1;
    super.addEventListener(type, listener, options);
  }

  override removeEventListener(
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    options?: boolean | EventListenerOptions,
  ): void {
    if (type === 'sourceopen') {
      this.sourceOpenListenerCount = Math.max(0, this.sourceOpenListenerCount - 1);
    }
    super.removeEventListener(type, listener, options);
  }

  attach(): void {
    if (this.readyState !== 'closed') return;
    this.readyState = 'open';
    this.dispatchEvent(new Event('sourceopen'));
  }

  addSourceBuffer(): SourceBuffer {
    this.addSourceBufferCalls += 1;
    const sb = new AttachGatedSourceBuffer();
    this.sourceBuffer = sb;
    return sb as unknown as SourceBuffer;
  }

  endOfStream(): void {
    this.readyState = 'ended';
    this.endedCount += 1;
  }
}

function makeStreamingMP3Response(
  bytes = new Uint8Array([0xff, 0xfb, 0x90, 0x00]),
  headers: Record<string, string> = {},
): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
  return new Response(body, {
    status: 200,
    headers: { 'Content-Type': 'audio/mpeg', ...headers },
  });
}

describe('unattached MediaSource preload deadlock and pre-sourceopen abort regressions', () => {
  afterEach(() => {
    AttachGatedMediaSource.instances = [];
    vi.useRealTimers();
    vi.unstubAllGlobals();
    localStorage.removeItem(ACCESS_GENERATION_KEY);
  });

  it('completes background preload via non-MSE Blob path even when MediaSource never fires sourceopen', async () => {
    AttachGatedMediaSource.instances = [];
    const store = new Map<string, Response>();
    const fakeCache = {
      match: vi.fn(async (key: string) => store.get(key)?.clone()),
      put: vi.fn(async (key: string, resp: Response) => { store.set(key, resp.clone()); }),
      keys: vi.fn(async () => Array.from(store.keys(), (url) => ({ url }))),
      delete: vi.fn(async (key: string) => store.delete(key)),
    };
    vi.stubGlobal('Blob', NodeBlob);
    vi.stubGlobal('MediaSource', AttachGatedMediaSource);
    vi.stubGlobal('caches', { open: vi.fn(async () => fakeCache) });

    const bKey1 = 'a'.repeat(64);
    const bKey2 = 'b'.repeat(64);
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = String(init?.body ?? '');
      const isFirst = body.includes('preload-1');
      return makeStreamingMP3Response(
        new Uint8Array([0xff, 0xfb, 0x90, isFirst ? 0x01 : 0x02]),
        { 'X-TTS-Key': isFirst ? bKey1 : bKey2, 'X-TTS-Boundaries': '1' },
      );
    });
    vi.stubGlobal('fetch', fetchMock);

    const fetcher = new TTSAudioFetcher();
    const preloader = new TTSPreloadManager(fetcher, vi.fn());

    await preloader.preloadMultiple(['<speak>preload-1</speak>', '<speak>preload-2</speak>']);

    // Zero unattached MediaSource instances created during background preload.
    expect(AttachGatedMediaSource.instances).toHaveLength(0);
    expect(preloader.getQueueMetrics()).toEqual({ preloaded: 2, queued: 0, activePreloads: 0 });

    const first = preloader.takePreloaded('<speak>preload-1</speak>');
    const second = preloader.takePreloaded('<speak>preload-2</speak>');
    expect(first).toMatchObject({ boundaryKey: bKey1, hasBoundaries: true });
    expect(second).toMatchObject({ boundaryKey: bKey2, hasBoundaries: true });
    expect(first?.blob.size).toBe(4);
    expect(second?.blob.size).toBe(4);
    await vi.waitFor(() => expect(fakeCache.put).toHaveBeenCalledTimes(2));

    // Re-preloading after queue drain hits Cache Storage without hitting fetch and keeps boundary metadata.
    await preloader.preload('<speak>preload-1</speak>');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(AttachGatedMediaSource.instances).toHaveLength(0);
    const cachedHit = preloader.takePreloaded('<speak>preload-1</speak>');
    expect(cachedHit).toMatchObject({ boundaryKey: bKey1, hasBoundaries: true });
    expect(cachedHit?.blob.size).toBe(4);
  });

  it('rejects stale auth generation, preserves retry cooldown, and cleans up activePreloadCount on abort/timeout', async () => {
    AttachGatedMediaSource.instances = [];
    const store = new Map<string, Response>();
    const fakeCache = {
      match: vi.fn(async (key: string) => store.get(key)?.clone()),
      put: vi.fn(async (key: string, resp: Response) => { store.set(key, resp.clone()); }),
      keys: vi.fn(async () => Array.from(store.keys(), (url) => ({ url }))),
      delete: vi.fn(async (key: string) => store.delete(key)),
    };
    vi.stubGlobal('Blob', NodeBlob);
    vi.stubGlobal('MediaSource', AttachGatedMediaSource);
    vi.stubGlobal('caches', { open: vi.fn(async () => fakeCache) });

    // 1. Auth generation rotation mid-preload: must not cache or enqueue, and must free preload slot.
    localStorage.setItem(ACCESS_GENERATION_KEY, 'gen-1');
    const gatedResponse = deferred<Response>();
    const fetch1 = vi.fn().mockReturnValueOnce(gatedResponse.promise);
    vi.stubGlobal('fetch', fetch1);
    const fetcher = new TTSAudioFetcher();
    const metrics: string[] = [];
    const preloader = new TTSPreloadManager(fetcher, (event) => metrics.push(event));
    const stalePreload = preloader.preload('<speak>stale-gen</speak>');
    await vi.waitFor(() => expect(fetch1).toHaveBeenCalledOnce());
    expect(preloader.getQueueMetrics().activePreloads).toBe(1);
    localStorage.setItem(ACCESS_GENERATION_KEY, 'gen-2');
    gatedResponse.resolve(makeStreamingMP3Response());
    await stalePreload;
    expect(preloader.hasAudio('<speak>stale-gen</speak>')).toBe(false);
    expect(preloader.getQueueMetrics()).toEqual({ preloaded: 0, queued: 0, activePreloads: 0 });
    expect(fakeCache.put).not.toHaveBeenCalled();

    // 2. Cancellation of a never-ending response body releases activePreloadCount immediately.
    const neverEnding = new Response(new ReadableStream<Uint8Array>({ start() {} }), {
      status: 200,
      headers: { 'Content-Type': 'audio/mpeg' },
    });
    const fetch2 = vi.fn()
      .mockResolvedValueOnce(neverEnding)
      .mockResolvedValueOnce(makeStreamingMP3Response());
    vi.stubGlobal('fetch', fetch2);
    const hangingPreload = preloader.preload('<speak>cancel-mid-body</speak>');
    await vi.waitFor(() => expect(fetch2).toHaveBeenCalledOnce());
    expect(preloader.getQueueMetrics().activePreloads).toBe(1);
    preloader.cancelInFlight('<speak>cancel-mid-body</speak>');
    await hangingPreload;
    expect(preloader.getQueueMetrics()).toEqual({ preloaded: 0, queued: 0, activePreloads: 0 });
    expect(metrics).toContain('preload.abort');

    // Subsequent preload works cleanly with freed slot.
    await preloader.preload('<speak>after-cancel</speak>');
    expect(preloader.getQueueMetrics()).toEqual({ preloaded: 1, queued: 0, activePreloads: 0 });

    // 3. 65s timeout on a stalled streaming body settles as preload.error and frees activePreloadCount.
    vi.useFakeTimers();
    const stalled = new Response(new ReadableStream<Uint8Array>({ start() {} }), {
      status: 200,
      headers: { 'Content-Type': 'audio/mpeg' },
    });
    const fetchTimeout = vi.fn().mockResolvedValueOnce(stalled);
    vi.stubGlobal('fetch', fetchTimeout);
    const timeoutPreload = preloader.preload('<speak>timeout-mid-body</speak>');
    await vi.advanceTimersByTimeAsync(0);
    await vi.waitFor(() => expect(fetchTimeout).toHaveBeenCalledOnce());
    await vi.advanceTimersByTimeAsync(TTS_REQUEST_TIMEOUT_MS);
    await timeoutPreload;
    expect(preloader.hasAudio('<speak>timeout-mid-body</speak>')).toBe(false);
    expect(preloader.getQueueMetrics()).toEqual({ preloaded: 1, queued: 0, activePreloads: 0 });
    expect(metrics).toContain('preload.error');

    // 4. 429 Retry-After from preload propagates cooldown to subsequent fetchTTSAudioBlob/fetcher calls.
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce({
      ok: false,
      status: 429,
      headers: new Headers({ 'Retry-After': '5' }),
      json: async () => ({ code: 'rate_limited' }),
    } as Response));
    await preloader.preload('<speak>rate-limited</speak>');
    expect(preloader.getQueueMetrics().activePreloads).toBe(0);
    await expect(fetcher.fetchWithControllerMeta('<speak>next</speak>', new AbortController()))
      .rejects.toMatchObject({ status: 429, retryAfterMs: 5000 });
    expect(AttachGatedMediaSource.instances).toHaveLength(0);

    // 5. fetchTTSAudioBlob rejects stale generation after client-cache lookup without hitting fetch.
    vi.useRealTimers();
    const slowCacheMatch = deferred<Response | undefined>();
    const slowCache = {
      ...fakeCache,
      match: vi.fn(() => slowCacheMatch.promise),
    };
    vi.stubGlobal('caches', { open: vi.fn(async () => slowCache) });
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const cacheLookup = fetchTTSAudioBlob('<speak>gen-during-cache</speak>', new AbortController().signal);
    await vi.waitFor(() => expect(slowCache.match).toHaveBeenCalledOnce());
    localStorage.setItem(ACCESS_GENERATION_KEY, 'gen-3');
    slowCacheMatch.resolve(new Response('cached', { headers: { 'Content-Type': 'audio/mpeg' } }));
    await expect(cacheLookup).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('settles createStreamingAudioSource promptly when aborted BEFORE sourceopen ever fires', async () => {
    AttachGatedMediaSource.instances = [];
    vi.stubGlobal('Blob', NodeBlob);
    vi.stubGlobal('MediaSource', AttachGatedMediaSource);

    // Case A: explicit source.abort() before sourceopen (unattached MediaSource).
    const cancelSpyA = vi.fn();
    const streamA = new ReadableStream<Uint8Array>({
      start() {},
      cancel: cancelSpyA,
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(
      new Response(streamA, { status: 200, headers: { 'Content-Type': 'audio/mpeg' } }),
    ));
    const sourceA = await requestTTSAudioSource('<speak>abort-direct</speak>', new AbortController().signal);
    expect(sourceA.kind).toBe('stream');
    if (sourceA.kind !== 'stream') return;
    const msA = AttachGatedMediaSource.instances[0];
    expect(msA.readyState).toBe('closed');
    expect(msA.sourceOpenListenerCount).toBe(1);

    sourceA.abort();
    const outcomeA = await Promise.race([
      sourceA.complete.then((blob) => ({ settled: true, blob })),
      new Promise<{ settled: boolean; blob: Blob | null }>((r) => setTimeout(() => r({ settled: false, blob: null }), 50)),
    ]);
    expect(outcomeA).toEqual({ settled: true, blob: null });
    expect(cancelSpyA).toHaveBeenCalledOnce();
    expect(msA.sourceOpenListenerCount).toBe(0);
    // Late sourceopen after abort must not touch addSourceBuffer.
    msA.attach();
    expect(msA.addSourceBufferCalls).toBe(0);

    // Case B: AbortSignal aborts before sourceopen via TTSAudioFetcher.fetchActiveSource (clears timeout too).
    const cancelSpyB = vi.fn();
    const streamB = new ReadableStream<Uint8Array>({
      start() {},
      cancel: cancelSpyB,
    });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(
      new Response(streamB, { status: 200, headers: { 'Content-Type': 'audio/mpeg' } }),
    ));
    const fetcher = new TTSAudioFetcher();
    const { source: sourceB } = await fetcher.fetchActiveSource('<speak>abort-signal</speak>', false);
    expect(sourceB.kind).toBe('stream');
    if (sourceB.kind !== 'stream') return;
    const msB = AttachGatedMediaSource.instances[1];
    expect(msB.readyState).toBe('closed');

    fetcher.abortActive();
    const outcomeB = await Promise.race([
      sourceB.complete.then((blob) => ({ settled: true, blob })),
      new Promise<{ settled: boolean; blob: Blob | null }>((r) => setTimeout(() => r({ settled: false, blob: null }), 50)),
    ]);
    expect(outcomeB).toEqual({ settled: true, blob: null });
    expect(cancelSpyB).toHaveBeenCalledOnce();
    expect(msB.sourceOpenListenerCount).toBe(0);

    // Case C: Normal attached MediaSource fires sourceopen on attach and completes with cached blob.
    const bytes = new Uint8Array([0xff, 0xfb, 0x90, 0x07]);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(makeStreamingMP3Response(bytes)));
    const sourceC = await requestTTSAudioSource('<speak>attach-normal</speak>', new AbortController().signal);
    expect(sourceC.kind).toBe('stream');
    if (sourceC.kind !== 'stream') return;
    const msC = AttachGatedMediaSource.instances[2];
    expect(msC.readyState).toBe('closed');
    msC.attach();
    const completedC = await sourceC.complete;
    expect(completedC?.size).toBe(4);
    expect(msC.addSourceBufferCalls).toBe(1);
    expect(msC.endedCount).toBe(1);

    // Case D: Abort while SourceBuffer is mid-update cleanly unblocks waitUpdateEnd and settles.
    class UpdatingMediaSource extends AttachGatedMediaSource {
      override addSourceBuffer() {
        this.addSourceBufferCalls += 1;
        const listeners = new Set<EventListener>();
        return {
          updating: true,
          appendBuffer: vi.fn(),
          addEventListener: (_type: string, listener: EventListener) => { listeners.add(listener); },
          removeEventListener: (_type: string, listener: EventListener) => { listeners.delete(listener); },
        } as unknown as SourceBuffer;
      }
    }
    AttachGatedMediaSource.instances = [];
    vi.stubGlobal('MediaSource', UpdatingMediaSource);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(makeStreamingMP3Response(bytes)));
    const sourceD = await requestTTSAudioSource('<speak>abort-updating</speak>', new AbortController().signal);
    expect(sourceD.kind).toBe('stream');
    if (sourceD.kind !== 'stream') return;
    AttachGatedMediaSource.instances[0].attach();
    await vi.waitFor(() => expect(AttachGatedMediaSource.instances[0].addSourceBufferCalls).toBe(1));
    await Promise.resolve();
    await Promise.resolve();
    sourceD.abort();
    await expect(sourceD.complete).resolves.toBeNull();

    // Case E: Access generation rotates before sourceopen fires -> runPump aborts cleanly.
    AttachGatedMediaSource.instances = [];
    vi.stubGlobal('MediaSource', AttachGatedMediaSource);
    localStorage.setItem(ACCESS_GENERATION_KEY, 'gen-before-open');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(makeStreamingMP3Response(bytes)));
    const sourceE = await requestTTSAudioSource('<speak>stale-open</speak>', new AbortController().signal);
    expect(sourceE.kind).toBe('stream');
    if (sourceE.kind !== 'stream') return;
    localStorage.setItem(ACCESS_GENERATION_KEY, 'gen-after-open');
    AttachGatedMediaSource.instances[0].attach();
    await expect(sourceE.complete).resolves.toBeNull();
    expect(AttachGatedMediaSource.instances[0].addSourceBufferCalls).toBe(0);

    // Case F: fetchTTSAudioBlob propagates mid-body blob rejection and mid-body signal abort.
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: new Headers({ 'Content-Type': 'audio/mpeg' }),
      bodyUsed: false,
      blob: () => Promise.reject(new TypeError('stream dropped')),
    } as unknown as Response));
    await expect(fetchTTSAudioBlob('<speak>blob-reject</speak>', new AbortController().signal))
      .rejects.toThrow('stream dropped');

    const abortDuringBlob = new AbortController();
    const hangingBlob = deferred<Blob>();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      headers: new Headers({ 'Content-Type': 'audio/mpeg' }),
      bodyUsed: false,
      blob: () => hangingBlob.promise,
    } as unknown as Response));
    const blobTask = fetchTTSAudioBlob('<speak>blob-abort</speak>', abortDuringBlob.signal);
    await new Promise((r) => setTimeout(r, 5));
    abortDuringBlob.abort();
    hangingBlob.reject(new Error('late body rejection after abort'));
    await expect(blobTask).rejects.toMatchObject({ name: 'AbortError' });
  });
});
