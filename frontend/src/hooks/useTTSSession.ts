import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import {
  TTS_SESSION_TTL,
  getTTSSessionKey,
  type TTSSessionSnapshot,
} from '@/lib/tts-helpers';
import { accessStorageKey, getAccessGeneration } from '@/lib/library-access';
import type { TTSMark } from '@/lib/tts';
import type { ReaderViewHandle } from '@/lib/types';

interface UseTTSSessionOptions {
  bookId?: string;
  viewRef: RefObject<ReaderViewHandle | null>;
  currentMarkRef: RefObject<TTSMark | null>;
}

export function useTTSSession({
  bookId,
  viewRef,
  currentMarkRef,
}: UseTTSSessionOptions) {
  const [generation] = useState(getAccessGeneration);
  const legacyKey = getTTSSessionKey(bookId);
  const key = legacyKey ? accessStorageKey(legacyKey, generation) : null;
  const pendingRef = useRef<{ key: string; snapshot: TTSSessionSnapshot } | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastWriteRef = useRef<{ key: string; timestamp: number } | null>(null);
  const writePending = useCallback(() => {
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    timerRef.current = null;
    const pending = pendingRef.current;
    pendingRef.current = null;
    if (!pending || generation !== getAccessGeneration()) return;
    try {
      localStorage.setItem(pending.key, JSON.stringify(pending.snapshot));
      lastWriteRef.current = { key: pending.key, timestamp: Date.now() };
    } catch {
      // Storage availability must never interrupt narration.
    }
  }, [generation]);
  useEffect(() => writePending, [bookId, writePending]);
  const loadTTSSession = useCallback((): TTSSessionSnapshot | null => {
    if (!key || generation !== getAccessGeneration()) return null;

    try {
      const saved = localStorage.getItem(key);
      if (!saved) return null;

      const parsed = JSON.parse(saved);
      if (typeof parsed?.cfi === 'string' && parsed.cfi.trim() &&
          Number.isSafeInteger(parsed.timestamp) && parsed.timestamp >= 0) {
        const age = Date.now() - parsed.timestamp;
        if (age >= 0 && age <= TTS_SESSION_TTL) {
          return { cfi: parsed.cfi.trim(), timestamp: parsed.timestamp };
        }
      }
      localStorage.removeItem(key);
    } catch {
      return null;
    }
    return null;
  }, [generation, key]);

  const saveTTSSession = useCallback((flush = false) => {
    if (generation !== getAccessGeneration()) return;
    const cfi = currentMarkRef.current?.cfi || viewRef.current?.lastLocation?.cfi;
    if (!key || !cfi) return;

    const snapshot = { cfi, timestamp: Date.now() };

    pendingRef.current = { key, snapshot };
    const lastWrite = lastWriteRef.current;
    const elapsed = lastWrite?.key === key ? snapshot.timestamp - lastWrite.timestamp : Infinity;
    if (flush || elapsed < 0 || elapsed >= 2000) {
      writePending();
    } else if (timerRef.current === null) {
      timerRef.current = setTimeout(writePending, 2000 - elapsed);
    }
  }, [currentMarkRef, generation, key, viewRef, writePending]);

  const flushTTSSession = useCallback(() => saveTTSSession(true), [saveTTSSession]);

  const clearTTSSession = useCallback(() => {
    if (generation !== getAccessGeneration()) return;
    if (!key) return;
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    timerRef.current = null;
    pendingRef.current = null;
    lastWriteRef.current = null;

    try {
      localStorage.removeItem(key);
    } catch {
      // Ignore storage cleanup failures.
    }
  }, [generation, key]);

  return {
    loadTTSSession,
    saveTTSSession,
    flushTTSSession,
    clearTTSSession,
  };
}
