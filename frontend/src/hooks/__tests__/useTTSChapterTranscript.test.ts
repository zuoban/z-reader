import { renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { useTTSChapterTranscript } from '@/hooks/useTTSChapterTranscript';
import type { ReaderViewHandle } from '@/lib/types';

function createChapterDOM() {
  const root = document.createElement('div');
  root.innerHTML = `
    <h1 data-zr-block="0">第一章 序幕</h1>
    <p data-zr-block="1">第一句话在这里。第二句话也在第一段。</p>
    <p data-zr-block="2">***</p>
    <p data-zr-block="3">第二段的新句子开始了。</p>
  `;
  return root;
}

describe('useTTSChapterTranscript', () => {
  it('extracts non-skippable chapter sentences grouped by paragraph, resolves active word range, and scales remaining time by rate', async () => {
    const root = createChapterDOM();
    const viewRef = {
      current: {
        renderer: {
          getContents: () => [{ doc: document, root, index: 2 }],
        },
        lastLocation: { cfi: 'zr:v1:sec=2&blk=0&off=0' },
      } as unknown as ReaderViewHandle,
    };

    const { result, rerender } = renderHook(
      ({
        rate,
        currentMark,
      }: {
        rate: number;
        currentMark: { name: string; text: string; cfi?: string; sentenceCfi?: string } | null;
      }) =>
        useTTSChapterTranscript({
          enabled: true,
          viewRef,
          sectionIndex: 2,
          currentCFI: 'zr:v1:sec=2&blk=0&off=0',
          currentMark,
          state: currentMark ? 'playing' : 'stopped',
          rate,
          highlightMode: 'word',
        }),
      {
        initialProps: {
          rate: 0,
          currentMark: null as {
            name: string;
            text: string;
            cfi?: string;
            sentenceCfi?: string;
          } | null,
        },
      },
    );

    await waitFor(() => {
      expect(result.current.sentences).toHaveLength(4);
    });

    // Block 2 ("***") is filtered out by isSkippableTTSText; heading block 0 + blocks 1 and 3 remain.
    expect(result.current.paragraphs).toHaveLength(3);
    expect(result.current.paragraphs[0].blockIndex).toBe(0);
    expect(result.current.paragraphs[0].isHeading).toBe(true);
    expect(result.current.paragraphs[1].blockIndex).toBe(1);
    expect(result.current.paragraphs[1].isHeading).toBe(false);
    expect(result.current.paragraphs[1].sentences).toHaveLength(2);
    expect(result.current.paragraphs[2].blockIndex).toBe(3);
    expect(result.current.paragraphs[2].sentences).toHaveLength(1);
    expect(result.current.activeIndex).toBe(0);

    const remainingAt1x = result.current.remainingSeconds;
    expect(remainingAt1x).toBeGreaterThan(0);

    const secondSentence = result.current.sentences[2];
    const firstWord = secondSentence.words[0];

    rerender({
      rate: 100, // 2x speed
      currentMark: {
        name: '1',
        text: firstWord.text,
        cfi: firstWord.cfi,
        sentenceCfi: secondSentence.cfi,
      },
    });

    expect(result.current.activeIndex).toBe(2);
    expect(result.current.activeWordRange).toEqual({
      start: firstWord.start,
      end: firstWord.end,
    });
    expect(result.current.remainingSeconds).toBeLessThan(remainingAt1x);
  });
});
