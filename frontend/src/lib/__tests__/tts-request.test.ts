import { afterEach, describe, expect, it, vi } from 'vitest';
import { ACCESS_GENERATION_KEY } from '@/lib/library-access';
import { TTSAudioFetcher } from '@/lib/tts/fetcher';
import {
  classifyTTSError, fetchTTSBoundariesMeta, parseTTSRetryAfter, requestTTSAudio,
  retryTTSRequest, TTSRequestError,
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
