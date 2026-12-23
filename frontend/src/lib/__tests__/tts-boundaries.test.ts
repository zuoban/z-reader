import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  alignMarksToBoundaries,
  findMarkIndexAtTime,
  findSentenceStartTime,
} from '@/lib/tts/boundaries';
import { BackendTTS } from '@/lib/tts';
import { flushMediaEvents, installTestAudio, TestAudio } from '@/test/tts-audio';
import type { TTSMark } from '@/lib/tts';

describe('TTS boundary alignment and exact seeking', () => {
  it('aligns word marks monotonically and fills punctuation gaps', () => {
    const marks: TTSMark[] = [
      { name: '0', text: '坦普', sentenceIndex: 0 },
      { name: '1', text: '，', sentenceIndex: 0 },
      { name: '2', text: '葛兰汀', sentenceIndex: 0 },
      { name: '3', text: '第二句', sentenceIndex: 1 },
    ];
    const startTimes = alignMarksToBoundaries(marks, {
      w: [
        { o: 120, d: 400, t: '坦普' },
        { o: 650, d: 700, t: '葛兰汀' },
        { o: 2100, d: 500, t: '第二句' },
      ],
    });
    expect(startTimes).toEqual([0.12, 0.12, 0.65, 2.1]);
    expect(findMarkIndexAtTime(startTimes!, 0)).toBe(0);
    expect(findMarkIndexAtTime(startTimes!, 0.7)).toBe(2);
    expect(findMarkIndexAtTime(startTimes!, 3.0)).toBe(3);
    expect(findSentenceStartTime(marks, startTimes!, 1)).toBe(2.1);
  });

  it('falls back to sentence boundaries when word boundaries are absent', () => {
    const marks: TTSMark[] = [
      { name: '0', text: 'First sentence', sentenceIndex: 0 },
      { name: '1', text: 'Second sentence', sentenceIndex: 1 },
    ];
    const startTimes = alignMarksToBoundaries(marks, {
      s: [
        { o: 50, d: 1800, t: 'First sentence.' },
        { o: 1900, d: 2100, t: 'Second sentence.' },
      ],
    });
    expect(startTimes).toEqual([0.05, 1.9]);
  });

  it('seeks inside the active audio element without fetching again', async () => {
    installTestAudio();
    const key = 'a'.repeat(64);
    const fetchMock = vi.fn(async (url: string) => {
      if (url.startsWith('/api/tts/boundaries')) {
        return new Response(JSON.stringify({
          w: [
            { o: 100, d: 500, t: '第一句' },
            { o: 4200, d: 600, t: '第二句' },
          ],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('mp3', {
        status: 200,
        headers: {
          'Content-Type': 'audio/mpeg',
          'X-TTS-Key': key,
          'X-TTS-Boundaries': '1',
        },
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const player = new BackendTTS();
    const marks: TTSMark[] = [
      { name: '0', text: '第一句', sentenceIndex: 0 },
      { name: '1', text: '第二句', sentenceIndex: 1 },
    ];
    const onMark = vi.fn();
    player.onMarkChangeCallback(onMark);
    await player.speak('<speak>第一句。第二句。</speak>', marks, true, false, 10);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await flushMediaEvents();

    const audio = TestAudio.instances.at(-1)!;
    const seeked = player.seekToSentence(1);
    expect(seeked).toBe(true);
    expect(audio.currentTime).toBe(4.2);
    expect(onMark.mock.lastCall?.[0].text).toBe('第二句');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    player.stop();
  });

  beforeEach(() => {
    localStorage.clear();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });
});
