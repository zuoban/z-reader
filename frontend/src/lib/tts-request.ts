import { handleAuthResponse } from '@/lib/api';
import { getAccessGeneration } from '@/lib/library-access';
import { CLIENT_TTS_CACHE_PREFIX } from '@/lib/speech-privacy';
import { t } from '@/locales';
import type { TTSBoundaries } from '@/lib/tts/boundaries';

const TTS_AUDIO_FORMAT = 'audio-16khz-32kbitrate-mono-mp3';
const MAX_CLIENT_TTS_CACHE_ITEMS = 64;

export interface TTSAudioBlobResult {
  blob: Blob;
  source: 'client-cache' | 'network';
  boundaryKey?: string;
  hasBoundaries?: boolean;
}

export type TTSAudioSource =
  | ({ kind: 'blob' } & TTSAudioBlobResult)
  | {
      kind: 'stream';
      mediaSource: MediaSource;
      complete: Promise<Blob | null>;
      abort: () => void;
      boundaryKey?: string;
      hasBoundaries?: boolean;
    };

function clientCacheName(generation: string | null): string {
  return `${CLIENT_TTS_CACHE_PREFIX}${generation ?? 'anon'}`;
}

function canUseClientCache(): boolean {
  return (
    typeof caches !== 'undefined' &&
    typeof crypto !== 'undefined' &&
    Boolean(crypto.subtle) &&
    typeof window !== 'undefined'
  );
}

async function clientCacheKeyUrl(ssml: string, outputFormat = TTS_AUDIO_FORMAT): Promise<string | null> {
  if (!canUseClientCache()) return null;
  const data = new TextEncoder().encode(`${outputFormat}\0${ssml}`);
  const digest = await crypto.subtle.digest('SHA-256', data);
  const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
  return `${window.location.origin}/__tts_audio_cache__/${hex}`;
}

async function readClientCachedAudio(
  ssml: string,
  generation: string | null,
): Promise<{ blob: Blob; boundaryKey?: string; hasBoundaries?: boolean } | null> {
  try {
    const keyUrl = await clientCacheKeyUrl(ssml);
    if (!keyUrl) return null;
    const cache = await caches.open(clientCacheName(generation));
    const match = await cache.match(keyUrl);
    if (!match) return null;
    const blob = await match.blob();
    if (!blob.size) return null;
    const boundaryKey = match.headers?.get('X-TTS-Key') || undefined;
    const hasBoundaries = match.headers?.get('X-TTS-Boundaries') === '1';
    return { blob, boundaryKey, hasBoundaries };
  } catch {
    return null;
  }
}

