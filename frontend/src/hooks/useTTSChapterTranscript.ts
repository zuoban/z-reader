import { useEffect, useMemo, useRef, useState } from 'react';
import { parseReaderLocator } from '@/lib/reader-locator';
import { isSkippableTTSText } from '@/lib/tts/ssml';
import { estimateSpokenSeconds, speechSpeed } from '@/lib/tts-text';
import type { TTSHighlightMode, TTSMark, TTSState } from '@/lib/tts';
import type { ReaderViewHandle, TTSSentence } from '@/lib/types';

export interface TranscriptSentence {
  index: number;
  sectionIndex: number;
  blockIndex: number;
  cfi: string;
  text: string;
  words: TTSSentence['words'];
  estimatedSecondsAt1x: number;
  cumulativeSecondsAt1x: number;
}

export interface TranscriptParagraph {
  blockIndex: number;
  isHeading?: boolean;
  sentences: TranscriptSentence[];
}

export interface ActiveWordRange {
  start: number;
  end: number;
}

interface ChapterTranscriptData {
  sectionIndex: number;
  sentences: TranscriptSentence[];
  paragraphs: TranscriptParagraph[];
  cfiToIndex: Map<string, number>;
  totalSecondsAt1x: number;
  fallbackCfi?: string;
}

interface UseTTSChapterTranscriptOptions {
  enabled: boolean;
  viewRef: React.RefObject<ReaderViewHandle | null>;
  sectionIndex: number | null;
  currentCFI?: string;
  currentMark: TTSMark | null;
  state: TTSState;
  rate: number;
  highlightMode: TTSHighlightMode;
}

const EMPTY_DATA: ChapterTranscriptData = {
  sectionIndex: -1,
  sentences: [],
  paragraphs: [],
  cfiToIndex: new Map(),
  totalSecondsAt1x: 0,
};

function parseReflowSection(cfi?: string | null): number | null {
  if (!cfi) return null;
  const parsed = parseReaderLocator(cfi);
  return parsed?.kind === 'reflow' ? parsed.section : null;
}

function resolveSentenceIndexByLocator(
  sentences: TranscriptSentence[],
  cfi: string,
  sectionIndex: number,
): number {
  const target = parseReaderLocator(cfi);
  if (target?.kind !== 'reflow' || target.section !== sectionIndex) return -1;
  const targetBlock = target.block ?? 0;
  const targetOffset = target.offset ?? 0;

  let firstAtOrAfter = -1;
  let lastInSameBlock = -1;

  for (let i = 0; i < sentences.length; i += 1) {
    const item = sentences[i];
    if (item.blockIndex < targetBlock) continue;
    if (item.blockIndex > targetBlock) {
      if (firstAtOrAfter === -1) firstAtOrAfter = i;
      break;
    }
    lastInSameBlock = i;
    const parsed = parseReaderLocator(item.cfi);
    if (parsed?.kind === 'reflow') {
      const start = parsed.offset ?? 0;
      const end = parsed.endOffset ?? start + item.text.length;
      if (targetOffset >= start && targetOffset <= end) {
        return i;
      }
      if (firstAtOrAfter === -1 && start >= targetOffset) {
        firstAtOrAfter = i;
      }
    } else if (firstAtOrAfter === -1) {
      firstAtOrAfter = i;
    }
  }

  if (firstAtOrAfter !== -1) return firstAtOrAfter;
  if (lastInSameBlock !== -1) return lastInSameBlock;
  return sentences.length > 0 ? 0 : -1;
}

function resolveActiveWordRange(
  sentence: TranscriptSentence | undefined,
  mark: TTSMark | null,
  state: TTSState,
  highlightMode: TTSHighlightMode,
): ActiveWordRange | null {
  if (!sentence || !mark || state === 'stopped' || highlightMode !== 'word') {
    return null;
  }
  if (mark.cfi) {
    for (const word of sentence.words) {
      if (word.cfi === mark.cfi && word.start !== undefined && word.end !== undefined) {
        return { start: word.start, end: word.end };
      }
    }
    const wordParsed = parseReaderLocator(mark.cfi);
    const sentParsed = parseReaderLocator(sentence.cfi);
    if (
      wordParsed?.kind === 'reflow' &&
      sentParsed?.kind === 'reflow' &&
      wordParsed.section === sentParsed.section &&
      wordParsed.block === sentParsed.block &&
      wordParsed.sourceOffsets &&
      sentParsed.sourceOffsets &&
      wordParsed.offset !== undefined &&
      sentParsed.offset !== undefined
    ) {
      const start = wordParsed.offset - sentParsed.offset;
      const end =
        wordParsed.endOffset !== undefined
          ? wordParsed.endOffset - sentParsed.offset
          : start + mark.text.length;
      if (start >= 0 && end > start && end <= sentence.text.length) {
        return { start, end };
      }
    }
  }
  return null;
}

