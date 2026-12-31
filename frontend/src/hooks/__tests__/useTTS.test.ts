import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useTTS } from '@/hooks/useTTS';
import { backendTTS } from '@/lib/tts';
import { deferred } from '@/test/deferred';
import { audioResponse, flushMediaEvents, installTestAudio, TestAudio } from '@/test/tts-audio';
import type { TTSMark } from '@/lib/tts';
import type { ReaderViewHandle, TTSSentence } from '@/lib/types';

const mocks = vi.hoisted(() => ({
  requestWakeLock: vi.fn(async () => {}), releaseWakeLock: vi.fn(async () => {}),
  loadVoices: vi.fn(async () => {}),
}));
vi.mock('@/lib/api', () => ({ getAuthHeaders: () => ({}), handleAuthResponse: () => {} }));
vi.mock('@/hooks/useWakeLock', () => ({ useWakeLock: () => mocks }));
vi.mock('@/hooks/useTTSVoices', () => ({ useTTSVoices: () => ({
  voices: [], voicesLoading: false, voicesError: null, loadVoices: mocks.loadVoices,
}) }));

function createView() {
  const getTTSSentences = vi.fn(async function* (): AsyncGenerator<TTSSentence> {
    for (let i = 0; i < 20; i++) {
      const text = `第${i}段，` + '连续朗读的测试文本。'.repeat(3);
      yield { text, ssml: `<speak>${text}</speak>`, cfi: `cfi-${i}`,
        sectionIndex: Math.floor(i / 2), words: [] };
    }
  });
  return { getTTSSentences, lastLocation: { cfi: 'cfi-start' },
    renderer: { getContents: vi.fn(() => []), next: vi.fn(), scrollToAnchor: vi.fn() },
  } as unknown as ReaderViewHandle;
}