async function writeClientCachedAudio(
  ssml: string,
  blob: Blob,
  generation: string | null,
  meta?: { boundaryKey?: string; hasBoundaries?: boolean },
): Promise<void> {
  if (!blob.size || blob.size > 8 * 1024 * 1024) return;
  if (generation !== getAccessGeneration()) return;
  try {
    const keyUrl = await clientCacheKeyUrl(ssml);
    if (!keyUrl || generation !== getAccessGeneration()) return;
    const cache = await caches.open(clientCacheName(generation));
    if (generation !== getAccessGeneration()) return;
    const headers: Record<string, string> = { 'Content-Type': blob.type || 'audio/mpeg' };
    if (meta?.boundaryKey) headers['X-TTS-Key'] = meta.boundaryKey;
    if (meta?.hasBoundaries) headers['X-TTS-Boundaries'] = '1';
    await cache.put(keyUrl, new Response(blob, { headers }));
    const keys = await cache.keys();
    const audioPrefix = `${window.location.origin}/__tts_audio_cache__/`;
    const boundsPrefix = `${window.location.origin}/__tts_bounds_cache__/`;
    const audioKeys = keys.filter((req) => req.url.startsWith(audioPrefix));
    const boundsKeys = keys.filter((req) => req.url.startsWith(boundsPrefix));
    let deletedBoundsCount = 0;
    if (audioKeys.length > MAX_CLIENT_TTS_CACHE_ITEMS) {
      const overflow = audioKeys.length - MAX_CLIENT_TTS_CACHE_ITEMS;
      for (let i = 0; i < overflow; i += 1) {
        const entry = await cache.match(audioKeys[i]);
        const bKey = entry?.headers?.get('X-TTS-Key');
        await cache.delete(audioKeys[i]);
        if (bKey && await cache.delete(`${boundsPrefix}${bKey}`)) {
          deletedBoundsCount += 1;
        }
      }
    }
    const audioCountAfter = Math.min(audioKeys.length, MAX_CLIENT_TTS_CACHE_ITEMS);
    // Avoid reading every cached audio entry on steady-state writes; only scan for
    // orphan boundaries when boundary count exceeds remaining audio entries.
    if (boundsKeys.length - deletedBoundsCount > audioCountAfter) {
      const liveBoundKeys = new Set<string>();
      const remainingAudio = audioKeys.slice(Math.max(0, audioKeys.length - MAX_CLIENT_TTS_CACHE_ITEMS));
      for (const req of remainingAudio) {
        const entry = await cache.match(req);
        const bKey = entry?.headers?.get('X-TTS-Key');
        if (bKey) liveBoundKeys.add(`${boundsPrefix}${bKey}`);
      }
      for (const req of boundsKeys) {
        if (!liveBoundKeys.has(req.url)) {
          await cache.delete(req);
        }
      }
    }
  } catch {
    // Client cache failures must never interrupt playback.
  }
}

export async function fetchTTSBoundariesMeta(
  boundaryKey: string,
  signal?: AbortSignal,
): Promise<{ boundaries: TTSBoundaries; complete: boolean } | null> {
  if (!/^[0-9a-f]{64}$/.test(boundaryKey)) return null;
  const generation = getAccessGeneration();
  const cacheUrl = canUseClientCache()
    ? `${window.location.origin}/__tts_bounds_cache__/${boundaryKey}`
    : null;
  if (cacheUrl) {
    try {
      const cache = await caches.open(clientCacheName(generation));
      const match = await cache.match(cacheUrl);
      if (match) {
        const parsed = await match.json() as TTSBoundaries;
        if (parsed && (Array.isArray(parsed.w) || Array.isArray(parsed.s))) {
          return { boundaries: parsed, complete: true };
        }
      }
    } catch {
      // Ignore client boundary cache read errors.
    }
  }
  try {
    const response = await fetch(`/api/tts/boundaries?k=${boundaryKey}`, {
      credentials: 'same-origin',
      redirect: 'error',
      signal,
    });
    if (response.status === 204 || !response.ok) return null;
    if (generation !== getAccessGeneration()) return null;
    const raw = await response.text();
    if (!raw) return null;
    const parsed = JSON.parse(raw) as TTSBoundaries;
    if (!parsed || (!Array.isArray(parsed.w) && !Array.isArray(parsed.s))) return null;
    const complete = !response.headers?.get('Cache-Control')?.includes('no-store');
    if (cacheUrl && complete) {
      try {
        const cache = await caches.open(clientCacheName(generation));
        await cache.put(cacheUrl, new Response(raw, {
          headers: { 'Content-Type': 'application/json; charset=utf-8' },
        }));
      } catch {
        // Ignore boundary cache write failures.
      }
    }
    return { boundaries: parsed, complete };
  } catch {
    return null;
  }
}

export async function fetchTTSBoundaries(
  boundaryKey: string,
  signal?: AbortSignal,
): Promise<TTSBoundaries | null> {
  const result = await fetchTTSBoundariesMeta(boundaryKey, signal);
  return result?.boundaries ?? null;
}

export async function deleteCachedTTSAudio(ssml: string): Promise<void> {
  try {
    const keyUrl = await clientCacheKeyUrl(ssml);
    if (!keyUrl) return;
    const cache = await caches.open(clientCacheName(getAccessGeneration()));
    const match = await cache.match(keyUrl);
    const bKey = match?.headers?.get('X-TTS-Key');
    await cache.delete(keyUrl);
    if (bKey) {
      await cache.delete(`${window.location.origin}/__tts_bounds_cache__/${bKey}`);
    }
  } catch {
    // Ignore cache cleanup errors.
  }
}

