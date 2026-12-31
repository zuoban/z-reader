import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react';
import { ChevronLeft, ChevronRight, LocateFixed } from 'lucide-react';
import { cn } from '@/lib/utils';
import { t } from '@/locales';
import type {
  ActiveWordRange,
  TranscriptParagraph,
  TranscriptSentence,
} from '@/hooks/useTTSChapterTranscript';

export interface TTSListeningTranscriptProps {
  paragraphs: TranscriptParagraph[];
  activeIndex: number;
  activeWordRange: ActiveWordRange | null;
  isPlaying: boolean;
  isActive: boolean;
  loading?: boolean;
  fontStack: string;
  fontSize?: number;
  lineHeight?: number;
  canPrevChapter: boolean;
  canNextChapter: boolean;
  onSelectSentence: (sentence: TranscriptSentence) => void;
  onPrevChapter?: () => void;
  onNextChapter?: () => void;
  className?: string;
}

function renderSentenceContent(
  text: string,
  wordRange: ActiveWordRange | null,
) {
  if (
    !wordRange ||
    wordRange.start < 0 ||
    wordRange.end <= wordRange.start ||
    wordRange.end > text.length
  ) {
    return text;
  }
  return (
    <>
      {text.slice(0, wordRange.start)}
      <mark className="reader-listen-word">{text.slice(wordRange.start, wordRange.end)}</mark>
      {text.slice(wordRange.end)}
    </>
  );
}

