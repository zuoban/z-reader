import { useCallback, useEffect, useRef, useState } from 'react';
import { createAbortController } from '@/lib/config';
import { handleAuthResponse } from '@/lib/api';
import { getAccessGeneration } from '@/lib/library-access';
import { mergeVoicesWithFallback } from '@/lib/tts';
import { parseTTSRetryAfter, retryTTSRequest, TTSRequestError } from '@/lib/tts-request';
import { t } from '@/locales';
import type { Voice } from '@/lib/tts';

// The server can spend up to 30 seconds fetching voices before returning a fallback.
const VOICE_LIST_TIMEOUT_MS = 35_000;

async function fetchVoices(signal: AbortSignal, generation: string | null): Promise<Voice[] | null> {
  if (generation !== getAccessGeneration()) return null;
  const { controller, timeoutId } = createAbortController(VOICE_LIST_TIMEOUT_MS);
  const abortAttempt = () => {
    clearTimeout(timeoutId);
    controller.abort();
  };
  signal.addEventListener('abort', abortAttempt, { once: true });
  try {
    const response = await fetch('/api/voices', {
      credentials: 'same-origin',
      redirect: 'error',
      signal: controller.signal,
    });
    if (!response.ok || controller.signal.aborted || generation !== getAccessGeneration()) {
      void response.body?.cancel().catch(() => {});
      controller.signal.throwIfAborted();
      if (generation !== getAccessGeneration()) return null;
      handleAuthResponse(response, generation);
      if (response.status === 401) return null;
      throw new TTSRequestError(response.status, undefined,
        parseTTSRetryAfter(response.headers.get('Retry-After')));
    }

    const voices: unknown = await response.json();
    controller.signal.throwIfAborted();
    if (!Array.isArray(voices)) throw new Error('Invalid voice list');
    return voices;
  } catch (error) {
    controller.signal.throwIfAborted();
    throw error;
  } finally {
    clearTimeout(timeoutId);
    signal.removeEventListener('abort', abortAttempt);
  }
}

export function useTTSVoices(preferredVoiceName: string, enabled = false) {
  const [voices, setVoices] = useState<Voice[]>(() =>
    mergeVoicesWithFallback([], preferredVoiceName)
  );
  const [voicesLoading, setVoicesLoading] = useState(false);
  const [voicesError, setVoicesError] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const preferredVoiceRef = useRef(preferredVoiceName);
  const loadRef = useRef<{ controller: AbortController; promise: Promise<void> } | null>(null);

  const loadVoices = useCallback(() => {
    if (loadRef.current) return loadRef.current.promise;
    if (!mountedRef.current) return Promise.resolve();

    const lifetime = new AbortController();
    const { signal } = lifetime;
    const generation = getAccessGeneration();
    const isCurrent = () => !signal.aborted && generation === getAccessGeneration();
    setVoicesLoading(true);
    setVoicesError(null);
    const promise = retryTTSRequest(() => fetchVoices(signal, generation), { signal })
      .then(data => {
        if (data && isCurrent()) {
          setVoices(mergeVoicesWithFallback(data, preferredVoiceRef.current));
        }
      })
      .catch(() => {
        if (!isCurrent()) return;
        setVoicesError(t('声音列表加载失败，已保留可用声线。'));
      })
      .finally(() => {
        if (loadRef.current?.controller === lifetime) {
          loadRef.current = null;
          setVoicesLoading(false);
        }
      });
    loadRef.current = { controller: lifetime, promise };
    return promise;
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      const load = loadRef.current;
      loadRef.current = null;
      load?.controller.abort();
    };
  }, []);

  useEffect(() => {
    if (enabled) void loadVoices();
  }, [enabled, loadVoices]);

  // When preferred voice changes, re-merge into existing voices.
  useEffect(() => {
    preferredVoiceRef.current = preferredVoiceName;
    queueMicrotask(() => {
      if (!mountedRef.current || preferredVoiceRef.current !== preferredVoiceName) return;
      setVoices((prev) => mergeVoicesWithFallback(prev, preferredVoiceName));
    });
  }, [preferredVoiceName]);

  return {
    voices,
    voicesLoading,
    voicesError,
    loadVoices,
  };
}
