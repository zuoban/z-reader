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

  it('keeps highlight on the last arrived character for partial live boundaries ("春眠不觉晓" at 0.6s stays on "眠") and updates when remaining characters arrive', () => {
    const marks: TTSMark[] = [
      { name: '0', text: '春', sentenceIndex: 0 },
      { name: '1', text: '眠', sentenceIndex: 0 },
      { name: '2', text: '不', sentenceIndex: 0 },
      { name: '3', text: '觉', sentenceIndex: 0 },
      { name: '4', text: '晓', sentenceIndex: 0 },
    ];

    // Only the first 2 characters ("春" at 0s, "眠" at 0.3s) have arrived so far.
    const partialTimes = alignMarksToBoundaries(marks, {
      w: [
        { o: 0, d: 300, t: '春' },
        { o: 300, d: 300, t: '眠' },
      ],
    });
    expect(partialTimes).not.toBeNull();
    expect(partialTimes![0]).toBe(0);
    expect(partialTimes![1]).toBe(0.3);
    expect(Number.isFinite(partialTimes![2])).toBe(false);
    expect(Number.isFinite(partialTimes![3])).toBe(false);
    expect(Number.isFinite(partialTimes![4])).toBe(false);

    // At 0.6s (past last arrived boundary 0.3s), active highlight MUST stay on "眠" (index 1), NOT jump to "晓" (index 4).
    expect(findMarkIndexAtTime(partialTimes!, 0)).toBe(0);
    expect(findMarkIndexAtTime(partialTimes!, 0.3)).toBe(1);
    expect(findMarkIndexAtTime(partialTimes!, 0.6)).toBe(1);
    expect(findMarkIndexAtTime(partialTimes!, 10)).toBe(1);
    expect(findMarkIndexAtTime(partialTimes!, Number.POSITIVE_INFINITY)).toBe(1);

    // When the remaining characters ("不", "觉", "晓") subsequently arrive, timeline updates seamlessly.
    const fullTimes = alignMarksToBoundaries(marks, {
      w: [
        { o: 0, d: 300, t: '春' },
        { o: 300, d: 300, t: '眠' },
        { o: 600, d: 300, t: '不' },
        { o: 900, d: 300, t: '觉' },
        { o: 1200, d: 300, t: '晓' },
      ],
    });
    expect(fullTimes).toEqual([0, 0.3, 0.6, 0.9, 1.2]);
    expect(findMarkIndexAtTime(fullTimes!, 0.6)).toBe(2);
    expect(findMarkIndexAtTime(fullTimes!, 0.9)).toBe(3);
    expect(findMarkIndexAtTime(fullTimes!, 1.2)).toBe(4);
    expect(findMarkIndexAtTime(fullTimes!, 2.0)).toBe(4);
  });

  it('preserves leading and interior punctuation backfill while preventing unarrived trailing marks or sentence seeks from clamping', () => {
    const marks: TTSMark[] = [
      { name: '0', text: '“', sentenceIndex: 0 },
      { name: '1', text: '春', sentenceIndex: 0 },
      { name: '2', text: '眠', sentenceIndex: 0 },
      { name: '3', text: '，', sentenceIndex: 0 },
      { name: '4', text: '不', sentenceIndex: 1 },
      { name: '5', text: '觉', sentenceIndex: 1 },
      { name: '6', text: '晓', sentenceIndex: 1 },
      { name: '7', text: '。', sentenceIndex: 1 },
    ];

    const partialTimes = alignMarksToBoundaries(marks, {
      w: [
        { o: 100, d: 200, t: '春' },
        { o: 300, d: 250, t: '眠' },
      ],
    });
    expect(partialTimes).toEqual([
      0.1,
      0.1,
      0.3,
      Number.POSITIVE_INFINITY,
      Number.POSITIVE_INFINITY,
      Number.POSITIVE_INFINITY,
      Number.POSITIVE_INFINITY,
      Number.POSITIVE_INFINITY,
    ]);
    // At 0.6s highlight stays on "眠" (index 2), not punctuation "，" or end "。".
    expect(findMarkIndexAtTime(partialTimes!, 0.6)).toBe(2);
    expect(findSentenceStartTime(marks, partialTimes!, 0)).toBe(0.1);
    // Unarrived sentence 1 must not map to lastSec (0.3); returns null until boundaries arrive.
    expect(findSentenceStartTime(marks, partialTimes!, 1)).toBeNull();

    const fullTimes = alignMarksToBoundaries(marks, {
      w: [
        { o: 100, d: 200, t: '春' },
        { o: 300, d: 250, t: '眠' },
        { o: 650, d: 200, t: '不' },
        { o: 900, d: 200, t: '觉' },
        { o: 1150, d: 250, t: '晓' },
      ],
    });
    expect(fullTimes).toEqual([
      0.1,
      0.1,
      0.3,
      0.3,
      0.65,
      0.9,
      1.15,
      Number.POSITIVE_INFINITY,
    ]);
    // Interior comma backfills to 0.3, sentence 1 seeking works, and end of audio stays on "晓".
    expect(findSentenceStartTime(marks, fullTimes!, 1)).toBe(0.65);
    expect(findMarkIndexAtTime(fullTimes!, 0.7)).toBe(4);
    expect(findMarkIndexAtTime(fullTimes!, 1.5)).toBe(6);
  });

  it('keeps live BackendTTS playback highlight on "眠" at 0.6s until remaining boundaries arrive', async () => {
    vi.useFakeTimers();
    installTestAudio();

    class LiveSourceBuffer extends EventTarget {
      mode: AppendMode = 'segments';
      updating = false;
      ranges: Array<[number, number]> = [];
      get buffered(): TimeRanges {
        return {
          length: this.ranges.length,
          start: (i: number) => this.ranges[i][0],
          end: (i: number) => this.ranges[i][1],
        };
      }
      appendBuffer(): void {
        this.ranges = [[0, 12]];
        this.updating = true;
        queueMicrotask(() => {
          this.updating = false;
          this.dispatchEvent(new Event('updateend'));
        });
      }
      remove(): void {}
    }

    class LiveMediaSource extends EventTarget {
      static isTypeSupported = (mime: string) => mime === 'audio/mpeg';
      readyState: ReadyState = 'closed';
      constructor() {
        super();
        queueMicrotask(() => {
          this.readyState = 'open';
          this.dispatchEvent(new Event('sourceopen'));
        });
      }
      addSourceBuffer(): SourceBuffer {
        return new LiveSourceBuffer() as unknown as SourceBuffer;
      }
      endOfStream(): void {
        this.readyState = 'ended';
      }
    }

    vi.stubGlobal('MediaSource', LiveMediaSource);
    const key = 'b'.repeat(64);
    let boundsPoll = 0;
    let finishAudioStream!: () => void;

    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (String(url).startsWith('/api/tts/boundaries')) {
        boundsPoll += 1;
        if (boundsPoll === 1) {
          return new Response(JSON.stringify({
            w: [
              { o: 0, d: 300, t: '春' },
              { o: 300, d: 300, t: '眠' },
            ],
          }), {
            status: 200,
            headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
          });
        }
        return new Response(JSON.stringify({
          w: [
            { o: 0, d: 300, t: '春' },
            { o: 300, d: 300, t: '眠' },
            { o: 600, d: 300, t: '不' },
            { o: 900, d: 300, t: '觉' },
            { o: 1200, d: 300, t: '晓' },
          ],
        }), {
          status: 200,
          headers: {
            'Content-Type': 'application/json',
            'Cache-Control': 'private, max-age=604800, immutable',
          },
        });
      }
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([0xff, 0xfb, 0x90, 0x00]));
          finishAudioStream = () => {
            try { controller.close(); } catch { /* closed */ }
          };
        },
      });
      return new Response(stream, {
        status: 200,
        headers: {
          'Content-Type': 'audio/mpeg',
          'X-TTS-Key': key,
          'X-TTS-Boundaries': '1',
        },
      });
    }));

    const marks: TTSMark[] = [
      { name: '0', text: '春', sentenceIndex: 0 },
      { name: '1', text: '眠', sentenceIndex: 0 },
      { name: '2', text: '不', sentenceIndex: 0 },
      { name: '3', text: '觉', sentenceIndex: 0 },
      { name: '4', text: '晓', sentenceIndex: 0 },
    ];

    const player = new BackendTTS();
    const observedMarks: Array<{ text: string; index: number }> = [];
    player.onMarkChangeCallback((mark, index) => {
      observedMarks.push({ text: mark.text, index });
    });

    try {
      await player.speak('<speak>春眠不觉晓</speak>', marks, true, false, 12);
      await vi.advanceTimersByTimeAsync(0);
      await flushMediaEvents();
      expect(boundsPoll).toBe(1);

      const audio = TestAudio.instances.at(-1)!;
      audio.tick(0.6);
      expect(observedMarks.at(-1)).toEqual({ text: '眠', index: 1 });

      // Next live poll delivers full boundaries -> highlight advances immediately at 0.6s to "不" (index 2).
      await vi.advanceTimersByTimeAsync(450);
      await flushMediaEvents();
      expect(boundsPoll).toBe(2);
      expect(observedMarks.at(-1)).toEqual({ text: '不', index: 2 });

      audio.tick(0.95);
      expect(observedMarks.at(-1)).toEqual({ text: '觉', index: 3 });

      audio.tick(1.25);
      expect(observedMarks.at(-1)).toEqual({ text: '晓', index: 4 });

      finishAudioStream();
      await vi.advanceTimersByTimeAsync(50);
    } finally {
      player.stop();
      vi.useRealTimers();
    }
  });

  beforeEach(() => {
    localStorage.clear();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
});