export function TTSListeningTranscript({
  paragraphs,
  activeIndex,
  activeWordRange,
  isPlaying,
  isActive,
  loading = false,
  fontStack,
  fontSize = 17,
  lineHeight = 1.75,
  canPrevChapter,
  canNextChapter,
  onSelectSentence,
  onPrevChapter,
  onNextChapter,
  className,
}: TTSListeningTranscriptProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const sentenceRefs = useRef<Map<number, HTMLButtonElement>>(new Map());
  const programmaticScrollRef = useRef(false);
  const programmaticTimerRef = useRef<number | null>(null);
  const [scrolledAwayFor, setScrolledAwayFor] = useState<TranscriptParagraph[] | null>(null);
  const userScrolledAway = scrolledAwayFor === paragraphs;

  const registerSentenceRef = useCallback(
    (index: number) => (node: HTMLButtonElement | null) => {
      if (node) sentenceRefs.current.set(index, node);
      else sentenceRefs.current.delete(index);
    },
    [],
  );

  const scrollToActive = useCallback((behavior: ScrollBehavior) => {
    const container = scrollRef.current;
    const activeEl = sentenceRefs.current.get(activeIndex);
    if (!container || !activeEl) return;

    const prefersReducedMotion =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const resolvedBehavior: ScrollBehavior = prefersReducedMotion ? 'auto' : behavior;

    programmaticScrollRef.current = true;
    if (programmaticTimerRef.current !== null) {
      window.clearTimeout(programmaticTimerRef.current);
    }

    const containerRect = container.getBoundingClientRect();
    const elRect = activeEl.getBoundingClientRect();
    if (containerRect.height > 0 && typeof container.scrollTo === 'function') {
      const targetTop =
        container.scrollTop +
        (elRect.top - containerRect.top) -
        containerRect.height * 0.36 +
        elRect.height * 0.5;
      container.scrollTo({
        top: Math.max(0, targetTop),
        behavior: resolvedBehavior,
      });
    } else {
      activeEl.scrollIntoView({ block: 'center', behavior: resolvedBehavior });
    }

    programmaticTimerRef.current = window.setTimeout(() => {
      programmaticScrollRef.current = false;
      programmaticTimerRef.current = null;
    }, resolvedBehavior === 'smooth' ? 420 : 80);
  }, [activeIndex]);

  useEffect(() => {
    return () => {
      if (programmaticTimerRef.current !== null) {
        window.clearTimeout(programmaticTimerRef.current);
      }
    };
  }, []);

  // Follow the active sentence whenever it advances unless the user manually scrolled away.
  useEffect(() => {
    if (activeIndex < 0 || userScrolledAway) return;
    scrollToActive('smooth');
  }, [activeIndex, scrollToActive, userScrolledAway]);

  // Auto-position when chapter paragraphs change.
  useEffect(() => {
    const frame = window.requestAnimationFrame(() => {
      scrollToActive('auto');
    });
    return () => window.cancelAnimationFrame(frame);
  }, [paragraphs, scrollToActive]);

  const handleManualScrollIntent = useCallback(() => {
    if (programmaticScrollRef.current) return;
    const container = scrollRef.current;
    const activeEl = sentenceRefs.current.get(activeIndex);
    if (!container || !activeEl) return;
    const containerRect = container.getBoundingClientRect();
    const elRect = activeEl.getBoundingClientRect();
    if (containerRect.height <= 0) return;
    const comfortTop = containerRect.top + containerRect.height * 0.14;
    const comfortBottom = containerRect.bottom - containerRect.height * 0.18;
    const outsideComfort = elRect.bottom < comfortTop || elRect.top > comfortBottom;
    if (outsideComfort) {
      setScrolledAwayFor(paragraphs);
    }
  }, [activeIndex, paragraphs]);

  const handleUserWheelOrTouch = useCallback(() => {
    programmaticScrollRef.current = false;
    if (programmaticTimerRef.current !== null) {
      window.clearTimeout(programmaticTimerRef.current);
      programmaticTimerRef.current = null;
    }
    setScrolledAwayFor(paragraphs);
  }, [paragraphs]);

  const handleLocateCurrent = useCallback(() => {
    setScrolledAwayFor(null);
    scrollToActive('smooth');
  }, [scrollToActive]);

  const hasSentences = paragraphs.length > 0;
  const clampedFontSize = Math.min(22, Math.max(15, fontSize));
  const clampedLineHeight = Math.min(2, Math.max(1.55, lineHeight));
  const transcriptStyle = {
    fontFamily: fontStack,
    '--reader-listen-text-size': `${clampedFontSize}px`,
    '--reader-listen-text-leading': String(clampedLineHeight),
  } as CSSProperties;

  return (
    <div
      className={cn('reader-listen-transcript-shell relative flex min-h-0 flex-1 flex-col', className)}
      aria-label={t('当前章节字幕')}
    >
      <div
        ref={scrollRef}
        onScroll={handleManualScrollIntent}
        onWheel={handleUserWheelOrTouch}
        onTouchMove={handleUserWheelOrTouch}
        className="reader-listen-transcript custom-scrollbar min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-6 sm:px-8 lg:px-10 lg:py-10"
        style={transcriptStyle}
      >
        {!hasSentences ? (
          <div className="flex h-full min-h-48 flex-col items-center justify-center gap-4 text-center">
            <p className="text-sm" style={{ color: 'var(--reader-panel-muted)' }}>
              {loading ? t('加载中…') : t('本章节暂无可朗读的正文')}
            </p>
            {(canPrevChapter || canNextChapter) && (
              <div className="flex items-center gap-2">
                {canPrevChapter && onPrevChapter && (
                  <button
                    type="button"
                    onClick={onPrevChapter}
                    className="reader-panel-secondary px-3 text-xs"
                  >
                    <ChevronLeft className="size-4" aria-hidden="true" />
                    <span>{t('上一章')}</span>
                  </button>
                )}
                {canNextChapter && onNextChapter && (
                  <button
                    type="button"
                    onClick={onNextChapter}
                    className="reader-panel-secondary px-3 text-xs"
                  >
                    <span>{t('下一章')}</span>
                    <ChevronRight className="size-4" aria-hidden="true" />
                  </button>
                )}
              </div>
            )}
          </div>
        ) : (
          <div className="mx-auto max-w-[38rem] space-y-5 pb-24">
            {paragraphs.map((paragraph) => (
              <div
                key={paragraph.blockIndex}
                className={cn('space-y-1', paragraph.isHeading && 'pt-1 pb-2')}
                data-transcript-block={paragraph.blockIndex}
                data-heading={paragraph.isHeading ? 'true' : undefined}
              >
                {paragraph.sentences.map((sentence) => {
                  const isCurrent = sentence.index === activeIndex;
                  const isPast = activeIndex >= 0 && sentence.index < activeIndex;
                  return (
                    <button
                      key={sentence.cfi}
                      ref={registerSentenceRef(sentence.index)}
                      type="button"
                      data-transcript-sentence={sentence.index}
                      data-heading={paragraph.isHeading ? 'true' : undefined}
                      data-active={isCurrent ? 'true' : undefined}
                      data-past={isPast ? 'true' : undefined}
                      data-playing={isCurrent && isPlaying ? 'true' : undefined}
                      aria-current={isCurrent ? 'true' : undefined}
                      onClick={() => {
                        setScrolledAwayFor(null);
                        onSelectSentence(sentence);
                      }}
                      className="reader-listen-sentence"
                    >
                      <span className="block">
                        {renderSentenceContent(
                          sentence.text,
                          isCurrent && isActive ? activeWordRange : null,
                        )}
                      </span>
                    </button>
                  );
                })}
              </div>
            ))}

            {(canPrevChapter || canNextChapter) && (
              <div
                className="flex items-center justify-between gap-3 border-t pt-6 font-sans"
                style={{ borderColor: 'var(--reader-panel-rule)' }}
              >
                <button
                  type="button"
                  disabled={!canPrevChapter || !onPrevChapter}
                  onClick={onPrevChapter}
                  className="reader-panel-secondary min-w-0 px-3 text-xs"
                >
                  <ChevronLeft className="size-4 shrink-0" aria-hidden="true" />
                  <span>{t('上一章')}</span>
                </button>
                <button
                  type="button"
                  disabled={!canNextChapter || !onNextChapter}
                  onClick={onNextChapter}
                  className="reader-panel-secondary min-w-0 px-3 text-xs"
                >
                  <span>{t('下一章')}</span>
                  <ChevronRight className="size-4 shrink-0" aria-hidden="true" />
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      {userScrolledAway && activeIndex >= 0 && hasSentences && (
        <div className="pointer-events-none absolute inset-x-0 bottom-4 z-10 flex justify-center px-4">
          <button
            type="button"
            onClick={handleLocateCurrent}
            className="reader-listen-locate-pill pointer-events-auto"
          >
            <LocateFixed className="size-3.5" aria-hidden="true" />
            <span>{t('回到当前句')}</span>
          </button>
        </div>
      )}
    </div>
  );
}
