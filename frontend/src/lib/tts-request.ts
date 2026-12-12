import { handleAuthResponse } from '@/lib/api';
import { getAccessGeneration } from '@/lib/library-access';

export async function requestTTSAudio(ssml: string, signal: AbortSignal, refreshAudio = false) {
  signal.throwIfAborted();
  const generation = getAccessGeneration();
  const response = await fetch('/api/ssml', {
    credentials: 'same-origin',
    redirect: 'error',
    cache: 'no-store',
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ssml,
      output_format: 'audio-24khz-48kbitrate-mono-mp3',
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
      parseTTSRetryAfter(response.headers.get('Retry-After')),
    );
  }

  const audio = await response.blob();
  ensureCurrent();
  const mediaType = audio.type.split(';', 1)[0].trim();
  if (!audio.size || (mediaType && !mediaType.startsWith('audio/') &&
      mediaType !== 'application/octet-stream')) {
    throw new TTSRequestError(502, 'invalid_audio');
  }
  return audio;
}

export type TTSErrorKind = 'cancelled' | 'timeout' | 'network' | 'rate-limit' |
  'invalid-ssml' | 'unauthorized' | 'permission' | 'transient' | 'permanent';

export class TTSRequestError extends Error {
  constructor(
    public readonly status: number,
    public readonly code?: string,
    public readonly retryAfterMs = 0,
  ) {
    super(status === 429 ? '语音服务繁忙，请稍后重试' : `语音请求失败（${status}）`);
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
  return Object.assign(new Error('朗读操作已取消'), { name: 'AbortError' });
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