describe('continuous TTS session', () => {
  let actions: Map<string, MediaSessionActionHandler | null>;
  beforeEach(() => {
    localStorage.clear();
    installTestAudio();
    vi.stubGlobal('fetch', vi.fn(async () => audioResponse()));
    Object.defineProperty(document, 'visibilityState', { value: 'visible' });
    actions = new Map();
    Object.defineProperty(navigator, 'mediaSession', { configurable: true, value: {
      metadata: null, playbackState: 'none',
      setActionHandler: vi.fn((action, handler) => actions.set(action, handler)),
    } });
  });
  afterEach(() => {
    cleanup();
    backendTTS.stop();
    backendTTS.clearPreload();
    vi.unstubAllGlobals();
    Object.defineProperty(document, 'visibilityState', { value: 'visible' });
  });

  it('continues buffered audio while hidden without navigating the reader', async () => {
    const view = createView();
    const viewRef = { current: view };
    const { result } = renderHook(() => useTTS({ viewRef, bookId: 'book' }));
    await act(() => result.current.start());
    await waitFor(() => expect(backendTTS.getPreloadQueueLength()).toBeGreaterThan(0));
    const audio = TestAudio.instances.at(-1)!;
    const sources = audio.sources.length;
    await act(async () => {
      Object.defineProperty(document, 'visibilityState', { value: 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
      audio.finish();
      await flushMediaEvents();
    });
    await waitFor(() => expect(audio.sources.length).toBe(sources + 1));
    expect(audio.paused).toBe(false);
    expect(view.renderer?.next).not.toHaveBeenCalled();
    expect(view.renderer?.scrollToAnchor).not.toHaveBeenCalled();
    expect(JSON.parse(localStorage.getItem('z-reader-tts-session:book')!).cfi).toBe('cfi-1');
  });

  it('preloads and plays the next chunk while a later chapter is still loading', async () => {
    const nextChapter = deferred<void>();
    const laterChapter = deferred<void>();
    const readingNext = vi.fn();
    const readingLater = vi.fn();
    const view = createView();
    view.getTTSSentences = async function* () {
      const firstText = '文'.repeat(48);
      yield { text: firstText, ssml: `<speak>${firstText}</speak>`, cfi: 'cfi-0', sectionIndex: 0, words: [] };
      readingNext();
      await nextChapter.promise;
      const secondText = '字'.repeat(360);
      yield { text: secondText, ssml: `<speak>${secondText}</speak>`, cfi: 'cfi-1', sectionIndex: 1, words: [] };
      readingLater();
      await laterChapter.promise;
    };
    const viewRef = { current: view };
    const { result } = renderHook(() => useTTS({ viewRef, bookId: 'book' }));
    try {
      await act(() => result.current.start());
      await waitFor(() => expect(readingNext).toHaveBeenCalled());
      const audio = TestAudio.instances.at(-1)!;
      const sources = audio.sources.length;
      await act(async () => { audio.finish(); await flushMediaEvents(); });
      expect(audio.sources).toHaveLength(sources);

      await act(async () => { nextChapter.resolve(); });
      await waitFor(() => expect(readingLater).toHaveBeenCalled());
      await waitFor(() => expect(audio.sources).toHaveLength(sources + 1));
      expect(result.current.state).toBe('playing');
      expect(result.current.currentMark?.cfi).toBe('cfi-1');
    } finally {
      nextChapter.resolve();
      await act(async () => {
        result.current.stop();
        laterChapter.resolve();
      });
    }
  });

  it('does not resume an explicit pause when the page becomes visible again', async () => {
    const view = createView();
    const viewRef = { current: view };
    const { result } = renderHook(() => useTTS({ viewRef, bookId: 'book' }));
    await act(() => result.current.start());
    await act(() => result.current.start());
    const audio = TestAudio.instances.at(-1)!;
    const plays = audio.playCalls;
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('focus'));
      await flushMediaEvents();
    });
    expect(result.current.state).toBe('paused');
    expect(audio.playCalls).toBe(plays);
    await act(() => result.current.resume());
    expect(audio.paused).toBe(false);
  });

  it('refetches the current chunk on explicit resume and waits after repeated decode failure', async () => {
    const viewRef = { current: createView() };
    const { result } = renderHook(() => useTTS({ viewRef, bookId: 'book' }));
    const requests = () => vi.mocked(fetch).mock.calls.map(([, options]) =>
      JSON.parse(String(options?.body)) as { ssml: string; refresh_audio?: boolean });
    await act(() => result.current.start());
    const [{ ssml }] = requests();
    const currentRequests = () => requests().filter(request => request.ssml === ssml);
    const audio = TestAudio.instances.at(-1)!;
    const fail = () => {
      audio.error = { code: 3 } as MediaError;
      audio.finish();
      audio.onerror?.();
    };
    const lifecycleEvents = async () => {
      window.dispatchEvent(new Event('focus'));
      window.dispatchEvent(new Event('pageshow'));
      document.dispatchEvent(new Event('visibilitychange'));
      document.dispatchEvent(new Event('pointerup'));
      await flushMediaEvents();
    };

    await act(async () => { fail(); await lifecycleEvents(); });
    expect(result.current.state).toBe('paused');
    expect(result.current.resumePromptMessage).toContain('重新获取当前片段');
    expect(currentRequests()).toEqual([{ ssml, output_format: expect.any(String) }]);

    // Some browsers reject play() before delivering the corresponding error event.
    audio.playError = new DOMException('Cannot decode', 'NotSupportedError');
    try {
      await act(() => result.current.resume());
    } finally {
      audio.playError = null;
    }
    await act(lifecycleEvents);
    expect(result.current.state).toBe('paused');
    expect(result.current.resumePromptVisible).toBe(true);
    expect(result.current.ttsStatus.detail).toContain('重新获取的音频仍无法播放');
    expect(requests().filter(request => request.refresh_audio)).toEqual([
      { ssml, output_format: expect.any(String), refresh_audio: true },
    ]);
    expect(currentRequests()).toHaveLength(2);

    await act(() => result.current.resume());
    expect(result.current.state).toBe('playing');
    expect(result.current.resumePromptVisible).toBe(false);
    expect(result.current.currentMark?.cfi).toBe('cfi-0');
    expect(currentRequests()).toHaveLength(3);
    expect(currentRequests().at(-1)?.refresh_audio).toBe(true);
  });

  it('refreshes the SSML that actually failed after the invalid-SSML fallback', async () => {
    const view = createView();
    vi.mocked(view.getTTSSentences!).mockImplementation(async function* () {
      yield { text: '测试朗读。', ssml: '<speak><break time="1s"/>测试朗读。</speak>',
        cfi: 'cfi-0', sectionIndex: 0, words: [] };
    });
    const viewRef = { current: view };
    const { result } = renderHook(() => useTTS({ viewRef, bookId: 'book' }));
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({ code: 'invalid_ssml' }), {
      status: 422,
    }));
    await act(() => result.current.start());
    const requests = () => vi.mocked(fetch).mock.calls.map(([, options]) =>
      JSON.parse(String(options?.body)) as { ssml: string; refresh_audio?: boolean });
    const [original, fallback] = requests();
    expect(fallback.ssml).not.toBe(original.ssml);
    const audio = TestAudio.instances.at(-1)!;
    act(() => {
      audio.error = { code: 3 } as MediaError;
      audio.onerror?.();
    });
    expect(backendTTS.hasAudio(fallback.ssml)).toBe(false);

    await act(() => result.current.resume());
    expect(requests().filter(request => request.refresh_audio)).toEqual([
      { ssml: fallback.ssml, output_format: expect.any(String), refresh_audio: true },
    ]);
    expect(result.current.state).toBe('playing');
  });

  it('recovers an external pause without replaying the current chunk', async () => {
    const view = createView();
    const viewRef = { current: view };
    const { result } = renderHook(() => useTTS({ viewRef, bookId: 'book' }));
    await act(() => result.current.start());
    const audio = TestAudio.instances.at(-1)!;
    const sources = audio.sources.length;
    await act(async () => { audio.tick(10); audio.pause(); await flushMediaEvents(); });
    expect(result.current.state).toBe('paused');
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      window.dispatchEvent(new Event('pageshow'));
      await flushMediaEvents();
    });
    expect(audio.paused).toBe(false);
    expect(audio.currentTime).toBe(10);
    expect(audio.sources).toHaveLength(sources);
  });

  it('treats the lock-screen play action as idempotent instead of a pause toggle', async () => {
    const view = createView();
    const viewRef = { current: view };
    const { result } = renderHook(() => useTTS({ viewRef, bookId: 'book' }));
    await act(() => result.current.start());
    await act(async () => { actions.get('play')?.({ action: 'play' }); await flushMediaEvents(); });
    expect(result.current.state).toBe('playing');
    expect(TestAudio.instances.at(-1)?.paused).toBe(false);
  });

  it.each(['ended', 'nexttrack', 'stop'] as const)(
    'keeps chapter preparation consistent during %s', async (action) => {
      const chapterRequested = deferred<void>();
      const chapter = deferred<void>();
      const view = createView();
      view.getTTSSentences = vi.fn(async function* () {
        for (const [index, word] of ['春', '夏', '秋'].entries()) {
          if (index === 2) {
            chapterRequested.resolve();
            await chapter.promise;
          }
          const text = word.repeat(24);
          yield { text, ssml: `<speak>${text}</speak>`, cfi: `cfi-${index}`,
            sectionIndex: index === 2 ? 1 : 0, words: [] };
        }
      });
      const viewRef = { current: view };
      const { result } = renderHook(() => useTTS({ viewRef, bookId: 'book' }));
      try {
        await act(() => result.current.start());
        await chapterRequested.promise;
        const audio = TestAudio.instances.at(-1)!;
        const plays = audio.playCalls;

        await act(async () => {
          if (action === 'nexttrack') actions.get('nexttrack')?.({ action: 'nexttrack' });
          else audio.finish();
          await flushMediaEvents();
          if (action === 'stop') {
            result.current.stop();
            return;
          }
          window.dispatchEvent(new Event('focus'));
          document.dispatchEvent(new Event('visibilitychange'));
          actions.get('play')?.({ action: 'play' });
          actions.get('play')?.({ action: 'play' });
          await flushMediaEvents();
        });
        expect(audio.playCalls).toBe(plays);

        await act(async () => { chapter.resolve(); await flushMediaEvents(); });
        if (action === 'stop') {
          expect(result.current.state).toBe('stopped');
          expect(audio.playCalls).toBe(plays);
          expect(audio.paused).toBe(true);
        } else {
          await waitFor(() => expect(result.current.currentMark?.cfi).toBe('cfi-1'));
          expect(result.current.state).toBe('playing');
          expect(audio.playCalls).toBe(plays + 1);
        }
      } finally {
        chapter.resolve();
      }
    },
  );

  it('preserves the session on a permission interruption without skipping to another sentence', async () => {
    const view = createView();
    const viewRef = { current: view };
    const { result } = renderHook(() => useTTS({ viewRef, bookId: 'book' }));
    await act(() => result.current.start());
    await waitFor(() => expect(backendTTS.getPreloadQueueLength()).toBeGreaterThan(0));
    const audio = TestAudio.instances.at(-1)!;
    audio.playError = new DOMException('Blocked', 'NotAllowedError');
    await act(async () => { audio.finish(); await flushMediaEvents(); });
    await waitFor(() => expect(result.current.resumePromptVisible).toBe(true));
    expect(result.current.state).toBe('paused');
    expect(localStorage.getItem('z-reader-tts-session:book')).not.toBeNull();
    audio.playError = null;
    await act(() => result.current.resume());
    expect(result.current.currentMark?.cfi).toBe('cfi-1');
  });

  it('cancels pending work when stopped and can start another session', async () => {
    const view = createView();
    const viewRef = { current: view };
    const { result } = renderHook(() => useTTS({ viewRef, bookId: 'book' }));
    await act(() => result.current.start());
    await act(() => result.current.stop());
    await act(async () => { await flushMediaEvents(); });
    expect(result.current.state).toBe('stopped');
    expect(localStorage.getItem('z-reader-tts-session:book')).toBeNull();
    expect(TestAudio.instances.at(-1)?.paused).toBe(true);
    await act(() => result.current.start());
    expect(result.current.state).toBe('playing');
  });

  it('retries a failed chunk after a network interruption instead of using the prior ended state', async () => {
    const view = createView();
    const viewRef = { current: view };
    const { result } = renderHook(() => useTTS({ viewRef, bookId: 'book' }));
    await act(() => result.current.start());
    await waitFor(() => expect(backendTTS.getPreloadQueueLength()).toBeGreaterThanOrEqual(2));
    await act(async () => { await flushMediaEvents(); });
    backendTTS.clearPreload();
    vi.mocked(fetch).mockRejectedValue(new TypeError('Offline'));
    const audio = TestAudio.instances.at(-1)!;
    await act(async () => { audio.finish(); await flushMediaEvents(); });
    await waitFor(() => expect(result.current.resumePromptVisible).toBe(true), { timeout: 2500 });
    expect(backendTTS.hasEnded()).toBe(false);
    vi.mocked(fetch).mockResolvedValue(audioResponse());
    await act(() => result.current.resume());
    expect(result.current.currentMark?.cfi).toBe('cfi-1');
    expect(result.current.state).toBe('playing');
  });

  it('can skip backward and forward by sentence inside a longer chunk', async () => {
    const view = createView();
    const viewRef = { current: view };
    const { result } = renderHook(() => useTTS({ viewRef, bookId: 'book' }));
    await act(() => result.current.start());
    await act(() => result.current.next());
    expect(result.current.currentMark?.cfi).toBe('cfi-1');
    await act(() => result.current.prev());
    expect(result.current.currentMark?.sentenceIndex).toBe(0);
  });

  it('applies new speech settings from the current word inside a sentence', async () => {
    const view = createView();
    view.getTTSSentences = vi.fn(async function* (fromCFI) {
      const atSecondWord = fromCFI === 'word-2';
      const text = atSecondWord ? 'take this path.' : 'Please take this path.';
      yield {
        text, ssml: `<speak>${text}</speak>`, cfi: atSecondWord ? 'sentence-tail' : 'sentence',
        sectionIndex: 0,
        words: atSecondWord ? [{ text: 'take', cfi: 'word-2', start: 0, end: 4 }] : [
          { text: 'Please', cfi: 'word-1', start: 0, end: 6 },
          { text: 'take', cfi: 'word-2', start: 7, end: 11 },
        ],
        ...(atSecondWord ? { originalSentence: { cfi: 'sentence', text: 'Please take this path.' } } : {}),
      };
    });
    const viewRef = { current: view };
    const { result } = renderHook(() => useTTS({ viewRef, bookId: 'book' }));
    await act(() => result.current.start());
    const audio = TestAudio.instances.at(-1)!;
    await act(async () => { audio.tick(audio.duration - 0.1); });
    expect(result.current.currentMark?.cfi).toBe('word-2');
    await act(async () => { result.current.updateSettings({ rate: 20 }); });
    expect(result.current.state).toBe('playing');
    expect(audio.playbackRate).toBe(1.2);
    expect(view.getTTSSentences).toHaveBeenCalledTimes(1);
    expect(result.current.currentMark).toMatchObject({ cfi: 'word-2', sentenceCfi: 'sentence' });
    expect(backendTTS.getSettings().rate).toBe(20);

    // Changing voice (or an out-of-range rate) rebuilds from the current word.
    await act(async () => { result.current.updateSettings({ voiceName: 'zh-CN-YunxiNeural' }); });
    await waitFor(() => expect(result.current.state).toBe('playing'));
    expect(view.getTTSSentences).toHaveBeenLastCalledWith('word-2');
    expect(result.current.currentMark).toMatchObject({ cfi: 'word-2', sentenceCfi: 'sentence' });
    expect(backendTTS.getSettings().voiceName).toBe('zh-CN-YunxiNeural');
  });

  it('navigates immediately while unrelated audio preloads are still pending', async () => {
    const viewRef = { current: createView() };
    let calls = 0;
    vi.mocked(fetch).mockImplementation(async (_url, options) => {
      calls++;
      if (calls === 2 || calls === 3) {
        return new Promise<Response>((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () => reject(
            Object.assign(new Error('cancelled'), { name: 'AbortError' }),
          ), { once: true });
        });
      }
      return audioResponse();
    });
    const { result } = renderHook(() => useTTS({ viewRef, bookId: 'book' }));
    await act(() => result.current.start());
    await waitFor(() => expect(calls).toBe(3));
    await act(async () => { void result.current.next(); await flushMediaEvents(); });
    await waitFor(() => expect(result.current.currentMark?.cfi).toBe('cfi-1'), {
      timeout: 400,
    });
    expect(TestAudio.instances.at(-1)?.paused).toBe(false);
  });

  it('retains audio and playback position when only highlight mode changes', async () => {
    const viewRef = { current: createView() };
    const { result } = renderHook(() => useTTS({ viewRef, bookId: 'book' }));
    await act(() => result.current.start());
    const audio = TestAudio.instances.at(-1)!;
    await act(async () => { audio.tick(5); });
    const source = audio.src;
    await act(async () => {
      result.current.updateSettings({ highlightMode: 'sentence' });
      await flushMediaEvents();
    });
    expect(audio.src).toBe(source);
    expect(audio.currentTime).toBe(5);
    expect(viewRef.current.getTTSSentences).toHaveBeenCalledTimes(1);
  });

  it('does not rebuild or restart playback for unchanged settings', async () => {
    const viewRef = { current: createView() };
    const { result } = renderHook(() => useTTS({ viewRef, bookId: 'book' }));
    await act(() => result.current.start());
    const audio = TestAudio.instances.at(-1)!;
    const source = audio.src;
    await act(async () => {
      result.current.updateSettings({ rate: result.current.settings.rate });
      await flushMediaEvents();
    });
    expect(audio.src).toBe(source);
    expect(viewRef.current.getTTSSentences).toHaveBeenCalledTimes(1);
  });

  it('offers recovery after exhausted request timeouts without losing the chunk', async () => {
    const viewRef = { current: createView() };
    vi.mocked(fetch).mockRejectedValue(Object.assign(new Error('timeout'), {
      name: 'TimeoutError',
    }));
    const { result } = renderHook(() => useTTS({ viewRef, bookId: 'book' }));
    await act(() => result.current.start());
    expect(result.current.state).toBe('paused');
    expect(result.current.resumePromptVisible).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(3);
    vi.mocked(fetch).mockResolvedValue(audioResponse());
    await act(() => result.current.resume());
    expect(result.current.currentMark?.sentenceIndex).toBe(0);
    expect(result.current.state).toBe('playing');
  });

  it('reloads an expired previous sentence by CFI after skipping a long source sentence', async () => {
    const view = createView();
    view.getTTSSentences = vi.fn(async function* () {
      for (const [index, length] of [[0, 1000], [1, 100]] as const) {
        const text = '文'.repeat(length);
        yield { text, ssml: `<speak>${text}</speak>`, cfi: `cfi-${index}`,
          sectionIndex: 0, words: [] };
      }
    });
    view.getTTSPreviousCFI = vi.fn(async () => 'cfi-0');
    const viewRef = { current: view };
    const { result } = renderHook(() => useTTS({ viewRef, bookId: 'book' }));
    await act(() => result.current.start());
    await act(() => result.current.next());
    await act(async () => { TestAudio.instances.at(-1)!.tick(20); });
    await act(() => result.current.prev());
    expect(view.getTTSSentences).toHaveBeenLastCalledWith('cfi-0');
    expect(result.current.state).toBe('playing');
  });

  it('reports warning status when the reader view does not support TTS', async () => {
    const viewRef = { current: null as ReaderViewHandle | null };
    const { result } = renderHook(() => useTTS({ viewRef, bookId: 'book' }));
    await act(() => result.current.start());
    expect(result.current.state).toBe('stopped');
    expect(result.current.ttsStatus).toEqual({
      headline: '当前文档暂不支持朗读',
      tone: 'warning',
    });
  });

  it('stops cleanly when the chapter has no readable sentences or reaches the end', async () => {
    const emptyView = createView();
    emptyView.getTTSSentences = vi.fn(async function* () {
      // empty generator
    });
    const emptyRef = { current: emptyView };
    const { result: emptyResult } = renderHook(() => useTTS({ viewRef: emptyRef, bookId: 'book' }));
    await act(() => emptyResult.current.start());
    expect(emptyResult.current.state).toBe('stopped');

    const singleView = createView();
    singleView.getTTSSentences = vi.fn(async function* () {
      yield {
        text: '唯一的一句话。',
        ssml: '<speak>唯一的一句话。</speak>',
        cfi: 'cfi-only',
        sectionIndex: 0,
        words: [],
      };
    });
    const singleRef = { current: singleView };
    const { result } = renderHook(() => useTTS({ viewRef: singleRef, bookId: 'book' }));
    await act(() => result.current.start());
    expect(result.current.state).toBe('playing');

    const audio = TestAudio.instances.at(-1)!;
    await act(async () => {
      audio.finish();
      await flushMediaEvents();
    });
    await waitFor(() => expect(result.current.state).toBe('stopped'));
  });

  it('pauses and shows resume prompt on 401 unauthorized response without retrying', async () => {
    vi.mocked(fetch).mockResolvedValue({
      ok: false,
      status: 401,
      headers: new Headers(),
      json: async () => ({ code: 'unauthorized' }),
    } as Response);
    const viewRef = { current: createView() };
    const { result } = renderHook(() => useTTS({ viewRef, bookId: 'book' }));
    await act(() => result.current.start());
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(result.current.state).toBe('paused');
    expect(result.current.resumePromptVisible).toBe(true);
  });

  it('keeps literal markup in the book as text during the invalid-SSML retry', async () => {
    const view = createView();
    const text = '<speak><emphasis>示例</emphasis></speak>';
    view.getTTSSentences = async function* () {
      yield { text, ssml: `<speak><![CDATA[${text}]]></speak>`,
        cfi: 'cfi-0', sectionIndex: 0, words: [] };
    };
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ code: 'invalid_ssml' }, { status: 422 }));
    const { result } = renderHook(() => useTTS({ viewRef: { current: view }, bookId: 'book' }));
    await act(() => result.current.start());
    const retry = JSON.parse(String(vi.mocked(fetch).mock.calls[1][1]?.body)) as { ssml: string };
    const doc = new DOMParser().parseFromString(retry.ssml, 'application/xml');
    expect(doc.querySelector('prosody')?.textContent).toBe(text);
    expect(doc.querySelector('emphasis')).toBeNull();
  });

  it('falls back to plain text SSML when backend rejects invalid_ssml', async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce({
        ok: false,
        status: 400,
        headers: new Headers(),
        json: async () => ({ code: 'invalid_ssml' }),
      } as Response)
      .mockResolvedValue(audioResponse());
    const viewRef = { current: createView() };
    const { result } = renderHook(() => useTTS({ viewRef, bookId: 'book' }));
    await act(() => result.current.start());
    expect(result.current.state).toBe('playing');
    expect(result.current.resumePromptVisible).toBe(false);
    expect(vi.mocked(fetch).mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('surfaces decode recovery fetch failure with explicit resume prompt', async () => {
    const viewRef = { current: createView() };
    const { result } = renderHook(() => useTTS({ viewRef, bookId: 'book' }));
    await act(() => result.current.start());
    const audio = TestAudio.instances.at(-1)!;
    await act(async () => {
      audio.error = { code: 3 } as MediaError;
      audio.onerror?.();
      await flushMediaEvents();
    });
    expect(result.current.ttsStatus.headline).toBe('音频解码失败');

    vi.mocked(fetch).mockResolvedValueOnce({
      ok: false,
      status: 403,
      headers: new Headers(),
      json: async () => ({ code: 'forbidden' }),
    } as Response);
    await act(() => result.current.resume());
    expect(result.current.ttsStatus.headline).toBe('无法重新获取音频');
    expect(result.current.resumePromptVisible).toBe(true);
  });

  it('synchronizes, restores, and navigates to reader highlights, and handles highlight errors', async () => {
    const range = document.createRange();
    const removeAllRanges = vi.fn();
    const mockDoc = { getSelection: () => ({ removeAllRanges }) } as unknown as Document;
    let loaded = false;
    const view = createView();
    view.renderer!.getContents = vi.fn(() => (loaded ? [{ index: 0, doc: mockDoc }] : []));
    view.goTo = vi.fn(async () => {
      loaded = true;
    });
    view.resolveCFI = vi.fn(() => ({
      index: 0,
      anchor: () => range,
    }));

    const viewRef = { current: view };
    const { result } = renderHook(() => useTTS({ viewRef, bookId: 'book' }));
    await act(() => result.current.start());
    await waitFor(() =>
      expect(view.renderer?.scrollToAnchor).toHaveBeenCalledWith(range, true),
    );
    expect(view.goTo).toHaveBeenCalledWith('cfi-0');

    vi.mocked(view.renderer!.scrollToAnchor!).mockClear();
    await act(async () => {
      result.current.restoreCurrentHighlight();
      await flushMediaEvents();
    });
    expect(view.renderer?.scrollToAnchor).toHaveBeenCalledWith(range, true);

    vi.mocked(view.resolveCFI).mockImplementationOnce(() => {
      throw new Error('broken cfi');
    });
    await act(async () => {
      result.current.restoreCurrentHighlight();
      await flushMediaEvents();
    });
    expect(result.current.state).toBe('playing');

    await act(() => result.current.stop());
    expect(removeAllRanges).toHaveBeenCalled();
  });

  it('keeps playback paused when speech settings change while paused and resumes cleanly', async () => {
    const view = createView();
    const viewRef = { current: view };
    const { result } = renderHook(() => useTTS({ viewRef, bookId: 'book' }));
    await act(() => result.current.start());
    await act(() => result.current.pause());
    expect(result.current.state).toBe('paused');

    const sentenceCallsBefore = vi.mocked(view.getTTSSentences!).mock.calls.length;
    await act(async () => {
      result.current.updateSettings({ voiceName: 'zh-CN-YunxiNeural' });
      await flushMediaEvents();
    });
    expect(result.current.state).toBe('paused');
    expect(vi.mocked(view.getTTSSentences!).mock.calls.length).toBe(sentenceCallsBefore);

    await act(() => result.current.resume());
    expect(result.current.state).toBe('playing');
    expect(backendTTS.getSettings().voiceName).toBe('zh-CN-YunxiNeural');
  });

  it('handles next/prev edge cases: idle no-op, end-of-book stop, first-sentence prev, and errors', async () => {
    const view = createView();
    view.getTTSSentences = vi.fn(async function* () {
      yield {
        text: '第一句。',
        ssml: '<speak>第一句。</speak>',
        cfi: 'cfi-0',
        sectionIndex: 0,
        words: [],
      };
    });
    view.getTTSPreviousCFI = vi.fn()
      .mockResolvedValueOnce('cfi-prev-chapter')
      .mockResolvedValueOnce(null);

    const viewRef = { current: view };
    const { result } = renderHook(() => useTTS({ viewRef, bookId: 'book' }));

    // Safe no-op when stopped
    await act(() => result.current.next());
    await act(() => result.current.prev());
    expect(result.current.state).toBe('stopped');

    await act(() => result.current.start());
    expect(result.current.state).toBe('playing');

    // prev() at first sentence uses getTTSPreviousCFI when available
    await act(() => result.current.prev());
    expect(view.getTTSSentences).toHaveBeenLastCalledWith('cfi-prev-chapter');
    expect(result.current.state).toBe('playing');

    // prev() when getTTSPreviousCFI returns null replays current sentence
    await act(() => result.current.prev());
    expect(result.current.state).toBe('playing');

    // next() at last sentence stops playback
    await act(() => result.current.next());
    expect(result.current.state).toBe('stopped');

    // prev() error during getTTSPreviousCFI shows resume prompt
    vi.mocked(view.getTTSPreviousCFI).mockRejectedValueOnce(new Error('cfi lookup failed'));
    await act(() => result.current.start());
    await act(() => result.current.prev());
    expect(result.current.resumePromptVisible).toBe(true);
  });

  it('handles start/begin and continuation generator errors gracefully', async () => {
    const view = createView();
    view.getTTSSentences = vi.fn(async function* () {
      throw new Error('generator failed');
    });
    const viewRef = { current: view };
    const { result } = renderHook(() => useTTS({ viewRef, bookId: 'book' }));
    await act(() => result.current.start());
    expect(result.current.state).toBe('paused');
    expect(result.current.resumePromptVisible).toBe(true);

    let chapterAvailable = false;
    view.getTTSSentences = vi.fn(() => ({
      [Symbol.asyncIterator]() {
        let count = 0;
        return {
          async next(): Promise<IteratorResult<TTSSentence>> {
            if (count === 2 && !chapterAvailable) throw new Error('next section unavailable');
            if (count === 3) return { done: true, value: undefined };
            const index = count++;
            const text = `第${index}段，` + '连续朗读的测试文本。'.repeat(3);
            return { done: false, value: { text, ssml: `<speak>${text}</speak>`, cfi: `cfi-${index}`,
              sectionIndex: index === 2 ? 1 : 0, words: [] } };
          },
        };
      },
    }));
    await act(() => result.current.stop());
    await act(() => result.current.start());
    expect(result.current.state).toBe('playing');
    const audio = TestAudio.instances.at(-1)!;
    await act(async () => { audio.finish(); await flushMediaEvents(); });
    await waitFor(() => expect(result.current.currentMark?.cfi).toBe('cfi-1'));
    await act(async () => { audio.finish(); await flushMediaEvents(); });
    await waitFor(() => expect(result.current.state).toBe('paused'));
    expect(result.current.resumePromptMessage).toContain('重新加载');
    expect(JSON.parse(localStorage.getItem('z-reader-tts-session:book')!).cfi).toBe('cfi-1');

    chapterAvailable = true;
    await act(() => result.current.resume());
    expect(result.current.state).toBe('playing');
    expect(result.current.currentMark?.cfi).toBe('cfi-2');
    expect(result.current.resumePromptVisible).toBe(false);
    expect(view.getTTSSentences).toHaveBeenCalledTimes(1);
  });

  it('cancels preparation when start() is toggled while preparing and handles resume races/errors', async () => {
    let deliverFetch!: (response: Response) => void;
    vi.mocked(fetch).mockImplementationOnce(() => new Promise<Response>((resolve) => {
      deliverFetch = resolve;
    }));
    const viewRef = { current: createView() };
    const { result } = renderHook(() => useTTS({ viewRef, bookId: 'book' }));

    let startPromise!: Promise<boolean>;
    await act(async () => {
      startPromise = result.current.start();
      await Promise.resolve();
    });
    expect(result.current.preparing).toBe(true);

    // Clicking start() while preparing pauses/cancels preparation
    await act(() => result.current.start());
    deliverFetch(audioResponse());
    await act(async () => {
      expect(await startPromise).toBe(false);
    });
    expect(result.current.preparing).toBe(false);
    expect(result.current.state).toBe('paused');

    // Calling resume() when stopped with no current chunk calls begin()
    await act(() => result.current.stop());
    await act(() => result.current.resume());
    expect(result.current.state).toBe('playing');

    // Calling resume() when already playing is a no-op
    const audio = TestAudio.instances.at(-1)!;
    const playCalls = audio.playCalls;
    await act(() => result.current.resume());
    expect(audio.playCalls).toBe(playCalls);

    // Concurrent resume() while paused and play() rejects surfaces resume prompt
    await act(() => result.current.pause());
    audio.playError = new DOMException('Blocked', 'NotAllowedError');
    try {
      let finishPlay!: () => void;
      const origPlay = audio.play.bind(audio);
      vi.spyOn(audio, 'play').mockImplementationOnce(async () => {
        await new Promise<void>((r) => { finishPlay = r; });
        return origPlay();
      });
      await act(async () => {
        const r1 = result.current.resume();
        const r2 = result.current.resume();
        finishPlay();
        await Promise.all([r1, r2]);
      });
      expect(result.current.state).toBe('paused');
      expect(result.current.resumePromptVisible).toBe(true);
    } finally {
      audio.playError = null;
    }
  });

  it('calibrates duration ratio across chunks, updates remaining time, and re-acquires wake lock on foreground', async () => {
    const viewRef = { current: createView() };
    const { result } = renderHook(() => useTTS({ viewRef, bookId: 'book' }));
    await act(() => result.current.start());
    const audio = TestAudio.instances.at(-1)!;

    // First chunk duration calibration + repeated timeupdate at same second
    await act(async () => {
      audio.tick(10);
      audio.tick(10.2);
      await flushMediaEvents();
    });
    expect(result.current.ttsStatus.headline).toBe('正在朗读');

    // Advance to next chunk and tick to exercise EMA calibration branch (prior !== undefined)
    await act(async () => {
      audio.finish();
      await flushMediaEvents();
    });
    await waitFor(() => expect(result.current.currentMark?.cfi).toBe('cfi-1'));
    await act(async () => {
      audio.tick(5);
      await flushMediaEvents();
    });

    // Foreground event while still playing re-requests wake lock
    mocks.requestWakeLock.mockClear();
    await act(async () => {
      Object.defineProperty(document, 'visibilityState', { value: 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
      Object.defineProperty(document, 'visibilityState', { value: 'visible' });
      document.dispatchEvent(new Event('visibilitychange'));
      await flushMediaEvents();
    });
    expect(mocks.requestWakeLock).toHaveBeenCalled();
  });

  it('stops playback when sleep timer expires during playback, resume, or foreground check', async () => {
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    try {
      const viewRef = { current: createView() };
      const { result } = renderHook(() => useTTS({ viewRef, bookId: 'book' }));
      await act(() => result.current.start());
      await act(() => {
        result.current.setSleepTimerForMinutes(1);
      });

      // Advance clock past timer expiry without firing setTimeout, then tick audio
      nowSpy.mockReturnValue(1_000_000 + 120_000);
      const audio = TestAudio.instances.at(-1)!;
      await act(async () => {
        audio.tick(12);
        await flushMediaEvents();
      });
      expect(result.current.state).toBe('stopped');

      // Start again, set timer, expire clock, and verify resume() respects expired timer
      nowSpy.mockReturnValue(2_000_000);
      await act(() => result.current.start());
      await act(() => result.current.pause());
      await act(() => {
        result.current.setSleepTimerForMinutes(1);
      });
      nowSpy.mockReturnValue(2_000_000 + 120_000);
      await act(() => result.current.resume());
      expect(result.current.state).toBe('stopped');
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('keeps the last spoken location when the sleep timer stops hidden playback', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const viewRef = { current: createView() };
    const options = { viewRef, bookId: 'book' };
    const sessionKey = 'z-reader-tts-session:book';
    const first = renderHook(() => useTTS(options));
    try {
      await act(() => first.result.current.start());
      await waitFor(() => expect(backendTTS.getPreloadQueueLength()).toBeGreaterThan(0));
      const audio = TestAudio.instances.at(-1)!;
      await act(async () => {
        first.result.current.setSleepTimerForMinutes(1);
        Object.defineProperty(document, 'visibilityState', { value: 'hidden' });
        document.dispatchEvent(new Event('visibilitychange'));
        audio.finish();
        await flushMediaEvents();
      });
      await waitFor(() => expect(JSON.parse(localStorage.getItem(sessionKey)!).cfi).toBe('cfi-1'));
      now.mockReturnValue(1_060_001);
      await act(async () => { audio.tick(0.1); });
      expect(first.result.current.state).toBe('stopped');
      expect(first.result.current.ttsStatus.headline).toBe('睡眠定时已结束');
      expect(backendTTS.getPreloadQueueLength()).toBe(0);
      first.unmount();
      expect(JSON.parse(localStorage.getItem(sessionKey)!).cfi).toBe('cfi-1');

      Object.defineProperty(document, 'visibilityState', { value: 'visible' });
      const reopened = renderHook(() => useTTS(options));
      await act(() => reopened.result.current.start());
      expect(viewRef.current.getTTSSentences).toHaveBeenLastCalledWith('cfi-1');
    } finally {
      now.mockRestore();
    }
  });

  it('advances via resume() when audio already ended before resume is called', async () => {
    const viewRef = { current: createView() };
    const { result } = renderHook(() => useTTS({ viewRef, bookId: 'book' }));
    await act(() => result.current.start());
    const audio = TestAudio.instances.at(-1)!;

    // Simulate paused state where element itself is already ended
    await act(() => result.current.pause());
    audio.ended = true;
    expect(backendTTS.hasEnded()).toBe(true);

    await act(() => result.current.resume());
    await waitFor(() => expect(result.current.currentMark?.cfi).toBe('cfi-1'));
    expect(result.current.state).toBe('playing');
  });

  it('preserves the exact sentence position on updateSettings even when localStorage is unavailable', async () => {
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('QuotaExceededError', 'QuotaExceededError');
    });
    const getItemSpy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('SecurityError', 'SecurityError');
    });

    try {
      const getTTSSentences = vi.fn(async function* (fromCFI?: string): AsyncGenerator<TTSSentence> {
        const match = fromCFI?.match(/^cfi-(\d+)$/);
        const startIndex = match ? Number(match[1]) : 0;
        for (let i = startIndex; i < 20; i++) {
          const text = `第${i}段，` + '连续朗读的测试文本。'.repeat(3);
          yield {
            text,
            ssml: `<speak>${text}</speak>`,
            cfi: `cfi-${i}`,
            sectionIndex: Math.floor(i / 2),
            words: [],
          };
        }
      });
      const view = {
        getTTSSentences,
        lastLocation: { cfi: 'cfi-start' },
        renderer: { getContents: vi.fn(() => []), nextSection: vi.fn(), scrollToAnchor: vi.fn() },
      } as unknown as ReaderViewHandle;
      const viewRef = { current: view };
      const { result } = renderHook(() => useTTS({ viewRef, bookId: 'book' }));

      await act(() => result.current.start());
      const audio = TestAudio.instances.at(-1)!;
      await act(async () => {
        audio.finish();
        await flushMediaEvents();
      });
      await waitFor(() => expect(result.current.currentMark?.cfi).toBe('cfi-1'));

      // Changing a local playback rate updates the audio element without restarting speech.
      await act(async () => {
        result.current.updateSettings({ rate: 25 });
        await flushMediaEvents();
      });
      expect(audio.playbackRate).toBe(1.25);
      expect(getTTSSentences).toHaveBeenCalledTimes(1);

      // Changing a synthesis setting while playing must restart from cfi-1, not view.lastLocation.cfi.
      await act(async () => {
        result.current.updateSettings({ style: 'chat' });
        await flushMediaEvents();
      });
      await waitFor(() => expect(getTTSSentences).toHaveBeenLastCalledWith('cfi-1'));

      // Advance to cfi-2, pause, change voice without localStorage, then resume from cfi-2.
      const restartedAudio = TestAudio.instances.at(-1)!;
      await act(async () => {
        restartedAudio.finish();
        await flushMediaEvents();
      });
      await waitFor(() => expect(result.current.currentMark?.cfi).toBe('cfi-2'));

      await act(() => result.current.pause());
      await act(async () => {
        result.current.updateSettings({ voiceName: 'zh-CN-YunxiNeural' });
        await flushMediaEvents();
      });
      await act(() => result.current.resume());
      expect(getTTSSentences).toHaveBeenLastCalledWith('cfi-2');
    } finally {
      setItemSpy.mockRestore();
      getItemSpy.mockRestore();
    }
  });

  it('drops the previous mark and timer when the reader switches books', async () => {
    const viewRef = { current: createView() };
    const { result, rerender } = renderHook((bookId: string) => useTTS({ viewRef, bookId }), {
      initialProps: 'first',
    });
    await act(() => result.current.start());
    await waitFor(() => expect(result.current.currentMark?.cfi).toBe('cfi-0'));
    act(() => result.current.setSleepTimerForMinutes(5));
    viewRef.current = createView();
    rerender('second');
    expect(result.current.currentMark).toBeNull();
    expect(result.current.sleepTimer.mode).toBe('off');
    expect(localStorage.getItem('z-reader-tts-session:first')).toContain('cfi-0');
    expect(localStorage.getItem('z-reader-tts-session:second')).toBeNull();
    await act(() => result.current.start());
    expect(viewRef.current.getTTSSentences).toHaveBeenCalledWith('cfi-start');
  });

  it('cleans up audio, preloads, callbacks and wake lock on unmount', async () => {
    const viewRef = { current: createView() };
    const { result, unmount } = renderHook(() => useTTS({ viewRef, bookId: 'book' }));
    await act(() => result.current.start());
    mocks.releaseWakeLock.mockClear();
    unmount();
    expect(backendTTS.getState()).toBe('stopped');
    expect(backendTTS.getPreloadQueueLength()).toBe(0);
    expect(mocks.releaseWakeLock).toHaveBeenCalled();
    expect(backendTTS).toMatchObject({
      onStateChange: null, onMarkChange: null, onEnd: null, onDecodeError: null,
      onTimeUpdate: null, onPreloadTrigger: null,
    });
  });

  it('prepares the first chunk locally without network/playback, reuses it on start, and invalidates on CFI or synthesis changes', async () => {
    const disposed = vi.fn();
    const getTTSSentences = vi.fn((fromCFI?: string) => ({
      [Symbol.asyncIterator]() {
        let index = 0;
        return {
          async next(): Promise<IteratorResult<TTSSentence>> {
            if (index >= 4) return { done: true, value: undefined };
            const current = index++;
            const text = `起点${fromCFI ?? 'none'}第${current}句。`;
            return {
              done: false,
              value: { text, ssml: `<speak>${text}</speak>`, cfi: `cfi-${current}`, sectionIndex: 0, words: [] },
            };
          },
          async return(): Promise<IteratorResult<TTSSentence>> {
            disposed();
            return { done: true, value: undefined };
          },
        };
      },
    }));
    const view = {
      getTTSSentences,
      lastLocation: { cfi: 'cfi-a' },
      renderer: { getContents: vi.fn(() => []), scrollToAnchor: vi.fn() },
    } as unknown as ReaderViewHandle;
    const viewRef = { current: view };
    const { result } = renderHook(() => useTTS({ viewRef, bookId: 'warm-book' }));

    // Local warm: zero /api/ssml network requests, zero audio playback.
    const audioCountBefore = TestAudio.instances.length;
    const playCallsBefore = TestAudio.instances.reduce((sum, item) => sum + item.playCalls, 0);
    await act(async () => {
      result.current.warmFirstChunk();
      await flushMediaEvents();
    });
    expect(getTTSSentences).toHaveBeenCalledTimes(1);
    expect(getTTSSentences).toHaveBeenLastCalledWith('cfi-a');
    expect(fetch).not.toHaveBeenCalled();
    expect(TestAudio.instances).toHaveLength(audioCountBefore);
    expect(TestAudio.instances.reduce((sum, item) => sum + item.playCalls, 0)).toBe(playCallsBefore);
    expect(result.current.state).toBe('stopped');

    // Local playback rate stays in canonical synthesisKey, so warm chunk remains reusable.
    await act(async () => {
      result.current.updateSettings({ rate: 25 });
      await flushMediaEvents();
    });
    await act(() => result.current.start());
    expect(getTTSSentences).toHaveBeenCalledTimes(1);
    expect(result.current.state).toBe('playing');
    expect(TestAudio.instances.at(-1)?.playbackRate).toBe(1.25);
    await act(() => result.current.stop());

    // CFI change invalidates prepared chunk and disposes the stale source.
    getTTSSentences.mockClear();
    disposed.mockClear();
    await act(async () => {
      result.current.warmFirstChunk();
      await flushMediaEvents();
    });
    expect(getTTSSentences).toHaveBeenCalledTimes(1);
    view.lastLocation = { cfi: 'cfi-b' };
    await act(() => result.current.start());
    expect(disposed).toHaveBeenCalled();
    expect(getTTSSentences).toHaveBeenCalledTimes(2);
    expect(getTTSSentences).toHaveBeenLastCalledWith('cfi-b');
    await act(() => result.current.stop());

    // Voice, style, and remote rate (>100) changes each invalidate the prepared chunk.
    for (const change of [
      { voiceName: 'zh-CN-YunxiNeural' },
      { style: 'chat' },
      { rate: 150 },
    ] as const) {
      getTTSSentences.mockClear();
      disposed.mockClear();
      await act(async () => {
        result.current.warmFirstChunk();
        await flushMediaEvents();
      });
      expect(getTTSSentences).toHaveBeenCalledTimes(1);
      await act(async () => {
        result.current.updateSettings(change);
        await flushMediaEvents();
      });
      expect(disposed).toHaveBeenCalledTimes(1);
      await act(() => result.current.start());
      expect(getTTSSentences).toHaveBeenCalledTimes(2);
      await act(() => result.current.stop());
    }
  });

  it('retries a partially played chunk after mid-stream gapless failure without dropping or duplicating sentences', async () => {
    let onFail: ((ssml: string, hadPartialBytes: boolean) => void) | null = null;
    const origFailReg = backendTTS.onGaplessAppendFailedCallback.bind(backendTTS);
    const failSpy = vi.spyOn(backendTTS, 'onGaplessAppendFailedCallback').mockImplementation((cb) => {
      onFail = cb;
      origFailReg(cb);
    });
    const view = createView();
    view.getTTSSentences = vi.fn(async function* () {
      const items = [
        '第一句已完成内容。',
        '第二句中断恢复内容。',
        '第三句尚未朗读内容。',
        '第四句后续大段内容，' + '足够放入下一音频分片。'.repeat(16),
      ];
      for (let i = 0; i < items.length; i += 1) {
        yield {
          text: items[i],
          ssml: `<speak>${items[i]}</speak>`,
          cfi: `cfi-${i}`,
          sectionIndex: 0,
          words: [],
        };
      }
    });

    try {
      const viewRef = { current: view };
      const { result } = renderHook(() => useTTS({ viewRef, bookId: 'lossless-gapless' }));
      await act(() => result.current.start());

      const requests = () => vi.mocked(fetch).mock.calls
        .filter(([url]) => String(url) === '/api/ssml')
        .map(([, init]) => JSON.parse(String(init?.body)) as { ssml: string });
      const initialChunkSsml = requests()[0].ssml;
      expect(initialChunkSsml).toContain('第一句已完成内容');
      expect(initialChunkSsml).toContain('第二句中断恢复内容');
      expect(initialChunkSsml).toContain('第三句尚未朗读内容');

      // Advance playback into sentence 1 (sentence 0 already completed), then fail chunk 0 mid-stream.
      const audio = TestAudio.instances.at(-1)!;
      await act(async () => {
        audio.tick(audio.duration * 0.5);
        await flushMediaEvents();
      });
      expect(result.current.currentMark?.sentenceIndex).toBe(1);

      const callsBeforeRetry = requests().length;
      await act(async () => {
        onFail?.(initialChunkSsml, true);
        audio.finish();
        await flushMediaEvents();
      });

      await waitFor(() => expect(requests().length).toBeGreaterThan(callsBeforeRetry));
      const retryReq = requests()[callsBeforeRetry];
      // Must NOT re-read completed sentence 0, and must NOT drop sentences 1 & 2.
      expect(retryReq.ssml).not.toContain('第一句已完成内容');
      expect(retryReq.ssml).toContain('第二句中断恢复内容');
      expect(retryReq.ssml).toContain('第三句尚未朗读内容');
      expect(result.current.state).toBe('playing');

      // After the retried tail finishes, advance cleanly to sentence 3 without duplicating sentence 2.
      await act(async () => {
        audio.finish();
        await flushMediaEvents();
      });
      await waitFor(() => expect(result.current.currentMark?.cfi).toBe('cfi-3'));
    } finally {
      failSpy.mockRestore();
    }
  });

  it('retries mid-chunk decode failures from the current sentence instead of re-reading earlier sentences', async () => {
    const view = createView();
    view.getTTSSentences = vi.fn(async function* () {
      for (const [i, text] of ['甲句已完成。', '乙句已完成。', '丙句解码失败。'].entries()) {
        yield { text, ssml: `<speak>${text}</speak>`, cfi: `cfi-${i}`, sectionIndex: 0, words: [] };
      }
    });
    const viewRef = { current: view };
    const { result } = renderHook(() => useTTS({ viewRef, bookId: 'lossless-decode' }));
    await act(() => result.current.start());

    const audio = TestAudio.instances.at(-1)!;
    await act(async () => {
      audio.tick(audio.duration * 0.85);
      await flushMediaEvents();
    });
    expect(result.current.currentMark?.sentenceIndex).toBe(2);

    await act(async () => {
      audio.error = { code: 3 } as MediaError;
      audio.onerror?.();
      await flushMediaEvents();
    });
    expect(result.current.resumePromptVisible).toBe(true);

    await act(() => result.current.resume());
    const ssmlRequests = vi.mocked(fetch).mock.calls
      .filter(([url]) => String(url) === '/api/ssml')
      .map(([, init]) => JSON.parse(String(init?.body)) as { ssml: string; refresh_audio?: boolean });
    const refreshReq = ssmlRequests.find((req) => req.refresh_audio);
    expect(refreshReq).toBeDefined();
    expect(refreshReq?.ssml).not.toContain('甲句已完成');
    expect(refreshReq?.ssml).not.toContain('乙句已完成');
    expect(refreshReq?.ssml).toContain('丙句解码失败');
    expect(result.current.state).toBe('playing');
  });

  it('updates Media Session positionState and recovers cleanly across background/lock-screen events without duplicate retries', async () => {
    const setPositionState = vi.fn();
    Object.defineProperty(navigator, 'mediaSession', {
      configurable: true,
      value: {
        metadata: null,
        playbackState: 'none',
        setActionHandler: vi.fn((action, handler) => actions.set(action, handler)),
        setPositionState,
      },
    });
    const view = createView();
    const viewRef = { current: view };
    const { result } = renderHook(() => useTTS({ viewRef, bookId: 'bg-resume', chapterTitle: '第一章' }));

    await act(() => result.current.start());
    const audio = TestAudio.instances.at(-1)!;
    await act(async () => {
      audio.tick(4);
      await flushMediaEvents();
    });
    expect(setPositionState).toHaveBeenCalledWith({
      duration: 30,
      position: 4,
      playbackRate: 1,
    });

    // While hidden, playback advances and updates Media Session positionState;
    // returning to visible syncs React currentMark without double-playing.
    await act(async () => {
      Object.defineProperty(document, 'visibilityState', { value: 'hidden' });
      document.dispatchEvent(new Event('visibilitychange'));
      audio.finish();
      await flushMediaEvents();
    });
    await waitFor(() =>
      expect(JSON.parse(localStorage.getItem('z-reader-tts-session:bg-resume')!).cfi).toBe('cfi-1'),
    );
    const playCallsBeforeForeground = audio.playCalls;
    await act(async () => {
      audio.tick(6);
      Object.defineProperty(document, 'visibilityState', { value: 'visible' });
      document.dispatchEvent(new Event('visibilitychange'));
      await flushMediaEvents();
    });
    expect(result.current.currentMark?.cfi).toBe('cfi-1');
    expect(audio.playCalls).toBe(playCallsBeforeForeground);

    // If OS pauses playback in background and auto-resume is blocked by NotAllowedError,
    // follow-up focus/pageshow events must NOT spam play(), while a user tap resumes from the exact offset.
    await act(async () => {
      audio.pause();
      await flushMediaEvents();
    });
    audio.playError = new DOMException('User gesture required', 'NotAllowedError');
    const playsBeforeWake = audio.playCalls;
    await act(async () => {
      window.dispatchEvent(new Event('pageshow'));
      await flushMediaEvents();
    });
    expect(result.current.resumePromptVisible).toBe(true);
    expect(audio.playCalls).toBe(playsBeforeWake + 1);

    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      document.dispatchEvent(new Event('resume'));
      await flushMediaEvents();
    });
    expect(audio.playCalls).toBe(playsBeforeWake + 1);

    audio.playError = null;
    await act(async () => {
      document.dispatchEvent(new Event('pointerup'));
      await flushMediaEvents();
    });
    expect(result.current.state).toBe('playing');
    expect(result.current.resumePromptVisible).toBe(false);
    expect(audio.currentTime).toBe(6);

    // Stopping clears Media Session positionState.
    setPositionState.mockClear();
    await act(() => result.current.stop());
    expect(setPositionState).toHaveBeenCalledWith();
  });

  function createGroupedView(groups: Array<Array<{ text: string; cfi: string }>>) {
    const getTTSSentences = vi.fn(() => ({
      [Symbol.asyncIterator]() {
        let groupIdx = 0;
        let itemIdx = 0;
        const toSentence = (item: { text: string; cfi: string }): TTSSentence => ({
          text: item.text,
          ssml: `<speak>${item.text}</speak>`,
          cfi: item.cfi,
          sectionIndex: 0,
          words: [],
        });
        return {
          async next(): Promise<IteratorResult<TTSSentence>> {
            while (groupIdx < groups.length && itemIdx >= groups[groupIdx].length) {
              groupIdx += 1;
              itemIdx = 0;
            }
            if (groupIdx >= groups.length) return { done: true, value: undefined };
            const item = groups[groupIdx][itemIdx++];
            return { done: false, value: toSentence(item) };
          },
          nextAvailable(): IteratorResult<TTSSentence> | undefined {
            if (groupIdx >= groups.length || itemIdx >= groups[groupIdx].length) {
              return undefined;
            }
            const item = groups[groupIdx][itemIdx++];
            return { done: false, value: toSentence(item) };
          },
        };
      },
    }));
    return {
      getTTSSentences,
      lastLocation: { cfi: 'cfi-start' },
      renderer: { getContents: vi.fn(() => []), next: vi.fn(), scrollToAnchor: vi.fn() },
    } as unknown as ReaderViewHandle;
  }

  function spyGaplessHooks() {
    let gaplessEnabled = true;
    let onFail: ((ssml: string, hadPartialBytes: boolean) => void) | null = null;
    let onGaplessReady: (() => void) | null = null;
    let onSegmentChange: ((ssml: string, marks: TTSMark[]) => void) | null = null;
    let onMarkChange: ((mark: TTSMark, index: number) => void) | null = null;
    const origFailReg = backendTTS.onGaplessAppendFailedCallback.bind(backendTTS);
    const origReadyReg = backendTTS.onGaplessReadyCallback.bind(backendTTS);
    const origSegReg = backendTTS.onSegmentChangeCallback.bind(backendTTS);
    const origMarkReg = backendTTS.onMarkChangeCallback.bind(backendTTS);
    const spies: Array<{ mockRestore: () => void }> = [
      vi.spyOn(backendTTS, 'onGaplessAppendFailedCallback').mockImplementation((cb) => {
        onFail = cb;
        origFailReg(cb);
      }),
      vi.spyOn(backendTTS, 'onGaplessReadyCallback').mockImplementation((cb) => {
        onGaplessReady = cb;
        origReadyReg(cb);
      }),
      vi.spyOn(backendTTS, 'onSegmentChangeCallback').mockImplementation((cb) => {
        onSegmentChange = cb;
        origSegReg(cb);
      }),
      vi.spyOn(backendTTS, 'onMarkChangeCallback').mockImplementation((cb) => {
        onMarkChange = cb;
        origMarkReg(cb);
      }),
      vi.spyOn(backendTTS, 'canAppendGapless').mockImplementation(() => gaplessEnabled),
    ];
    const appendSpy = vi.spyOn(backendTTS, 'appendGaplessChunk').mockResolvedValue(true);
    const finishSpy = vi.spyOn(backendTTS, 'finishGapless').mockImplementation(() => {});
    const preloadSpy = vi.spyOn(backendTTS, 'preloadMultiple');
    const speakSpy = vi.spyOn(backendTTS, 'speak');
    spies.push(appendSpy, finishSpy, preloadSpy, speakSpy);
    return {
      setGaplessEnabled: (enabled: boolean) => { gaplessEnabled = enabled; },
      emitFail: (ssml: string, hadPartialBytes: boolean) => onFail?.(ssml, hadPartialBytes),
      emitGaplessReady: () => onGaplessReady?.(),
      emitSegmentChange: (ssml: string, marks: TTSMark[]) => onSegmentChange?.(ssml, marks),
      emitMarkChange: (mark: TTSMark, index: number) => onMarkChange?.(mark, index),
      appendSpy,
      finishSpy,
      preloadSpy,
      speakSpy,
      restore: () => spies.forEach(spy => spy.mockRestore()),
    };
  }

  it('keeps pending gapless retry chunk C intact when entering B, blocks D ahead of C, and retries C before D', async () => {
    const groups = [
      [{ text: '甲段开头内容。', cfi: 'cfi-a0' }],
      [{ text: '乙段短句内容。', cfi: 'cfi-b0' }],
      [
        { text: '丙段第一句已完成。', cfi: 'cfi-c0' },
        { text: '丙段第二句待续读。', cfi: 'cfi-c1' },
        { text: '丙段第三句末尾。', cfi: 'cfi-c2' },
      ],
      [{ text: '丁段后续章节。', cfi: 'cfi-d0' }],
    ];
    const harness = spyGaplessHooks();
    try {
      const viewRef = { current: createGroupedView(groups) };
      const { result } = renderHook(() => useTTS({ viewRef, bookId: 'gapless-order-1' }));
      await act(() => result.current.start());

      await waitFor(() => expect(harness.appendSpy).toHaveBeenCalledTimes(2));
      const [chunkBSsml, chunkBMarks] = harness.appendSpy.mock.calls[0] as [string, TTSMark[]];
      const [chunkCSsml] = harness.appendSpy.mock.calls[1] as [string, TTSMark[]];
      expect(chunkBSsml).toContain('乙段短句内容');
      expect(chunkCSsml).toContain('丙段第一句已完成');
      expect(chunkCSsml).toContain('丙段第三句末尾');
      await waitFor(() =>
        expect(harness.preloadSpy.mock.calls.flatMap(([list]) => list)).toEqual(
          expect.arrayContaining([expect.stringContaining('丁段后续章节')]),
        ),
      );

      // C fails mid-append with partial bytes while A is still playing and B is queued.
      harness.finishSpy.mockClear();
      harness.preloadSpy.mockClear();
      await act(async () => {
        harness.emitFail(chunkCSsml, true);
        harness.emitSegmentChange(chunkBSsml, chunkBMarks);
        harness.emitMarkChange(chunkBMarks[0], 0);
        await flushMediaEvents();
      });

      // Entering B must NOT wipe retry chunk C, must NOT append D ahead of C,
      // must NOT duplicate C into pendingRef, and must NOT call finishGapless().
      expect(harness.appendSpy).toHaveBeenCalledTimes(2);
      expect(harness.finishSpy).not.toHaveBeenCalled();
      expect(
        harness.preloadSpy.mock.calls.flatMap(([list]) => list).some(s => s === chunkCSsml),
      ).toBe(false);

      // When playback ends after B, C is retried in full, then D follows cleanly.
      harness.setGaplessEnabled(false);
      const audio = TestAudio.instances.at(-1)!;
      const speaksBeforeRetry = harness.speakSpy.mock.calls.length;
      await act(async () => {
        audio.finish();
        await flushMediaEvents();
      });
      await waitFor(() => expect(harness.speakSpy).toHaveBeenCalledTimes(speaksBeforeRetry + 1));
      const retriedC = harness.speakSpy.mock.calls[speaksBeforeRetry][0];
      expect(retriedC).toContain('丙段第一句已完成');
      expect(retriedC).toContain('丙段第二句待续读');
      expect(retriedC).toContain('丙段第三句末尾');
      expect(retriedC).not.toContain('丁段后续章节');

      await act(async () => {
        audio.finish();
        await flushMediaEvents();
      });
      await waitFor(() => expect(harness.speakSpy).toHaveBeenCalledTimes(speaksBeforeRetry + 2));
      expect(harness.speakSpy.mock.calls[speaksBeforeRetry + 1][0]).toContain('丁段后续章节');

      await act(async () => {
        audio.finish();
        await flushMediaEvents();
      });
      await waitFor(() => expect(result.current.state).toBe('stopped'));
    } finally {
      harness.restore();
    }
  });

  it('does not duplicate retry chunk C when pendingRef is empty and resumes partial C mid-chunk before appending D', async () => {
    const baseGroups = [
      [{ text: '甲段开头内容。', cfi: 'cfi-a0' }],
      [{ text: '乙段短句内容。', cfi: 'cfi-b0' }],
      [
        { text: '丙段第一句已完成。', cfi: 'cfi-c0' },
        { text: '丙段第二句待续读。', cfi: 'cfi-c1' },
        { text: '丙段第三句末尾。', cfi: 'cfi-c2' },
      ],
    ];
    const harness = spyGaplessHooks();
    try {
      // Part 1: with pendingRef empty (end of book after C), entering B must NOT
      // re-fetch C into pendingRef or call finishGapless() while C is pending retry.
      const emptyPendingRef = { current: createGroupedView(baseGroups) };
      const first = renderHook(() => useTTS({ viewRef: emptyPendingRef, bookId: 'gapless-empty' }));
      await act(() => first.result.current.start());
      await waitFor(() => expect(harness.appendSpy).toHaveBeenCalledTimes(2));
      const [bSsml1, bMarks1] = harness.appendSpy.mock.calls[0] as [string, TTSMark[]];
      const [cSsml1] = harness.appendSpy.mock.calls[1] as [string, TTSMark[]];

      harness.preloadSpy.mockClear();
      harness.finishSpy.mockClear();
      await act(async () => {
        harness.emitFail(cSsml1, true);
        harness.emitSegmentChange(bSsml1, bMarks1);
        await flushMediaEvents();
      });
      expect(harness.appendSpy).toHaveBeenCalledTimes(2);
      expect(harness.preloadSpy).not.toHaveBeenCalled();
      expect(harness.finishSpy).not.toHaveBeenCalled();
      first.unmount();

      // Part 2: playback enters B, then enters partial C up to mark C1 (C0 completed),
      // then ends -> retries only C1+C2 without replaying C0, and appends D to the new session.
      harness.appendSpy.mockClear();
      harness.finishSpy.mockClear();
      harness.preloadSpy.mockClear();
      harness.speakSpy.mockClear();
      const fullRef = {
        current: createGroupedView([...baseGroups, [{ text: '丁段后续章节。', cfi: 'cfi-d0' }]]),
      };
      const second = renderHook(() => useTTS({ viewRef: fullRef, bookId: 'gapless-mid-c' }));
      await act(() => second.result.current.start());
      await waitFor(() => expect(harness.appendSpy).toHaveBeenCalledTimes(2));
      const [bSsml2, bMarks2] = harness.appendSpy.mock.calls[0] as [string, TTSMark[]];
      const [cSsml2, cMarks2] = harness.appendSpy.mock.calls[1] as [string, TTSMark[]];
      await waitFor(() =>
        expect(harness.preloadSpy.mock.calls.flatMap(([list]) => list)).toEqual(
          expect.arrayContaining([expect.stringContaining('丁段后续章节')]),
        ),
      );

      await act(async () => {
        harness.emitFail(cSsml2, true);
        harness.emitSegmentChange(bSsml2, bMarks2);
        harness.emitMarkChange(bMarks2[0], 0);
        await flushMediaEvents();
      });
      expect(harness.appendSpy).toHaveBeenCalledTimes(2);

      // Playback crosses into partial C and completes C0 (mark advances to C1).
      await act(async () => {
        harness.emitSegmentChange(cSsml2, cMarks2);
        harness.emitMarkChange(cMarks2[1], 1);
        await flushMediaEvents();
      });
      expect(second.result.current.currentMark?.cfi).toBe('cfi-c1');

      const audio = TestAudio.instances.at(-1)!;
      const speaksBeforeRetry = harness.speakSpy.mock.calls.length;
      await act(async () => {
        audio.finish();
        await flushMediaEvents();
      });
      await waitFor(() => expect(harness.speakSpy).toHaveBeenCalledTimes(speaksBeforeRetry + 1));
      const retriedTail = harness.speakSpy.mock.calls[speaksBeforeRetry][0];
      expect(retriedTail).not.toContain('丙段第一句已完成');
      expect(retriedTail).toContain('丙段第二句待续读');
      expect(retriedTail).toContain('丙段第三句末尾');

      // Because advance() cleared appendedChunksRef and gaplessRetryChunkRef,
      // D is now cleanly appended onto the fresh gapless session after C's tail.
      await waitFor(() => expect(harness.appendSpy).toHaveBeenCalledTimes(3));
      expect(harness.appendSpy.mock.calls[2][0]).toContain('丁段后续章节');
      second.unmount();
    } finally {
      harness.restore();
    }
  });

  it('preserves retry chunk C ahead of D in strict B -> C -> D order on cascading failure of B', async () => {
    const groups = [
      [{ text: '甲段开头内容。', cfi: 'cfi-a0' }],
      [{ text: '乙段短句内容。', cfi: 'cfi-b0' }],
      [{ text: '丙段中间内容。', cfi: 'cfi-c0' }],
      [{ text: '丁段后续章节。', cfi: 'cfi-d0' }],
    ];

    for (const enterBBeforeFail of [false, true]) {
      const harness = spyGaplessHooks();
      try {
        const viewRef = { current: createGroupedView(groups) };
        const { result, unmount } = renderHook(() =>
          useTTS({ viewRef, bookId: `gapless-cascade-${String(enterBBeforeFail)}` }),
        );
        await act(() => result.current.start());
        await waitFor(() => expect(harness.appendSpy).toHaveBeenCalledTimes(2));
        const [chunkBSsml, chunkBMarks] = harness.appendSpy.mock.calls[0] as [string, TTSMark[]];
        const [chunkCSsml] = harness.appendSpy.mock.calls[1] as [string, TTSMark[]];
        await waitFor(() =>
          expect(harness.preloadSpy.mock.calls.flatMap(([list]) => list)).toEqual(
            expect.arrayContaining([expect.stringContaining('丁段后续章节')]),
          ),
        );

        await act(async () => {
          harness.emitFail(chunkCSsml, true);
          if (enterBBeforeFail) {
            harness.emitSegmentChange(chunkBSsml, chunkBMarks);
            harness.emitMarkChange(chunkBMarks[0], 0);
          }
          harness.emitFail(chunkBSsml, true);
          await flushMediaEvents();
        });

        harness.setGaplessEnabled(false);
        const audio = TestAudio.instances.at(-1)!;
        const spokenAfterA: string[] = [];
        for (let step = 0; step < 3; step += 1) {
          const prevCount = harness.speakSpy.mock.calls.length;
          await act(async () => {
            audio.finish();
            await flushMediaEvents();
          });
          await waitFor(() => expect(harness.speakSpy).toHaveBeenCalledTimes(prevCount + 1));
          spokenAfterA.push(harness.speakSpy.mock.calls[prevCount][0]);
        }
        expect(spokenAfterA[0]).toContain('乙段短句内容');
        expect(spokenAfterA[1]).toContain('丙段中间内容');
        expect(spokenAfterA[2]).toContain('丁段后续章节');

        await act(async () => {
          audio.finish();
          await flushMediaEvents();
        });
        await waitFor(() => expect(result.current.state).toBe('stopped'));
        unmount();
      } finally {
        harness.restore();
      }
    }
  });

  it('jumps to an arbitrary CFI with autoPlay and repositions without auto-starting when paused', async () => {
    const view = createView();
    const viewRef = { current: view };
    const { result } = renderHook(() => useTTS({ viewRef, bookId: 'jump-book' }));

    await act(() => result.current.jumpToCFI('zr:v1:sec=3&blk=2&off=0', { autoPlay: true }));
    expect(view.getTTSSentences).toHaveBeenLastCalledWith('zr:v1:sec=3&blk=2&off=0');
    expect(result.current.state).toBe('playing');

    // Empty CFI is a safe no-op.
    await expect(act(() => result.current.jumpToCFI(''))).resolves.toBe(false);

    // Fast in-buffer seek when target CFI is inside the active chunk.
    const seekSpy = vi.spyOn(backendTTS, 'seekToSentence').mockReturnValueOnce(true);
    try {
      let jumped = false;
      await act(async () => {
        jumped = await result.current.jumpToCFI('cfi-0', { autoPlay: true });
      });
      expect(jumped).toBe(true);
      expect(seekSpy).toHaveBeenCalled();
    } finally {
      seekSpy.mockRestore();
    }

    // Chapter sleep timer updates its target section on manual jump instead of stopping.
    act(() => result.current.setSleepTimerEndOfChapter());
    await act(() => result.current.jumpToCFI('zr:v1:sec=5&blk=0&off=0', { autoPlay: true }));
    expect(result.current.sleepTimer.mode).toBe('chapter');

    act(() => result.current.pause());
    expect(result.current.state).toBe('paused');

    await act(() => result.current.jumpToCFI('zr:v1:sec=4&blk=0&off=0', { autoPlay: false }));
    expect(result.current.state).toBe('paused');

    await act(() => result.current.start());
    expect(view.getTTSSentences).toHaveBeenLastCalledWith('zr:v1:sec=4&blk=0&off=0');
    expect(result.current.state).toBe('playing');

    // Repositioning while stopped clears and warms from the new CFI without playing.
    act(() => result.current.stop());
    await act(() => result.current.jumpToCFI('zr:v1:sec=6&blk=0&off=0', { autoPlay: false }));
    expect(result.current.state).toBe('stopped');
    expect(view.getTTSSentences).toHaveBeenLastCalledWith('zr:v1:sec=6&blk=0&off=0');
  });

  it('stops automatically when end-of-chapter sleep timer crosses into the next section', async () => {
    const getTTSSentences = vi.fn(async function* (): AsyncGenerator<TTSSentence> {
      yield {
        text: '第一章末尾句。',
        ssml: '<speak>第一章末尾句。</speak>',
        cfi: 'zr:v1:sec=0&blk=0&off=0&src=1&eblk=0&eoff=7',
        sectionIndex: 0,
        words: [{ text: '第一章末尾句。', cfi: 'zr:v1:sec=0&blk=0&off=0&src=1&eblk=0&eoff=7' }],
      };
      yield {
        text: '第二章开头句。',
        ssml: '<speak>第二章开头句。</speak>',
        cfi: 'zr:v1:sec=1&blk=0&off=0&src=1&eblk=0&eoff=7',
        sectionIndex: 1,
        words: [{ text: '第二章开头句。', cfi: 'zr:v1:sec=1&blk=0&off=0&src=1&eblk=0&eoff=7' }],
      };
    });
    const viewRef = {
      current: {
        getTTSSentences,
        lastLocation: { cfi: 'zr:v1:sec=0&blk=0&off=0' },
        renderer: { getContents: vi.fn(() => []), clearHighlight: vi.fn() },
      } as unknown as ReaderViewHandle,
    };

    let emittedMark: ((mark: TTSMark, index: number) => void) | null = null;
    const markSpy = vi.spyOn(backendTTS, 'onMarkChangeCallback').mockImplementation((cb) => {
      emittedMark = cb;
    });
    try {
      const { result } = renderHook(() => useTTS({ viewRef, bookId: 'chapter-sleep' }));
      await act(() => result.current.start());
      expect(result.current.state).toBe('playing');

      act(() => result.current.setSleepTimerEndOfChapter());
      expect(result.current.sleepTimer.mode).toBe('chapter');

      act(() => {
        emittedMark?.({
          name: '0',
          text: '第一章末尾句。',
          cfi: 'zr:v1:sec=0&blk=0&off=0&src=1&eblk=0&eoff=7',
          sentenceCfi: 'zr:v1:sec=0&blk=0&off=0&src=1&eblk=0&eoff=7',
        }, 0);
      });
      expect(result.current.state).toBe('playing');

      act(() => {
        emittedMark?.({
          name: '1',
          text: '第二章开头句。',
          cfi: 'zr:v1:sec=1&blk=0&off=0&src=1&eblk=0&eoff=7',
          sentenceCfi: 'zr:v1:sec=1&blk=0&off=0&src=1&eblk=0&eoff=7',
        }, 1);
      });
      expect(result.current.state).toBe('stopped');
      expect(result.current.sleepTimer.mode).toBe('off');
      expect(result.current.ttsStatus.headline).toBe('睡眠定时已结束');
    } finally {
      markSpy.mockRestore();
    }
  });

  it('lazily locks chapter sleep section on the first mark when no lastLocation is available', async () => {
    const viewRef = {
      current: {
        getTTSSentences: vi.fn(async function* (): AsyncGenerator<TTSSentence> {
          yield {
            text: '章节首句。',
            ssml: '<speak>章节首句。</speak>',
            cfi: 'zr:v1:sec=2&blk=0&off=0&src=1&eblk=0&eoff=5',
            sectionIndex: 2,
            words: [{ text: '章节首句。', cfi: 'zr:v1:sec=2&blk=0&off=0&src=1&eblk=0&eoff=5' }],
          };
        }),
        lastLocation: undefined,
        renderer: { getContents: vi.fn(() => []), clearHighlight: vi.fn() },
      } as unknown as ReaderViewHandle,
    };

    let emittedMark: ((mark: TTSMark, index: number) => void) | null = null;
    const markSpy = vi.spyOn(backendTTS, 'onMarkChangeCallback').mockImplementation((cb) => {
      emittedMark = cb;
    });
    try {
      const { result } = renderHook(() => useTTS({ viewRef, bookId: 'chapter-sleep-lazy' }));
      act(() => result.current.setSleepTimerEndOfChapter());
      await act(() => result.current.start());
      expect(result.current.state).toBe('playing');

      act(() => {
        emittedMark?.({
          name: '0',
          text: '章节首句。',
          cfi: 'zr:v1:sec=2&blk=0&off=0',
          sentenceCfi: 'zr:v1:sec=2&blk=0&off=0',
        }, 0);
      });
      expect(result.current.state).toBe('playing');

      act(() => {
        emittedMark?.({
          name: '1',
          text: '下一章。',
          cfi: 'zr:v1:sec=3&blk=0&off=0',
          sentenceCfi: 'zr:v1:sec=3&blk=0&off=0',
        }, 1);
      });
      expect(result.current.state).toBe('stopped');
      expect(result.current.sleepTimer.mode).toBe('off');
    } finally {
      markSpy.mockRestore();
    }
  });

  it('handles warmFirstChunk edge cases safely without network requests', async () => {
    const viewRef: { current: ReaderViewHandle | null } = { current: null };
    const { result } = renderHook(() => useTTS({ viewRef, bookId: 'warm-edge' }));

    // Missing view / getTTSSentences is a no-op.
    act(() => result.current.warmFirstChunk());

    // Synchronous throw from getTTSSentences is caught cleanly.
    viewRef.current = {
      getTTSSentences: vi.fn(() => {
        throw new Error('sync fail');
      }),
      lastLocation: { cfi: 'zr:v1:sec=0&blk=0&off=0' },
      renderer: { getContents: vi.fn(() => []), clearHighlight: vi.fn() },
    } as unknown as ReaderViewHandle;
    act(() => result.current.warmFirstChunk());

    // Empty generator resolves to null and disposes buffer before start() runs.
    viewRef.current = {
      getTTSSentences: vi.fn(async function* (): AsyncGenerator<TTSSentence> {
        // yields nothing
      }),
      lastLocation: { cfi: 'zr:v1:sec=0&blk=1&off=0' },
      renderer: { getContents: vi.fn(() => []), clearHighlight: vi.fn() },
    } as unknown as ReaderViewHandle;
    act(() => result.current.warmFirstChunk());
    await new Promise((r) => setTimeout(r, 0));

    // Starting on an empty generator stops cleanly.
    await act(() => result.current.start());
    expect(result.current.state).toBe('stopped');

    // Rejection while entry is still active clears prepared chunk (distinct CFI avoids dedup).
    viewRef.current = {
      getTTSSentences: vi.fn(async function* (): AsyncGenerator<TTSSentence> {
        throw new Error('async fail active');
        yield { text: '', ssml: '', cfi: '', sectionIndex: 0, words: [] };
      }),
      lastLocation: { cfi: 'zr:v1:sec=0&blk=2&off=0' },
      renderer: { getContents: vi.fn(() => []), clearHighlight: vi.fn() },
    } as unknown as ReaderViewHandle;
    act(() => result.current.warmFirstChunk());
    await new Promise((r) => setTimeout(r, 0));

    // Duplicate warmFirstChunk with same CFI/settings deduplicates, and stop invalidates before settle.
    let resolveDeferred!: () => void;
    const deferredResolve = new Promise<void>((res) => { resolveDeferred = res; });
    const getSlow = vi.fn(async function* (): AsyncGenerator<TTSSentence> {
      await deferredResolve;
      yield {
        text: '延迟句。',
        ssml: '<speak>延迟句。</speak>',
        cfi: 'zr:v1:sec=0&blk=3&off=0',
        sectionIndex: 0,
        words: [{ text: '延迟句。', cfi: 'zr:v1:sec=0&blk=3&off=0' }],
      };
    });
    viewRef.current = {
      getTTSSentences: getSlow,
      lastLocation: { cfi: 'zr:v1:sec=0&blk=3&off=0' },
      renderer: { getContents: vi.fn(() => []), clearHighlight: vi.fn() },
    } as unknown as ReaderViewHandle;
    act(() => {
      result.current.warmFirstChunk();
      result.current.warmFirstChunk();
    });
    expect(getSlow).toHaveBeenCalledTimes(1);
    await Promise.resolve();
    await Promise.resolve();
    act(() => result.current.stop());
    resolveDeferred();
    await flushMediaEvents();

    // Invalidated before rejection also disposes cleanly.
    let rejectDeferred!: (err: Error) => void;
    const deferredReject = new Promise<void>((_res, rej) => { rejectDeferred = rej; });
    viewRef.current = {
      getTTSSentences: vi.fn(async function* (): AsyncGenerator<TTSSentence> {
        await deferredReject;
        yield { text: '', ssml: '', cfi: '', sectionIndex: 0, words: [] };
      }),
      lastLocation: { cfi: 'zr:v1:sec=0&blk=4&off=0' },
      renderer: { getContents: vi.fn(() => []), clearHighlight: vi.fn() },
    } as unknown as ReaderViewHandle;
    act(() => result.current.warmFirstChunk());
    await Promise.resolve();
    await Promise.resolve();
    act(() => result.current.stop());
    rejectDeferred(new Error('async fail stale'));
    await flushMediaEvents();

    // Warmed chunk is adopted when start() runs after settlement, and highlight navigates when section unmounted.
    const goToSpy = vi.fn(async (_cfi: string) => {
      void _cfi;
    });
    const scrollToAnchorSpy = vi.fn();
    let mounted = false;
    viewRef.current = {
      getTTSSentences: vi.fn(async function* (): AsyncGenerator<TTSSentence> {
        yield {
          text: '预热 adopted 句。',
          ssml: '<speak>预热 adopted 句。</speak>',
          cfi: 'zr:v1:sec=0&blk=5&off=0',
          sectionIndex: 0,
          words: [{ text: '预热 adopted 句。', cfi: 'zr:v1:sec=0&blk=5&off=0' }],
        };
      }),
      lastLocation: { cfi: 'zr:v1:sec=0&blk=5&off=0' },
      resolveCFI: vi.fn(() => ({
        index: 7,
        anchor: () => document.createRange(),
      })),
      goTo: vi.fn(async (cfi: string) => {
        await goToSpy(cfi);
        mounted = true;
      }),
      renderer: {
        getContents: vi.fn(() => (mounted ? [{ index: 7, doc: document, root: document.body }] : [])),
        clearHighlight: vi.fn(),
        scrollToAnchor: scrollToAnchorSpy,
      },
    } as unknown as ReaderViewHandle;
    act(() => result.current.warmFirstChunk());
    await new Promise((r) => setTimeout(r, 0));
    await act(() => result.current.start());
    expect(result.current.state).toBe('playing');
    await waitFor(() => expect(goToSpy).toHaveBeenCalled());
    expect(scrollToAnchorSpy).toHaveBeenCalled();

    // Calling warmFirstChunk while playing returns early.
    const callsBefore = (viewRef.current.getTTSSentences as ReturnType<typeof vi.fn>).mock.calls.length;
    act(() => result.current.warmFirstChunk());
    expect(viewRef.current.getTTSSentences).toHaveBeenCalledTimes(callsBefore);

    // Highlight bail-out when content remains unmounted even after goTo().
    mounted = false;
    (viewRef.current.goTo as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {});
    act(() => result.current.restoreCurrentHighlight());
    await new Promise((r) => setTimeout(r, 0));
  });

  it('handles retry-segment transitions, backward seek from retry chunk, and earlier-retry append failure', async () => {
    const groups = [
      [{ text: '甲段开头内容。', cfi: 'cfi-r-a0' }],
      [{ text: '乙段中间内容。', cfi: 'cfi-r-b0' }],
      [{ text: '丙段后部内容。', cfi: 'cfi-r-c0' }],
      [{ text: '丁段尾声章节。', cfi: 'cfi-r-d0' }],
    ];
    const harness = spyGaplessHooks();
    try {
      const viewRef = { current: createGroupedView(groups) };
      const { result, unmount } = renderHook(() =>
        useTTS({ viewRef, bookId: 'gapless-retry-transitions' }),
      );
      await act(() => result.current.start());
      await waitFor(() => expect(harness.appendSpy).toHaveBeenCalledTimes(2));
      const [chunkASsml, chunkAMarks] = harness.speakSpy.mock.calls[0] as [string, TTSMark[]];
      const [chunkBSsml, chunkBMarks] = harness.appendSpy.mock.calls[0] as [string, TTSMark[]];
      const [chunkCSsml, chunkCMarks] = harness.appendSpy.mock.calls[1] as [string, TTSMark[]];

      // Mark C as partial-retry while B stays appended, jump into C (flushes B into playedChunks),
      // then seek back to A (requeues movedBack B without duplicating retry chunk C).
      await act(async () => {
        harness.emitFail(chunkCSsml, true);
        harness.emitSegmentChange(chunkCSsml, chunkCMarks);
        harness.emitSegmentChange(chunkASsml, chunkAMarks);
        await flushMediaEvents();
      });

      // Now fail current chunk A with partial bytes so prevRetry = A, trigger append of B,
      // fail later chunk B (prevRetry.endIndex < B.startIndex -> requeues B), then advance into B
      // to clear the earlier retry chunk A.
      await act(async () => {
        harness.emitFail(chunkASsml, true);
        harness.emitGaplessReady();
        await flushMediaEvents();
      });
      await act(async () => {
        harness.emitFail(chunkBSsml, false);
        harness.emitGaplessReady();
        await flushMediaEvents();
      });
      await act(async () => {
        harness.emitSegmentChange(chunkBSsml, chunkBMarks);
        await flushMediaEvents();
      });

      act(() => result.current.stop());
      unmount();
    } finally {
      harness.restore();
    }
  });
});
