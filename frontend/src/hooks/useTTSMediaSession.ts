import { useCallback, useEffect, useRef } from 'react';
import { t } from '@/locales';
import type { MutableRefObject, RefObject } from 'react';
import type { TTSMark, TTSState } from '@/lib/tts';
import type { ReaderViewHandle } from '@/lib/types';

export interface TTSMediaPositionState {
  duration: number;
  position: number;
  playbackRate?: number;
}

interface UseTTSMediaSessionOptions {
  viewRef: RefObject<ReaderViewHandle | null>;
  state: TTSState;
  currentMark: TTSMark | null;
  chapterTitle?: string;
  coverUrl?: string | null;
  positionState?: TTSMediaPositionState | null;
  normalizeMetadataText: (value: unknown) => string;
  onPause: () => void;
  startRef: MutableRefObject<() => Promise<void>>;
  stopRef: MutableRefObject<() => void>;
  nextRef: MutableRefObject<() => Promise<void>>;
  prevRef: MutableRefObject<() => Promise<void>>;
}

const DEFAULT_ARTWORK: MediaImage[] = [
  { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
  { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png' },
];

function isValidPositionState(
  value: TTSMediaPositionState,
): boolean {
  const { duration, position, playbackRate } = value;
  if (!Number.isFinite(duration) || duration <= 0) return false;
  if (!Number.isFinite(position) || position < 0 || position > duration) return false;
  if (playbackRate !== undefined && (!Number.isFinite(playbackRate) || playbackRate <= 0)) {
    return false;
  }
  return true;
}

export function useTTSMediaSession({
  viewRef, state, currentMark, chapterTitle, coverUrl, positionState, normalizeMetadataText, onPause,
  startRef, stopRef, nextRef, prevRef,
}: UseTTSMediaSessionOptions) {
  const previousMetadata = useRef('');
  const lastPositionKeyRef = useRef<string | null>(null);
  const pauseRef = useRef(onPause);
  useEffect(() => {
    pauseRef.current = onPause;
  }, [onPause]);

  const updatePositionState = useCallback((next: TTSMediaPositionState | null) => {
    if (!('mediaSession' in navigator)) return;
    const session = navigator.mediaSession;
    if (typeof session.setPositionState !== 'function') return;

    if (!next) {
      if (lastPositionKeyRef.current === null) return;
      lastPositionKeyRef.current = null;
      try { session.setPositionState(); } catch { /* Unsupported or detached session. */ }
      return;
    }

    if (!isValidPositionState(next)) return;
    const playbackRate = next.playbackRate ?? 1;
    const key = `${next.duration}:${next.position}:${playbackRate}`;
    if (lastPositionKeyRef.current === key) return;
    try {
      session.setPositionState({
        duration: next.duration,
        position: next.position,
        playbackRate,
      });
      lastPositionKeyRef.current = key;
    } catch {
      /* Unsupported or rejected position state. */
    }
  }, []);

  useEffect(() => {
    if (!('mediaSession' in navigator) || typeof MediaMetadata === 'undefined') return;
    const bookTitle = normalizeMetadataText(viewRef.current?.book?.metadata?.title);
    const chapter = normalizeMetadataText(
      chapterTitle ?? viewRef.current?.lastLocation?.tocItem?.label,
    );
    const title = bookTitle || chapter || currentMark?.text?.slice(0, 32) || t('Z Reader 朗读');
    const artist = normalizeMetadataText(viewRef.current?.book?.metadata?.author) || 'Z Reader';
    const album = bookTitle && chapter && chapter !== bookTitle ? chapter : 'Z Reader';
    const artworkSrc = coverUrl || '';
    const key = JSON.stringify([title, artist, album, artworkSrc]);
    if (previousMetadata.current === key) return;
    previousMetadata.current = key;
    navigator.mediaSession.metadata = new MediaMetadata({
      title,
      artist,
      album,
      artwork: artworkSrc ? [{ src: artworkSrc }] : DEFAULT_ARTWORK,
    });
  }, [chapterTitle, coverUrl, currentMark?.text, normalizeMetadataText, state, viewRef]);

  useEffect(() => {
    if (!('mediaSession' in navigator)) return;
    navigator.mediaSession.playbackState =
      state === 'playing' ? 'playing' : state === 'paused' ? 'paused' : 'none';
    if (state === 'stopped') {
      updatePositionState(null);
    }
  }, [state, updatePositionState]);

  useEffect(() => {
    if (state === 'stopped') {
      updatePositionState(null);
      return;
    }
    if (positionState !== undefined) {
      updatePositionState(positionState);
    }
  }, [positionState, state, updatePositionState]);

  useEffect(() => {
    if (!('mediaSession' in navigator)) return;
    const session = navigator.mediaSession;
    const assign = (action: MediaSessionAction, handler: MediaSessionActionHandler | null) => {
      try { session.setActionHandler(action, handler); } catch { /* Unsupported action. */ }
    };
    assign('play', () => { void startRef.current(); });
    assign('pause', () => { pauseRef.current(); });
    assign('stop', () => { stopRef.current(); });
    assign('previoustrack', () => { void prevRef.current(); });
    assign('nexttrack', () => { void nextRef.current(); });
    assign('seekbackward', () => { void prevRef.current(); });
    assign('seekforward', () => { void nextRef.current(); });
    return () => {
      for (const action of [
        'play', 'pause', 'stop', 'previoustrack', 'nexttrack', 'seekbackward', 'seekforward',
      ] as const) {
        assign(action, null);
      }
      if (lastPositionKeyRef.current !== null && typeof session.setPositionState === 'function') {
        lastPositionKeyRef.current = null;
        try { session.setPositionState(); } catch { /* Unsupported or detached session. */ }
      }
      session.playbackState = 'none';
    };
  }, [prevRef, nextRef, startRef, stopRef]);

  return { updatePositionState };
}