export type TTSChunkStreamSource =
  | {
      kind: 'blob';
      blob: Blob;
      source: 'client-cache' | 'network';
      boundaryKey?: string;
      hasBoundaries?: boolean;
    }
  | {
      kind: 'reader';
      reader: ReadableStreamDefaultReader<Uint8Array>;
      abort: () => void;
      boundaryKey?: string;
      hasBoundaries?: boolean;
      finalize: (blob: Blob) => void;
    };

export function getMediaSourceConstructor(): typeof MediaSource | null {
  if (
    typeof MediaSource !== 'undefined' &&
    typeof MediaSource.isTypeSupported === 'function' &&
    MediaSource.isTypeSupported('audio/mpeg')
  ) {
    return MediaSource;
  }
  const managed = (globalThis as { ManagedMediaSource?: typeof MediaSource }).ManagedMediaSource;
  if (
    typeof managed !== 'undefined' &&
    typeof managed.isTypeSupported === 'function' &&
    managed.isTypeSupported('audio/mpeg')
  ) {
    return managed;
  }
  return null;
}

export function canUseMP3MediaSource(): boolean {
  return getMediaSourceConstructor() !== null;
}

function createStreamingAudioSource(
  response: Response,
  ssml: string,
  generation: string | null,
  signal: AbortSignal,
  ensureCurrent: () => void,
  meta: { boundaryKey?: string; hasBoundaries?: boolean },
): TTSAudioSource | null {
  const reader = response.body?.getReader();
  const MediaSourceCtor = getMediaSourceConstructor();
  if (!reader || !MediaSourceCtor) return null;

  const mediaSource = new MediaSourceCtor();
  const collected: Uint8Array[] = [];
  let collectedBytes = 0;
  let aborted = false;
  let settled = false;
  let resolveComplete!: (blob: Blob | null) => void;
  let onSourceOpen: (() => void) | null = null;
  let cleanupWaitUpdateEnd: (() => void) | null = null;

  const complete = new Promise<Blob | null>((resolve) => {
    resolveComplete = resolve;
  });

  const cancelReader = () => {
    if (aborted) return;
    aborted = true;
    void reader.cancel().catch(() => {});
  };

  const finish = (blob: Blob | null) => {
    if (settled) return;
    settled = true;
    signal.removeEventListener('abort', abort);
    if (onSourceOpen) {
      mediaSource.removeEventListener('sourceopen', onSourceOpen);
      onSourceOpen = null;
    }
    cleanupWaitUpdateEnd?.();
    cleanupWaitUpdateEnd = null;
    resolveComplete(blob);
  };

  const abort = () => {
    cancelReader();
    finish(null);
  };

  const runPump = async () => {
    if (aborted || signal.aborted || generation !== getAccessGeneration()) {
      abort();
      return;
    }
    let sourceBuffer: SourceBuffer;
    try {
      sourceBuffer = mediaSource.addSourceBuffer('audio/mpeg');
    } catch {
      cancelReader();
      try {
        if (mediaSource.readyState === 'open') mediaSource.endOfStream('decode');
      } catch {
        // Ignore close errors.
      }
      finish(null);
      return;
    }

    const waitUpdateEnd = () =>
      new Promise<void>((res) => {
        if (aborted || !sourceBuffer.updating) {
          res();
          return;
        }
        const onUpdateEnd = () => {
          cleanupWaitUpdateEnd = null;
          res();
        };
        cleanupWaitUpdateEnd = () => {
          sourceBuffer.removeEventListener('updateend', onUpdateEnd);
          res();
        };
        sourceBuffer.addEventListener('updateend', onUpdateEnd, { once: true });
      });

    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || !value.byteLength) continue;
        if (aborted || signal.aborted || generation !== getAccessGeneration()) {
          abort();
          return;
        }
        collected.push(value);
        collectedBytes += value.byteLength;
        await waitUpdateEnd();
        if (aborted || mediaSource.readyState !== 'open') {
          abort();
          return;
        }
        sourceBuffer.appendBuffer(value);
        await waitUpdateEnd();
      }
      if (aborted || signal.aborted || generation !== getAccessGeneration()) {
        abort();
        return;
      }
      ensureCurrent();
      if (mediaSource.readyState === 'open') {
        try {
          mediaSource.endOfStream();
        } catch {
          // Ignore stream close errors after abort/error.
        }
      }
      if (collectedBytes > 0) {
        const blob = new Blob(collected as BlobPart[], { type: 'audio/mpeg' });
        void writeClientCachedAudio(ssml, blob, generation, meta);
        finish(blob);
        return;
      }
      finish(null);
    } catch {
      cancelReader();
      try {
        if (mediaSource.readyState === 'open') mediaSource.endOfStream('network');
      } catch {
        // Ignore stream error close failures.
      }
      finish(null);
    }
  };

  signal.addEventListener('abort', abort, { once: true });
  if (mediaSource.readyState === 'open') {
    void runPump();
  } else {
    onSourceOpen = () => {
      onSourceOpen = null;
      void runPump();
    };
    mediaSource.addEventListener('sourceopen', onSourceOpen, { once: true });
  }

  return {
    kind: 'stream',
    mediaSource,
    complete,
    abort,
    boundaryKey: meta.boundaryKey,
    hasBoundaries: meta.hasBoundaries,
  };
}

