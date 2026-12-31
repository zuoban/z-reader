import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useTTSMediaSession } from '@/hooks/useTTSMediaSession';
import { normalizeMetadataText } from '@/lib/tts-helpers';
import type { TTSMark, TTSState } from '@/lib/tts';
import type { ReaderViewHandle } from '@/lib/types';

const originalMediaSessionDescriptor = Object.getOwnPropertyDescriptor(
  navigator,
  'mediaSession',
);

function removeMediaSession() {
  delete (navigator as unknown as Record<string, unknown>).mediaSession;
}

function installMediaSession(
  setActionHandler: ReturnType<
    typeof vi.fn<(action: MediaSessionAction, handler: MediaSessionActionHandler | null) => void>
  > = vi.fn(),
  setPositionState?: ReturnType<typeof vi.fn<(state?: MediaPositionState) => void>>,
) {
  class MockMediaMetadata {
    constructor(public value: MediaMetadataInit) {}
  }
  vi.stubGlobal('MediaMetadata', MockMediaMetadata);
  const session = {
    metadata: null as MockMediaMetadata | null,
    playbackState: 'none' as MediaSessionPlaybackState,
    setActionHandler,
    ...(setPositionState ? { setPositionState } : {}),
  };
  Object.defineProperty(navigator, 'mediaSession', {
    configurable: true,
    value: session,
  });
  return { session, MockMediaMetadata };
}

function createOptions(view: ReaderViewHandle | null) {
  return {
    viewRef: { current: view },
    normalizeMetadataText,
    onPause: vi.fn(),
    startRef: { current: vi.fn(async () => {}) },
    stopRef: { current: vi.fn() },
    nextRef: { current: vi.fn(async () => {}) },
    prevRef: { current: vi.fn(async () => {}) },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  if (originalMediaSessionDescriptor) {
    Object.defineProperty(navigator, 'mediaSession', originalMediaSessionDescriptor);
  } else {
    removeMediaSession();
  }
});