export function useTTSChapterTranscript({
  enabled,
  viewRef,
  sectionIndex,
  currentCFI,
  currentMark,
  state,
  rate,
  highlightMode,
}: UseTTSChapterTranscriptOptions) {
  const [data, setData] = useState<ChapterTranscriptData>(EMPTY_DATA);
  const [loading, setLoading] = useState(false);
  const extractedRef = useRef<{
    sectionIndex: number;
    root: ParentNode | null;
    childCount: number;
  } | null>(null);

  const markSection = parseReflowSection(currentMark?.sentenceCfi || currentMark?.cfi);
  const cfiSection = parseReflowSection(currentCFI);
  const targetSection = markSection ?? sectionIndex ?? cfiSection;

  useEffect(() => {
    if (!enabled) return;
    const contents = viewRef.current?.renderer?.getContents?.() ?? [];
    const matchedContent =
      (targetSection !== null
        ? contents.find((item) => item.index === targetSection)
        : undefined) ?? contents[0];

    if (!matchedContent?.root) {
      return;
    }

    const activeSection = matchedContent.index;
    const root = matchedContent.root;
    const childCount = root.childNodes.length;
    if (
      extractedRef.current &&
      extractedRef.current.sectionIndex === activeSection &&
      extractedRef.current.root === root &&
      extractedRef.current.childCount === childCount
    ) {
      return;
    }

    let cancelled = false;
    setLoading(true);
    void import('@/hooks/reader/ttsSentences')
      .then(({ iterateSectionTTSSentences }) => {
        if (cancelled) return;
        const sentences: TranscriptSentence[] = [];
        const paragraphs: TranscriptParagraph[] = [];
        const cfiToIndex = new Map<string, number>();
        const headingBlocks = new Set<number>();
        for (const el of root.querySelectorAll('[data-zr-block]')) {
          const idx = Number.parseInt(el.getAttribute('data-zr-block') ?? '', 10);
          if (!Number.isFinite(idx)) continue;
          if (/^H[1-6]$/i.test(el.tagName)) {
            headingBlocks.add(idx);
          }
        }
        let cumulativeSecondsAt1x = 0;

        for (const raw of iterateSectionTTSSentences(activeSection, root, null)) {
          if (isSkippableTTSText(raw.text)) continue;
          const parsed = parseReaderLocator(raw.cfi);
          const blockIndex = parsed?.kind === 'reflow' ? (parsed.block ?? 0) : 0;
          const estimated = Math.max(0.4, estimateSpokenSeconds(raw.text, 0));
          const item: TranscriptSentence = {
            index: sentences.length,
            sectionIndex: activeSection,
            blockIndex,
            cfi: raw.cfi,
            text: raw.text,
            words: raw.words,
            estimatedSecondsAt1x: estimated,
            cumulativeSecondsAt1x,
          };
          cumulativeSecondsAt1x += estimated;
          cfiToIndex.set(item.cfi, item.index);
          sentences.push(item);

          const lastParagraph = paragraphs.at(-1);
          if (lastParagraph && lastParagraph.blockIndex === blockIndex) {
            lastParagraph.sentences.push(item);
          } else {
            paragraphs.push({
              blockIndex,
              isHeading: headingBlocks.has(blockIndex),
              sentences: [item],
            });
          }
        }

        extractedRef.current = { sectionIndex: activeSection, root, childCount };
        setData({
          sectionIndex: activeSection,
          sentences,
          paragraphs,
          cfiToIndex,
          totalSecondsAt1x: cumulativeSecondsAt1x,
          fallbackCfi: viewRef.current?.lastLocation?.cfi,
        });
      })
      .catch(() => {
        if (!cancelled) {
          setData(EMPTY_DATA);
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [currentCFI, enabled, sectionIndex, targetSection, viewRef]);

  const activeIndex = useMemo(() => {
    const { sentences, cfiToIndex, sectionIndex: loadedSection, fallbackCfi } = data;
    if (sentences.length === 0) return -1;

    const candidates = [
      currentMark?.sentenceCfi,
      currentMark?.cfi,
      currentCFI,
      fallbackCfi,
    ].filter((value): value is string => Boolean(value));

    for (const candidate of candidates) {
      const exact = cfiToIndex.get(candidate);
      if (exact !== undefined) return exact;
    }

    for (const candidate of candidates) {
      const resolved = resolveSentenceIndexByLocator(sentences, candidate, loadedSection);
      if (resolved !== -1) return resolved;
    }

    return 0;
  }, [currentCFI, currentMark?.cfi, currentMark?.sentenceCfi, data]);

  const activeSentence = activeIndex >= 0 ? data.sentences[activeIndex] : undefined;

  const activeWordRange = useMemo(
    () => resolveActiveWordRange(activeSentence, currentMark, state, highlightMode),
    [activeSentence, currentMark, highlightMode, state],
  );

  const remainingSeconds = useMemo(() => {
    if (data.sentences.length === 0) return 0;
    const speed = speechSpeed(rate);
    const startSec = activeSentence ? activeSentence.cumulativeSecondsAt1x : 0;
    return Math.max(0, (data.totalSecondsAt1x - startSec) / speed);
  }, [activeSentence, data.sentences.length, data.totalSecondsAt1x, rate]);

  const estimateRemainingFromIndex = useMemo(() => {
    const speed = speechSpeed(rate);
    return (index: number) => {
      const item = data.sentences[index];
      if (!item) return 0;
      return Math.max(0, (data.totalSecondsAt1x - item.cumulativeSecondsAt1x) / speed);
    };
  }, [data.sentences, data.totalSecondsAt1x, rate]);

  return {
    sectionIndex: data.sectionIndex,
    sentences: data.sentences,
    paragraphs: data.paragraphs,
    loading,
    activeIndex,
    activeSentence,
    activeWordRange,
    remainingSeconds,
    estimateRemainingFromIndex,
  };
}