async function fetchTTSResponse(
  ssml: string,
  signal: AbortSignal,
  refreshAudio: boolean,
  generation: string | null,
): Promise<{ response: Response; ensureCurrent: () => void }> {
  const response = await fetch('/api/ssml', {
    credentials: 'same-origin',
    redirect: 'error',
    ...(refreshAudio ? { cache: 'no-store' as const } : {}),
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ssml,
      output_format: TTS_AUDIO_FORMAT,
      refresh_audio: refreshAudio || undefined,
    }),
    signal,
  });

  const ensureCurrent = () => {
    if (!signal.aborted && generation === getAccessGeneration()) return;
    if (!response.bodyUsed) void response.body?.cancel().catch(() => {});
    signal.throwIfAborted();
    throw cancelled();
  };
  ensureCurrent();
  handleAuthResponse(response, generation);
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    if (response.status !== 401) ensureCurrent();
    throw new TTSRequestError(
      response.status,
      typeof body?.code === 'string' ? body.code : undefined,
      parseTTSRetryAfter(response.headers?.get('Retry-After') ?? null),
    );
  }
  return { response, ensureCurrent };
}

async function readValidatedAudioBlob(
  response: Response,
  ensureCurrent: () => void,
  signal: AbortSignal,
): Promise<Blob> {
  ensureCurrent();
  const blobPromise = response.blob();
  const audio = await new Promise<Blob>((resolve, reject) => {
    const onAbort = () => {
      void blobPromise.catch(() => {});
      reject(signal.reason ?? cancelled());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    blobPromise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
  ensureCurrent();
  const mediaType = audio.type.split(';', 1)[0].trim();
  if (!audio.size || (mediaType && !mediaType.startsWith('audio/') &&
      mediaType !== 'application/octet-stream')) {
    throw new TTSRequestError(502, 'invalid_audio');
  }
  return audio;
}

async function readCachedTTSBlob(
  ssml: string,
  signal: AbortSignal,
  generation: string | null,
): Promise<TTSAudioBlobResult | null> {
  const cached = await readClientCachedAudio(ssml, generation);
  signal.throwIfAborted();
  if (generation !== getAccessGeneration()) throw cancelled();
  if (!cached) return null;
  return {
    blob: cached.blob,
    source: 'client-cache',
    boundaryKey: cached.boundaryKey,
    hasBoundaries: cached.hasBoundaries,
  };
}

export async function fetchTTSAudioBlob(
  ssml: string,
  signal: AbortSignal,
  refreshAudio = false,
): Promise<TTSAudioBlobResult> {
  signal.throwIfAborted();
  const generation = getAccessGeneration();
  if (!refreshAudio && canUseClientCache()) {
    const cached = await readCachedTTSBlob(ssml, signal, generation);
    if (cached) return cached;
  }

  const { response, ensureCurrent } = await fetchTTSResponse(ssml, signal, refreshAudio, generation);
  const boundaryKey = response.headers?.get('X-TTS-Key') || undefined;
  const hasBoundaries = response.headers?.get('X-TTS-Boundaries') === '1';
  const blob = await readValidatedAudioBlob(response, ensureCurrent, signal);
  void writeClientCachedAudio(ssml, blob, generation, { boundaryKey, hasBoundaries });
  return { blob, source: 'network', boundaryKey, hasBoundaries };
}

export async function requestTTSAudioSource(
  ssml: string,
  signal: AbortSignal,
  refreshAudio = false,
): Promise<TTSAudioSource> {
  signal.throwIfAborted();
  const generation = getAccessGeneration();
  if (!refreshAudio && canUseClientCache()) {
    const cached = await readCachedTTSBlob(ssml, signal, generation);
    if (cached) return { kind: 'blob', ...cached };
  }

  const { response, ensureCurrent } = await fetchTTSResponse(ssml, signal, refreshAudio, generation);
  const cacheHeader = response.headers?.get('X-TTS-Cache');
  const boundaryKey = response.headers?.get('X-TTS-Key') || undefined;
  const hasBoundaries = response.headers?.get('X-TTS-Boundaries') === '1';
  const meta = { boundaryKey, hasBoundaries };
  const contentType = response.headers?.get('Content-Type')?.split(';', 1)[0].trim() ?? '';
  const isMP3 = !contentType || contentType === 'audio/mpeg' || contentType === 'application/octet-stream';
  if (!refreshAudio && cacheHeader !== 'hit' && isMP3 && canUseMP3MediaSource()) {
    const stream = createStreamingAudioSource(response, ssml, generation, signal, ensureCurrent, meta);
    if (stream) return stream;
  }

  const blob = await readValidatedAudioBlob(response, ensureCurrent, signal);
  void writeClientCachedAudio(ssml, blob, generation, meta);
  return { kind: 'blob', blob, source: 'network', boundaryKey, hasBoundaries };
}

/**
 * Fetches raw audio bytes (cached blob or live ReadableStream reader) for appending
 * directly into a continuous MediaSource SourceBuffer without per-chunk MediaSource setup.
 */
export async function requestTTSChunkSource(
  ssml: string,
  signal: AbortSignal,
  refreshAudio = false,
): Promise<TTSChunkStreamSource> {
  signal.throwIfAborted();
  const generation = getAccessGeneration();
  if (!refreshAudio && canUseClientCache()) {
    const cached = await readCachedTTSBlob(ssml, signal, generation);
    if (cached) return { kind: 'blob', ...cached };
  }

  const { response, ensureCurrent } = await fetchTTSResponse(ssml, signal, refreshAudio, generation);
  const cacheHeader = response.headers?.get('X-TTS-Cache');
  const boundaryKey = response.headers?.get('X-TTS-Key') || undefined;
  const hasBoundaries = response.headers?.get('X-TTS-Boundaries') === '1';
  const meta = { boundaryKey, hasBoundaries };
  const contentType = response.headers?.get('Content-Type')?.split(';', 1)[0].trim() ?? '';
  const isMP3 = !contentType || contentType === 'audio/mpeg' || contentType === 'application/octet-stream';
  const reader = !refreshAudio && cacheHeader !== 'hit' && isMP3 ? response.body?.getReader() : null;
  if (reader) {
    let aborted = false;
    const abort = () => {
      if (aborted) return;
      aborted = true;
      void reader.cancel().catch(() => {});
    };
    signal.addEventListener('abort', abort, { once: true });
    return {
      kind: 'reader',
      reader,
      abort,
      boundaryKey,
      hasBoundaries,
      finalize: (blob: Blob) => {
        signal.removeEventListener('abort', abort);
        if (generation === getAccessGeneration() && blob.size > 0) {
          void writeClientCachedAudio(ssml, blob, generation, meta);
        }
      },
    };
  }

  const blob = await readValidatedAudioBlob(response, ensureCurrent, signal);
  void writeClientCachedAudio(ssml, blob, generation, meta);
  return { kind: 'blob', blob, source: 'network', boundaryKey, hasBoundaries };
}

export async function requestTTSAudio(ssml: string, signal: AbortSignal, refreshAudio = false) {
  const { blob } = await fetchTTSAudioBlob(ssml, signal, refreshAudio);
  return blob;
}

export type TTSErrorKind = 'cancelled' | 'timeout' | 'network' | 'rate-limit' |
  'invalid-ssml' | 'unauthorized' | 'permission' | 'transient' | 'permanent';

export class TTSRequestError extends Error {
  constructor(
    public readonly status: number,
    public readonly code?: string,
    public readonly retryAfterMs = 0,
  ) {
    super(status === 429 ? t('语音服务繁忙，请稍后重试') : t('语音请求失败（{0}）', status));
    this.name = 'TTSRequestError';
  }
}

export function classifyTTSError(error: unknown): TTSErrorKind {
  const name = error && typeof error === 'object' && 'name' in error ? error.name : '';
  if (name === 'AbortError') return 'cancelled';
  if (name === 'TimeoutError') return 'timeout';
  if (name === 'NotAllowedError') return 'permission';
  if (error instanceof TTSRequestError) {
    if (error.status === 401 || error.status === 403) return 'unauthorized';
    if (error.code === 'invalid_ssml' && [400, 422].includes(error.status)) return 'invalid-ssml';
    if (error.status === 429) return 'rate-limit';
    if (error.status === 408 || error.status === 504) return 'timeout';
    if ([500, 502, 503].includes(error.status)) return 'transient';
    return 'permanent';
  }
  if (name === 'TypeError') return 'network';
  return 'permanent';
}

export function parseTTSRetryAfter(value: string | null, now = Date.now()): number {
  const header = value?.trim();
  if (!header) return 0;
  const seconds = /^(\d+)(?:\.(\d+))?$/.exec(header);
  if (seconds) {
    const fraction = seconds[2] ?? '';
    const millis = Number(fraction.slice(0, 3).padEnd(3, '0'));
    const delay = Number(seconds[1]) * 1000 + millis + Number(/[1-9]/.test(fraction.slice(3)));
    return Number.isSafeInteger(delay) ? delay : 0;
  }
  const date = new Date(header);
  if (!Number.isFinite(date.getTime()) || date.toUTCString() !== header) return 0;
  return Math.max(0, date.getTime() - now);
}

function cancelled(): Error {
  return Object.assign(new Error(t('朗读操作已取消')), { name: 'AbortError' });
}

export function waitForRetry(delayMs: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(cancelled()); return; }
    const abort = () => { clearTimeout(timer); reject(cancelled()); };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, delayMs);
    signal.addEventListener('abort', abort, { once: true });
  });
}

export async function retryTTSRequest<T>(
  request: () => Promise<T>,
  options: {
    signal: AbortSignal;
    onRetry?: (attempt: number, delayMs: number, kind: TTSErrorKind) => void;
  },
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    if (options.signal.aborted) throw cancelled();
    try {
      const result = await request();
      if (options.signal.aborted) throw cancelled();
      return result;
    } catch (error) {
      if (options.signal.aborted) throw cancelled();
      const kind = classifyTTSError(error);
      const retryable = ['timeout', 'network', 'rate-limit', 'transient'].includes(kind);
      const delay = Math.max(500 * 2 ** attempt,
        error instanceof TTSRequestError ? error.retryAfterMs : 0);
      // Do not retry earlier than a provider's long Retry-After instruction.
      if (!retryable || attempt >= 2 || delay > 60_000) throw error;
      options.onRetry?.(attempt + 1, delay, kind);
      await waitForRetry(delay, options.signal);
    }
  }
}