const EXPECTED_ARTWORK = [
  { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
  { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png' },
];

describe('useTTSMediaSession', () => {
  it('keeps controls registered and does not clear playback state on word updates', () => {
    const { session } = installMediaSession();
    const view = { book: { metadata: { title: 'Book', author: 'Author' } } } as ReaderViewHandle;
    const options = createOptions(view);

    const { rerender, unmount } = renderHook(
      ({ state, mark }: { state: TTSState; mark: TTSMark | null }) =>
        useTTSMediaSession({ ...options, state, currentMark: mark }),
      { initialProps: { state: 'playing' as TTSState, mark: { name: '0', text: 'first' } as TTSMark | null } },
    );

    const metadata = session.metadata;
    expect(metadata?.value).toEqual({
      title: 'Book',
      artist: 'Author',
      album: 'Z Reader',
      artwork: EXPECTED_ARTWORK,
    });

    rerender({ state: 'playing', mark: { name: '1', text: 'second' } });
    expect(session.setActionHandler).toHaveBeenCalledTimes(7);
    expect(session.playbackState).toBe('playing');
    expect(session.metadata).toBe(metadata);

    rerender({ state: 'paused', mark: { name: '1', text: 'second' } });
    expect(session.setActionHandler).toHaveBeenCalledTimes(7);
    expect(session.playbackState).toBe('paused');

    const play = session.setActionHandler.mock.calls.find(call => call[0] === 'play')?.[1];
    act(() => play?.({ action: 'play' }));
    expect(options.startRef.current).toHaveBeenCalledOnce();

    unmount();
    expect(session.playbackState).toBe('none');
  });

  it('safely no-ops when navigator.mediaSession is missing', () => {
    removeMediaSession();
    expect('mediaSession' in navigator).toBe(false);
    const options = createOptions(null);

    const { rerender, unmount } = renderHook(
      ({ state }: { state: TTSState }) =>
        useTTSMediaSession({ ...options, state, currentMark: null }),
      { initialProps: { state: 'playing' as TTSState } },
    );

    rerender({ state: 'paused' });
    rerender({ state: 'stopped' });
    expect(() => unmount()).not.toThrow();
  });

  it('skips MediaMetadata updates when MediaMetadata is unavailable', () => {
    const { session } = installMediaSession();
    vi.stubGlobal('MediaMetadata', undefined);
    const options = createOptions({
      book: { metadata: { title: 'Book', author: 'Author' } },
    } as ReaderViewHandle);

    const { unmount } = renderHook(() =>
      useTTSMediaSession({ ...options, state: 'playing', currentMark: null }),
    );

    expect(session.metadata).toBeNull();
    expect(session.playbackState).toBe('playing');
    expect(session.setActionHandler).toHaveBeenCalledTimes(7);

    unmount();
    expect(session.playbackState).toBe('none');
  });

  it('sets playbackState to none in stopped state and updates fallback metadata', () => {
    const { session } = installMediaSession();
    const options = createOptions(null);

    const { rerender } = renderHook(
      ({ state, mark }: { state: TTSState; mark: TTSMark | null }) =>
        useTTSMediaSession({ ...options, state, currentMark: mark }),
      {
        initialProps: {
          state: 'playing' as TTSState,
          mark: { name: '0', text: '当前正在朗读的句子' } as TTSMark | null,
        },
      },
    );

    expect(session.playbackState).toBe('playing');
    expect(session.metadata?.value).toEqual({
      title: '当前正在朗读的句子',
      artist: 'Z Reader',
      album: 'Z Reader',
      artwork: EXPECTED_ARTWORK,
    });

    rerender({ state: 'stopped', mark: null });
    expect(session.playbackState).toBe('none');
    expect(session.metadata?.value).toEqual({
      title: 'Z Reader 朗读',
      artist: 'Z Reader',
      album: 'Z Reader',
      artwork: EXPECTED_ARTWORK,
    });
  });

  it('invokes pause, stop, previoustrack, and nexttrack action handlers', () => {
    const { session } = installMediaSession();
    const options = createOptions({
      book: { metadata: { title: 'Book', author: 'Author' } },
    } as ReaderViewHandle);

    renderHook(() =>
      useTTSMediaSession({ ...options, state: 'playing', currentMark: null }),
    );

    const handlers = new Map(
      session.setActionHandler.mock.calls.map(([action, handler]) => [action, handler]),
    );

    act(() => {
      handlers.get('play')?.({ action: 'play' });
      handlers.get('pause')?.({ action: 'pause' });
      handlers.get('stop')?.({ action: 'stop' });
      handlers.get('previoustrack')?.({ action: 'previoustrack' });
      handlers.get('nexttrack')?.({ action: 'nexttrack' });
    });

    expect(options.startRef.current).toHaveBeenCalledOnce();
    expect(options.onPause).toHaveBeenCalledOnce();
    expect(options.stopRef.current).toHaveBeenCalledOnce();
    expect(options.prevRef.current).toHaveBeenCalledOnce();
    expect(options.nextRef.current).toHaveBeenCalledOnce();
  });

  it('tolerates setActionHandler throwing on unsupported actions during mount and unmount', () => {
    const setActionHandler = vi.fn(
      (action: MediaSessionAction, _handler: MediaSessionActionHandler | null) => {
        void _handler;
        if (action === 'stop' || action === 'previoustrack') {
          throw new TypeError(`Unsupported action: ${action}`);
        }
      },
    );
    const { session } = installMediaSession(setActionHandler);
    const options = createOptions(null);

    const { unmount } = renderHook(() =>
      useTTSMediaSession({ ...options, state: 'playing', currentMark: null }),
    );

    expect(setActionHandler).toHaveBeenCalledTimes(7);
    expect(session.playbackState).toBe('playing');

    const nextHandler = setActionHandler.mock.calls.find(
      (call) => call[0] === 'nexttrack',
    )?.[1];
    act(() => nextHandler?.({ action: 'nexttrack' }));
    expect(options.nextRef.current).toHaveBeenCalledOnce();

    expect(() => unmount()).not.toThrow();
    expect(session.playbackState).toBe('none');
    expect(setActionHandler).toHaveBeenCalledWith('play', null);
    expect(setActionHandler).toHaveBeenCalledWith('pause', null);
    expect(setActionHandler).toHaveBeenCalledWith('stop', null);
    expect(setActionHandler).toHaveBeenCalledWith('previoustrack', null);
    expect(setActionHandler).toHaveBeenCalledWith('nexttrack', null);
  });

  it('falls back to truncated mark text and default title/author when book metadata is missing', () => {
    const { session } = installMediaSession();
    const options = createOptions({ book: { metadata: {} } } as ReaderViewHandle);
    const longSentence = '这是一段超过三十二个字符长度的测试朗读文本内容用于验证标题截断逻辑是否正确';

    const { rerender } = renderHook(
      ({ mark }: { mark: TTSMark | null }) =>
        useTTSMediaSession({ ...options, state: 'playing', currentMark: mark }),
      { initialProps: { mark: { name: '0', text: longSentence } as TTSMark | null } },
    );

    expect(session.metadata?.value).toEqual({
      title: longSentence.slice(0, 32),
      artist: 'Z Reader',
      album: 'Z Reader',
      artwork: EXPECTED_ARTWORK,
    });

    rerender({ mark: { name: '1', text: '' } });
    expect(session.metadata?.value).toEqual({
      title: 'Z Reader 朗读',
      artist: 'Z Reader',
      album: 'Z Reader',
      artwork: EXPECTED_ARTWORK,
    });
  });

  it('clears all registered action handlers and resets playbackState on unmount', () => {
    const { session } = installMediaSession();
    const options = createOptions({
      book: { metadata: { title: 'Book', author: 'Author' } },
    } as ReaderViewHandle);

    const { unmount } = renderHook(() =>
      useTTSMediaSession({ ...options, state: 'playing', currentMark: null }),
    );

    session.setActionHandler.mockClear();
    unmount();

    expect(session.setActionHandler.mock.calls).toEqual([
      ['play', null],
      ['pause', null],
      ['stop', null],
      ['previoustrack', null],
      ['nexttrack', null],
      ['seekbackward', null],
      ['seekforward', null],
    ]);
    expect(session.playbackState).toBe('none');
  });

  it('updates setPositionState with valid finite bounds, deduplicates, tolerates errors, and clears on stop/unmount', () => {
    const setPositionState = vi.fn<(state?: MediaPositionState) => void>();
    installMediaSession(vi.fn(), setPositionState);
    const options = createOptions({
      book: { metadata: { title: 'Book', author: 'Author' } },
    } as ReaderViewHandle);

    const { rerender, unmount } = renderHook(
      ({ state, positionState }: {
        state: TTSState;
        positionState?: { duration: number; position: number; playbackRate?: number } | null;
      }) => useTTSMediaSession({ ...options, state, currentMark: null, positionState }),
      {
        initialProps: {
          state: 'playing' as TTSState,
          positionState: { duration: 40, position: 12, playbackRate: 1.25 } as {
            duration: number;
            position: number;
            playbackRate?: number;
          } | null,
        },
      },
    );

    expect(setPositionState).toHaveBeenCalledExactlyOnceWith({
      duration: 40,
      position: 12,
      playbackRate: 1.25,
    });

    // Identical positionState does not re-invoke setPositionState.
    rerender({ state: 'playing', positionState: { duration: 40, position: 12, playbackRate: 1.25 } });
    expect(setPositionState).toHaveBeenCalledTimes(1);

    // Invalid bounds (NaN, Infinity, duration <= 0, position < 0 or > duration, rate <= 0) are ignored.
    for (const invalid of [
      { duration: Number.NaN, position: 1, playbackRate: 1 },
      { duration: Number.POSITIVE_INFINITY, position: 1, playbackRate: 1 },
      { duration: 0, position: 0, playbackRate: 1 },
      { duration: -10, position: 0, playbackRate: 1 },
      { duration: 10, position: -1, playbackRate: 1 },
      { duration: 10, position: 12, playbackRate: 1 },
      { duration: 10, position: 5, playbackRate: 0 },
    ]) {
      rerender({ state: 'playing', positionState: invalid });
    }
    expect(setPositionState).toHaveBeenCalledTimes(1);

    // Throwing setPositionState is safely swallowed.
    setPositionState.mockImplementationOnce(() => {
      throw new TypeError('unsupported positionState');
    });
    expect(() => rerender({
      state: 'playing',
      positionState: { duration: 40, position: 15, playbackRate: 1 },
    })).not.toThrow();

    // Transitioning to stopped clears positionState once.
    setPositionState.mockClear();
    rerender({ state: 'stopped', positionState: { duration: 40, position: 15, playbackRate: 1 } });
    expect(setPositionState).toHaveBeenCalledExactlyOnceWith();

    // Unmount clears an active positionState.
    setPositionState.mockClear();
    rerender({ state: 'playing', positionState: { duration: 20, position: 5, playbackRate: 1 } });
    expect(setPositionState).toHaveBeenCalledTimes(1);
    unmount();
    expect(setPositionState).toHaveBeenLastCalledWith();
  });

  it('includes chapter metadata without reallocating MediaMetadata on word updates and wires seekbackward/seekforward', () => {
    const { session } = installMediaSession();
    const view = {
      book: { metadata: { title: 'Book', author: 'Author' } },
      lastLocation: { cfi: 'cfi-0', tocItem: { label: '第一章 初遇', href: 'ch1' } },
    } as ReaderViewHandle;
    const options = createOptions(view);
    const secondPause = vi.fn();

    const { rerender } = renderHook(
      ({ mark, chapterTitle, onPause }: {
        mark: TTSMark | null;
        chapterTitle?: string;
        onPause: () => void;
      }) => useTTSMediaSession({
        ...options,
        onPause,
        state: 'playing',
        currentMark: mark,
        chapterTitle,
      }),
      {
        initialProps: {
          mark: { name: '0', text: 'word-1' } as TTSMark | null,
          chapterTitle: undefined as string | undefined,
          onPause: options.onPause,
        },
      },
    );

    const firstMeta = session.metadata;
    expect(firstMeta?.value).toEqual({
      title: 'Book',
      artist: 'Author',
      album: '第一章 初遇',
      artwork: EXPECTED_ARTWORK,
    });

    // Word updates & onPause reference updates do not reallocate MediaMetadata or re-register handlers.
    rerender({ mark: { name: '1', text: 'word-2' }, chapterTitle: undefined, onPause: secondPause });
    expect(session.metadata).toBe(firstMeta);
    expect(session.setActionHandler).toHaveBeenCalledTimes(7);

    // Chapter change updates album metadata once.
    rerender({ mark: { name: '2', text: 'word-3' }, chapterTitle: '第二章 启程', onPause: secondPause });
    expect(session.metadata).not.toBe(firstMeta);
    expect(session.metadata?.value).toMatchObject({
      title: 'Book',
      artist: 'Author',
      album: '第二章 启程',
    });

    const handlers = new Map(
      session.setActionHandler.mock.calls.map(([action, handler]) => [action, handler]),
    );
    act(() => {
      handlers.get('pause')?.({ action: 'pause' });
      handlers.get('seekbackward')?.({ action: 'seekbackward' });
      handlers.get('seekforward')?.({ action: 'seekforward' });
    });
    expect(secondPause).toHaveBeenCalledOnce();
    expect(options.prevRef.current).toHaveBeenCalledOnce();
    expect(options.nextRef.current).toHaveBeenCalledOnce();
  });

  it('uses loaded book coverUrl as MediaMetadata artwork and falls back to app icons when absent', () => {
    const { session } = installMediaSession();
    const view = {
      book: { metadata: { title: 'Book', author: 'Author' } },
    } as ReaderViewHandle;
    const options = createOptions(view);

    const { rerender } = renderHook(
      ({ coverUrl }: { coverUrl?: string | null }) =>
        useTTSMediaSession({ ...options, state: 'playing', currentMark: null, coverUrl }),
      { initialProps: { coverUrl: null as string | null | undefined } },
    );

    expect(session.metadata?.value.artwork).toEqual(EXPECTED_ARTWORK);

    rerender({ coverUrl: 'blob:http://localhost/cover-1' });
    expect(session.metadata?.value.artwork).toEqual([{ src: 'blob:http://localhost/cover-1' }]);

    rerender({ coverUrl: null });
    expect(session.metadata?.value.artwork).toEqual(EXPECTED_ARTWORK);
  });

  it('defaults playbackRate to 1 when omitted from positionState', () => {
    const setPositionState = vi.fn<(state?: MediaPositionState) => void>();
    installMediaSession(vi.fn(), setPositionState);
    const options = createOptions({
      book: { metadata: { title: 'Book', author: 'Author' } },
    } as ReaderViewHandle);

    renderHook(() =>
      useTTSMediaSession({
        ...options,
        state: 'playing',
        currentMark: null,
        positionState: { duration: 20, position: 5 },
      }),
    );

    expect(setPositionState).toHaveBeenCalledWith({
      duration: 20,
      position: 5,
      playbackRate: 1,
    });
  });
});
