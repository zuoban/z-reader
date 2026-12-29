import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { toast } from '@/lib/toast';
import { api, ApiError } from '@/lib/api';
import { reportClientMetric } from '@/lib/client-metrics';
import { copyPath, getOfflineBook, hasOfflineSection, readOfflinePart } from '@/lib/offline-books';
import { isAbortLikeError } from '@/lib/config';
import { LRUCache } from '@/lib/tts/audio-cache';
import {
  parseReaderLocator,
  type ParsedPagedLocator,
} from '@/lib/reader-locator';
import { clamp } from '@/lib/reader-page';
import { t } from '@/locales';
import type { ReaderTheme } from '@/hooks/useReaderTheme';
import type { ReaderBindTarget } from '@/hooks/useReaderControls';
import type {
  BookManifest,
  ReaderViewHandle,
  RenderedPDFPageText,
  RenderedSection,
  TOCItem,
  TTSSentence,
  TTSSentenceSource,
} from '@/lib/types';
import type { PagedPDFStage } from './reader/pagedStage';
import type { ReflowReaderStage, ReflowSectionMountOptions } from './reader/reflowStage';
import { MAX_BOOK_SEARCH_RESULTS } from './reader/search-constants';
import {
  computeLocatorFromDomRange,
  hasAllowedTTSAncestors,
  iterateSectionTTSSentences,
  resolveDomRangeFromLocator,
} from './reader/ttsSentences';
import type {
  BookSearchCallbacks,
  BookSearchExcerpt,
  BookSearchOutcome,
  BookSearchResultItem,
  ReaderZoomImage,
} from './reader/types';

export {
  MAX_BOOK_SEARCH_RESULTS,
  type BookSearchCallbacks,
  type BookSearchExcerpt,
  type BookSearchOutcome,
  type BookSearchResultItem,
};

const MAX_CACHED_SECTIONS = 8;
const MAX_CACHED_PDF_TEXTS = 12;

export interface UseServerReaderOptions {
  bookId: string;
  containerRef: RefObject<HTMLDivElement | null>;
  viewRef: RefObject<ReaderViewHandle | null>;
  isAuthenticated: boolean;
  offline?: boolean;
  progressLoading: boolean;
  emptyProgressConfirmed?: boolean;
  progress: {
    cfi?: string;
    percentage: number;
    updated_at?: string;
    remote?: boolean;
  } | null;
  theme: ReaderTheme;
  getStylesheet: () => string;
  updateProgress: (cfi: string, percentage: number) => void;
  bindReaderDocument: (target: ReaderBindTarget) => (() => void) | undefined;
  onImageOpen?: (image: ReaderZoomImage) => void;
  onInternalJump?: (origin: { cfi: string; percentage: number; chapter: string }) => void;
}

function findChapterForSection(
  manifest: BookManifest,
  sectionIndex: number,
  currentBlockIndex?: number,
  anchors?: Record<string, number>,
): { label: string; href: string } {
  const best: {
    before: TOCItem | null;
    inSection: TOCItem | null;
    anchorBlock: number;
  } = {
    before: null,
    inSection: null,
    anchorBlock: -1,
  };

  const walk = (items: TOCItem[]) => {
    for (const item of items) {
      if (typeof item.section === 'number') {
        if (item.section < sectionIndex) {
          best.before = item;
        } else if (item.section === sectionIndex) {
          if (currentBlockIndex === undefined) {
            if (!best.inSection) {
              best.inSection = item;
            }
          } else {
            const block = item.anchor ? (anchors?.[item.anchor] ?? 0) : 0;
            if (!best.inSection) {
              best.inSection = item;
              best.anchorBlock = block;
            } else if (
              block <= currentBlockIndex &&
              (best.anchorBlock > currentBlockIndex || block >= best.anchorBlock)
            ) {
              best.inSection = item;
              best.anchorBlock = block;
            }
          }
        }
      }
      if (item.subitems?.length) walk(item.subitems);
    }
  };
  walk(manifest.toc ?? []);
  const found = best.inSection ?? best.before;
  if (found) {
    return { label: found.label, href: found.href };
  }
  const sec = manifest.sections[sectionIndex];
  return {
    label: sec?.label || manifest.title || '',
    href: '',
  };
}

function findSectionForFraction(
  manifest: BookManifest,
  fraction: number,
): { index: number; intraFraction: number } {
  const clamped = clamp(fraction, 0, 1);
  const sections = manifest.sections;
  if (sections.length === 0) return { index: 0, intraFraction: 0 };
  for (let i = 0; i < sections.length; i += 1) {
    const sec = sections[i];
    if (clamped <= sec.end_frac || i === sections.length - 1) {
      const span = sec.end_frac - sec.start_frac;
      const intra = span > 0 ? clamp((clamped - sec.start_frac) / span, 0, 1) : 0;
      return { index: i, intraFraction: intra };
    }
  }
  return { index: sections.length - 1, intraFraction: 1 };
}

function reflowStart(manifest: BookManifest, cfi: string | undefined, percentage: number) {
  const parsed = parseReaderLocator(cfi);
  if (parsed && parsed.kind !== 'paged' && parsed.section < manifest.sections.length) {
    const index = parsed.section;
    if (parsed.kind === 'reflow') return { index, opts: { locator: parsed } };
    const section = manifest.sections[index];
    const span = section.end_frac - section.start_frac;
    const intraFraction = span > 0 && percentage > 0
      ? clamp((percentage / 100 - section.start_frac) / span, 0, 1) : 0;
    return { index, opts: { intraFraction } };
  }
  const { index, intraFraction } = findSectionForFraction(manifest, percentage / 100);
  return { index, opts: { intraFraction } };
}

let inertHTMLDoc: Document | null = null;
function getInertHTMLDocument(): Document {
  if (!inertHTMLDoc && typeof document !== 'undefined' && document.implementation?.createHTMLDocument) {
    inertHTMLDoc = document.implementation.createHTMLDocument('');
  }
  return inertHTMLDoc ?? document;
}

function parseDetachedSectionHTML(html: string): HTMLDivElement {
  const div = getInertHTMLDocument().createElement('div');
  div.innerHTML = html;
  return div;
}

function toAbortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error && isAbortLikeError(signal.reason)) {
    return signal.reason;
  }
  return new DOMException(t('请求已取消'), 'AbortError');
}

function raceSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(toAbortError(signal));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(toAbortError(signal));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

export function useServerReader({
  bookId,
  containerRef,
  viewRef,
  isAuthenticated,
  offline = false,
  progressLoading,
  emptyProgressConfirmed,
  progress,
  theme,
  getStylesheet,
  updateProgress,
  bindReaderDocument,
  onImageOpen,
  onInternalJump,
}: UseServerReaderOptions) {
  const [toc, setToc] = useState<TOCItem[]>([]);
  const [bookTitle, setBookTitle] = useState('');
  const [bookAuthor, setBookAuthor] = useState('');
  const [renderMode, setRenderMode] = useState<'reflow' | 'paged' | null>(null);
  const [pdfTextMode, setPdfTextMode] = useState(false);
  const [isComic, setIsComic] = useState(false);
  const [dir, setDir] = useState<'ltr' | 'rtl' | undefined>(undefined);
  const [percentage, setPercentage] = useState(progress?.percentage || 0);
  const [currentCFI, setCurrentCFI] = useState(progress?.cfi || '');
  const [currentChapter, setCurrentChapter] = useState('');
  const [currentChapterHref, setCurrentChapterHref] = useState('');
  const [currentPageLabel, setCurrentPageLabel] = useState('');
  const [failure, setFailure] = useState<{ message: string; canRetry: boolean } | null>(null);
  const [loading, setLoading] = useState(true);
  const [readerReady, setReaderReady] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [loadingMsg, setLoadingMsg] = useState(t('准备阅读环境…'));
  const [loadingDetail, setLoadingDetail] = useState(t('正在按需加载目录与当前章节'));

  const controllerRef = useRef<AbortController | null>(null);
  const manifestRef = useRef<BookManifest | null>(null);
  const reflowStageRef = useRef<ReflowReaderStage | null>(null);
  const pagedStageRef = useRef<PagedPDFStage | null>(null);
  const sectionCacheRef = useRef(new LRUCache<RenderedSection, number>(MAX_CACHED_SECTIONS));
  const sectionInFlightRef = useRef<Map<number, Promise<RenderedSection>>>(new Map());
  const pdfTextCacheRef = useRef(new LRUCache<RenderedPDFPageText, number>(MAX_CACHED_PDF_TEXTS));
  const pdfTextInFlightRef = useRef(new Map<number, Promise<RenderedPDFPageText | null>>());
  const navGenerationRef = useRef(0);
  const mountEpochRef = useRef(0);

  const progressRef = useRef(progress);
  const offlineRef = useRef(offline);
  useEffect(() => { offlineRef.current = offline; }, [offline]);
  const localCopy = useCallback(() => {
    if (!offlineRef.current && navigator.onLine !== false) return;
    const book = getOfflineBook(bookId);
    const manifest = manifestRef.current;
    if (book && (!manifest || manifest.content_hash === book.hash)) return book;
  }, [bookId]);
  const progressLoadingRef = useRef(progressLoading);
  const progressWaitersRef = useRef<Set<() => void>>(new Set());
  const themeRef = useRef(theme);
  const getStylesheetRef = useRef(getStylesheet);
  const updateProgressRef = useRef(updateProgress);
  const bindReaderDocumentRef = useRef(bindReaderDocument);
  const onImageOpenRef = useRef(onImageOpen);
  const onInternalJumpRef = useRef(onInternalJump);
  const appliedRemoteProgressRef = useRef<string | null>(null);
  const restoringRef = useRef<AbortController | null>(null);
  const navigatedRef = useRef(false);
  const firstPositionRef = useRef<{ cfi: string; percentage: number } | null>(null);

  const beginNavigation = useCallback(() => {
    navigatedRef.current = true;
    restoringRef.current?.abort();
    restoringRef.current = null;
  }, []);

  useEffect(() => {
    if (currentCFI || !progress?.cfi) return;
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      setCurrentCFI(progress.cfi || '');
      setPercentage(progress.percentage);
    });
    return () => {
      cancelled = true;
    };
  }, [bookId, progress, currentCFI]);

  useEffect(() => {
    progressRef.current = progress;
    progressLoadingRef.current = progressLoading;
    if (!progressLoading && progressWaitersRef.current.size > 0) {
      const waiters = Array.from(progressWaitersRef.current);
      progressWaitersRef.current.clear();
      for (const resolve of waiters) resolve();
    }
    themeRef.current = theme;
    getStylesheetRef.current = getStylesheet;
    updateProgressRef.current = updateProgress;
    bindReaderDocumentRef.current = bindReaderDocument;
    onImageOpenRef.current = onImageOpen;
    onInternalJumpRef.current = onInternalJump;
  }, [
    bindReaderDocument,
    getStylesheet,
    onImageOpen,
    onInternalJump,
    progress,
    progressLoading,
    theme,
    updateProgress,
  ]);

  const cleanupReader = useCallback(() => {
    controllerRef.current?.abort();
    controllerRef.current = null;
    restoringRef.current?.abort();
    restoringRef.current = null;
    navigatedRef.current = false;
    firstPositionRef.current = null;
    navGenerationRef.current += 1;
    mountEpochRef.current += 1;

    reflowStageRef.current?.destroy();
    reflowStageRef.current = null;
    pagedStageRef.current?.destroy();
    pagedStageRef.current = null;

    manifestRef.current = null;
    viewRef.current = null;
    sectionCacheRef.current.clear();
    sectionInFlightRef.current.clear();
    pdfTextCacheRef.current.clear();
    pdfTextInFlightRef.current.clear();
  }, [viewRef]);

  const fetchSection = useCallback(
    async (index: number, signal?: AbortSignal): Promise<RenderedSection> => {
      if (signal?.aborted) {
        throw toAbortError(signal);
      }
      const cached = sectionCacheRef.current.get(index);
      if (cached) return cached;

      const inFlight = sectionInFlightRef.current.get(index);
      if (inFlight) return raceSignal(inFlight, signal);

      const epoch = mountEpochRef.current;
      const sharedSignal = controllerRef.current?.signal ?? signal;
      const copy = localCopy();
      if (copy && !hasOfflineSection(copy, index)) throw new Error(t('此章节未保存到本机'));
      const pending = (copy
        ? readOfflinePart<RenderedSection>(copy, `sections/${index}`, sharedSignal)
        : api.getBookSection(bookId, index, sharedSignal, manifestRef.current?.content_hash))
        .then((section) => {
          if (epoch === mountEpochRef.current) {
            sectionCacheRef.current.set(index, section);
          }
          return section;
        })
        .finally(() => {
          if (sectionInFlightRef.current.get(index) === pending) {
            sectionInFlightRef.current.delete(index);
          }
        });
      sectionInFlightRef.current.set(index, pending);
      return raceSignal(pending, signal);
    },
    [bookId, localCopy],
  );

  const prefetchAdjacentSections = useCallback(
    (currentIndex: number, totalSections: number) => {
      const targets = [currentIndex + 1, currentIndex - 1].filter(
        (idx) => idx >= 0 && idx < totalSections && !sectionCacheRef.current.has(idx),
      );
      for (const idx of targets) {
        void fetchSection(idx, controllerRef.current?.signal).catch(() => {});
      }
    },
    [fetchSection],
  );

  const fetchPDFPageText = useCallback(
    async (pageIndex: number, signal?: AbortSignal): Promise<RenderedPDFPageText | null> => {
      const cached = pdfTextCacheRef.current.get(pageIndex);
      if (cached) return cached;
      const inFlight = pdfTextInFlightRef.current.get(pageIndex);
      if (inFlight) return raceSignal(inFlight, signal);
      const epoch = mountEpochRef.current;
      const copy = localCopy();
      const request = (copy
        ? readOfflinePart<RenderedPDFPageText>(copy, `pages/${pageIndex}`, controllerRef.current?.signal)
        : api.getBookPDFPageText(bookId, pageIndex, controllerRef.current?.signal))
        .then((text) => {
          if (epoch === mountEpochRef.current) {
            pdfTextCacheRef.current.set(pageIndex, text);
          }
          return text;
        })
        .catch(() => null)
        .finally(() => {
          if (pdfTextInFlightRef.current.get(pageIndex) === request) {
            pdfTextInFlightRef.current.delete(pageIndex);
          }
        });
      pdfTextInFlightRef.current.set(pageIndex, request);
      return raceSignal(request, signal);
    },
    [bookId, localCopy],
  );

  const navigateReflowSection = useCallback(
    async (
      sectionIndex: number,
      opts: ReflowSectionMountOptions = {},
      signal?: AbortSignal,
    ): Promise<void> => {
      const manifest = manifestRef.current;
      const stage = reflowStageRef.current;
      if (!manifest || !stage || manifest.sections.length === 0) {
        if (signal) throw new Error(t('阅读器尚未就绪'));
        return;
      }
      signal?.throwIfAborted();

      const clamped = clamp(sectionIndex, 0, manifest.sections.length - 1);
      const navGen = ++navGenerationRef.current;
      // Pass caller signal while fetchSection isolates shared request cancellation.
      const section = await fetchSection(clamped, signal);
      if (navGen !== navGenerationRef.current || signal?.aborted || reflowStageRef.current !== stage) {
        if (signal) throw new DOMException(t('跳转已取消'), 'AbortError');
        return;
      }
      if (signal && opts.locator && opts.highlight) {
        const detached = parseDetachedSectionHTML(section.html || '');
        if (!resolveDomRangeFromLocator(detached, opts.locator)) {
          throw new Error(t('找不到匹配位置'));
        }
      }
      stage.setSection(section, opts);
      prefetchAdjacentSections(clamped, manifest.sections.length);
    },
    [fetchSection, prefetchAdjacentSections],
  );

  const buildReaderHandle = useCallback(
    (manifest: BookManifest): ReaderViewHandle => {
      const goTo = async (target: string | number, signal?: AbortSignal): Promise<void> => {
        signal?.throwIfAborted();
        if (viewRef.current !== handle) {
          if (signal) throw new Error(t('阅读器尚未就绪'));
          return;
        }
        if (signal !== restoringRef.current?.signal || !signal) beginNavigation();
        if (typeof target === 'number') {
          if (manifest.mode === 'paged') {
            pagedStageRef.current?.goToPage(target);
          } else {
            await navigateReflowSection(target, {}, signal);
          }
          return;
        }

        const parsed = parseReaderLocator(target);
        if (!parsed || (manifest.mode === 'paged' ? parsed.kind === 'reflow' : parsed.kind === 'paged')) {
          if (signal) throw new Error(t('无法识别目标位置'));
          return;
        }

        if (manifest.mode === 'paged' && parsed.kind !== 'reflow') {
          const stage = pagedStageRef.current;
          const page = parsed.kind === 'paged' ? parsed.page : parsed.section;
          const highlight = parsed.kind === 'paged' && parsed.block !== undefined ? parsed : null;
          if (signal) {
            if (!stage || (parsed.kind === 'paged' && page >= stage.totalPages)) {
              throw new Error(t('找不到目标页面'));
            }
            await stage.goToReadyPage(page, highlight, signal, true);
          } else {
            stage?.goToPage(page, highlight);
          }
          return;
        }

        if (parsed.kind === 'reflow') {
          const isRange = parsed.endOffset !== undefined;
          if (signal && parsed.section >= manifest.sections.length) {
            throw new Error(t('找不到目标章节'));
          }
          const stage = reflowStageRef.current;
          if (stage && stage.sectionIndex === parsed.section) {
            const range = stage.resolveLocator(parsed);
            if (range) {
              navGenerationRef.current += 1;
              stage.scrollToAnchor(range, isRange, !signal);
              return;
            }
          }
          await navigateReflowSection(parsed.section, {
            locator: parsed,
            highlight: isRange,
          }, signal);
          return;
        }

        if (parsed.kind === 'legacy-cfi') {
          await navigateReflowSection(parsed.section, {}, signal);
        }
      };

      const goToFraction = async (fraction: number): Promise<void> => {
        beginNavigation();
        const clamped = clamp(fraction, 0, 1);
        if (manifest.mode === 'paged') {
          const pageIdx = clamp(
            Math.round(clamped * Math.max(0, manifest.sections.length - 1)),
            0,
            Math.max(0, manifest.sections.length - 1),
          );
          const signal = controllerRef.current?.signal;
          if (signal) await pagedStageRef.current?.goToReadyPage(pageIdx, null, signal);
          return;
        }
        const { index, intraFraction } = findSectionForFraction(manifest, clamped);
        await navigateReflowSection(index, { intraFraction });
      };

      const prev = async (): Promise<void> => {
        beginNavigation();
        if (manifest.mode === 'paged') {
          pagedStageRef.current?.prev();
        } else {
          reflowStageRef.current?.prev();
        }
      };

      const next = async (): Promise<void> => {
        beginNavigation();
        if (manifest.mode === 'paged') {
          pagedStageRef.current?.next();
        } else {
          reflowStageRef.current?.next();
        }
      };

      const parseDetachedSection = parseDetachedSectionHTML;

      const getTTSSentences = (startCFI?: string): TTSSentenceSource => {
        const parsed = parseReaderLocator(startCFI);
        const startSection =
          parsed?.kind === 'reflow' || parsed?.kind === 'legacy-cfi'
            ? clamp(parsed.section, 0, Math.max(0, manifest.sections.length - 1))
            : reflowStageRef.current?.sectionIndex ?? 0;

        return {
          [Symbol.asyncIterator]() {
            let index = startSection;
            let sentences: IterableIterator<TTSSentence> | undefined;
            let closed = false;
            const end = { done: true as const, value: undefined };
            const openSection = (root: ParentNode) =>
              iterateSectionTTSSentences(index, root, parsed?.kind === 'reflow' ? parsed : null);
            const nextAvailable = (): IteratorResult<TTSSentence> | undefined => {
              while (!closed && index < manifest.sections.length) {
                if (!manifest.sections[index].linear) {
                  index += 1;
                  continue;
                }
                if (!sentences) {
                  const stage = reflowStageRef.current;
                  const cached = sectionCacheRef.current.get(index);
                  // Keep a detached snapshot for playback while the visible reader moves.
                  if (cached) {
                    sentences = openSection(parseDetachedSection(cached.html));
                  } else if (stage?.sectionIndex === index) {
                    sentences = openSection(stage.chapterBody.cloneNode(true) as HTMLElement);
                  } else {
                    return undefined;
                  }
                }
                const sentence = sentences.next();
                if (!sentence.done) return sentence;
                sentences = undefined;
                index += 1;
              }
              return end;
            };
            return {
              nextAvailable,
              async next(): Promise<IteratorResult<TTSSentence>> {
                while (!closed) {
                  const sentence = nextAvailable();
                  if (sentence) return sentence;
                  // Keep the cursor on this section if loading it fails.
                  const section = await fetchSection(index, controllerRef.current?.signal);
                  if (!closed) sentences = openSection(parseDetachedSection(section.html));
                }
                return end;
              },
              async return(): Promise<IteratorResult<TTSSentence>> {
                closed = true;
                sentences = undefined;
                return end;
              },
            };
          },
        };
      };

      const getTTSPreviousCFI = async (cfi: string): Promise<string | null> => {
        if (manifest.mode !== 'reflow') return null;
        const parsed = parseReaderLocator(cfi);
        if (parsed?.kind !== 'reflow') return null;

        const clampedStart = clamp(parsed.section, 0, Math.max(0, manifest.sections.length - 1));
        for (let idx = clampedStart; idx >= 0; idx -= 1) {
          const secMeta = manifest.sections[idx];
          if (secMeta && !secMeta.linear) continue;
          const liveStage = reflowStageRef.current;
          const root =
            liveStage && liveStage.sectionIndex === idx
              ? liveStage.chapterBody
              : parseDetachedSection((await fetchSection(idx, controllerRef.current?.signal)).html);
          let target = parsed;
          if (idx === parsed.section && !parsed.sourceOffsets && parsed.offset) {
            const range = resolveDomRangeFromLocator(root, parsed);
            const converted = range && parseReaderLocator(computeLocatorFromDomRange(idx, root, range));
            if (converted?.kind === 'reflow') target = converted;
          }
          const targetBlock = target.block ?? 0;
          const targetOffset = target.offset ?? 0;
          // Fast path for previous chapters: scan blocks in reverse and segment only
          // the trailing block that yields a sentence instead of the entire chapter.
          if (idx < parsed.section) {
            const blocks = root.querySelectorAll('[data-zr-block]');
            for (let b = blocks.length - 1; b >= 0; b -= 1) {
              if (!hasAllowedTTSAncestors(blocks[b], root)) continue;
              let last: string | null = null;
              const holder = document.createDocumentFragment();
              holder.appendChild(blocks[b].cloneNode(true));
              for (const sentence of iterateSectionTTSSentences(idx, holder, null, { locatorsOnly: true })) {
                last = sentence.cfi;
              }
              if (last) return last;
            }
            continue;
          }
          let previous: string | null = null;
          for (const sentence of iterateSectionTTSSentences(idx, root, null, { locatorsOnly: true })) {
            const sParsed = parseReaderLocator(sentence.cfi);
            if (sParsed?.kind !== 'reflow') continue;
            const sBlk = sParsed.block ?? 0;
            const sOff = sParsed.offset ?? 0;
            if (sBlk > targetBlock || (sBlk === targetBlock && sOff >= targetOffset)) break;
            previous = sentence.cfi;
          }
          if (previous) return previous;
        }
        return null;
      };

      const resolveCFI = (cfi: string) => {
        const parsed = parseReaderLocator(cfi);
        const index =
          parsed?.kind === 'reflow'
            ? parsed.section
            : parsed?.kind === 'paged'
              ? parsed.page
              : parsed?.kind === 'legacy-cfi'
                ? parsed.section
                : 0;
        return {
          index,
          anchor: (doc: Document, root?: ParentNode): Range | null => {
            if (parsed?.kind !== 'reflow') return null;
            const stage = reflowStageRef.current;
            if (stage && (!root || root === stage.chapterBody)) return stage.resolveLocator(parsed);
            return resolveDomRangeFromLocator(root ?? doc, parsed);
          },
        };
      };

      const handle: ReaderViewHandle = {
        mode: manifest.mode,
        book: {
          metadata: {
            title: manifest.title,
            author: manifest.author,
          },
          toc: manifest.toc,
        },
        renderer: {
          scrollToAnchor: (range: Range, highlight?: boolean) => {
            beginNavigation();
            reflowStageRef.current?.scrollToAnchor(range, highlight ? 'tts' : false, true);
          },
          clearHighlight: () => {
            reflowStageRef.current?.clearHighlight();
            pagedStageRef.current?.clearHighlight();
          },
          next,
          prev,
          getContents: () => {
            const stage = reflowStageRef.current;
            if (!stage) return [];
            return [{ doc: document, root: stage.chapterBody, index: stage.sectionIndex }];
          },
          get page() {
            return reflowStageRef.current?.currentPage ?? (pagedStageRef.current?.pageIndex ?? 0) + 1;
          },
          get pages() {
            return reflowStageRef.current?.pageCount ?? pagedStageRef.current?.totalPages ?? 1;
          },
        },
        lastLocation: undefined,
        getTTSSentences: manifest.mode === 'reflow' ? getTTSSentences : undefined,
        getTTSPreviousCFI: manifest.mode === 'reflow' ? getTTSPreviousCFI : undefined,
        resolveCFI,
        goTo,
        goToFraction,
        prev,
        next,
        close: cleanupReader,
        getBookmarkExcerpt: () =>
          reflowStageRef.current?.getBookmarkExcerpt() ??
          pagedStageRef.current?.getBookmarkExcerpt() ??
          '',
      };

      return handle;
    },
    [beginNavigation, cleanupReader, fetchSection, navigateReflowSection, viewRef],
  );

  const initReader = useCallback(
    async (signal: AbortSignal) => {
      if (!containerRef.current || signal.aborted) return;

      try {
        setLoadingMsg(t('获取书籍目录…'));
        setLoadingDetail(t('服务端按需解析章节结构，无需下载整本书'));

        const startedAt = performance.now();
        const copy = localCopy();
        const manifest = copy ? await readOfflinePart<BookManifest>(copy, 'manifest', signal)
          : await api.getBookManifest(bookId, signal);
        if (signal.aborted || !containerRef.current) return;

        manifestRef.current = manifest;
        setRenderMode(manifest.mode);
        setIsComic(manifest.format === 'cbz');
        setDir(manifest.dir);
        setToc(manifest.toc ?? []);
        setBookTitle(manifest.title || '');
        setBookAuthor(manifest.author || '');

        const stagePromise = manifest.mode === 'paged'
          ? import('./reader/pagedStage')
          : import('./reader/reflowStage');
        void stagePromise.catch(() => {});

        // The progress GET starts alongside the manifest. Count both against the same wait.
        const remaining = 400 - (performance.now() - startedAt);
        if (progressLoadingRef.current && remaining > 0) {
          setLoadingDetail(t('同步阅读进度（最多约 0.4 秒）'));
          const { promise, resolve } = Promise.withResolvers<void>();
          // Give fast progress responses a chance to select the actual chapter first.
          const fallback = !copy && !offlineRef.current && navigator.onLine !== false &&
            manifest.mode === 'reflow' && manifest.sections.length > 0
            ? window.setTimeout(() => {
                void fetchSection(0, signal).catch(() => {});
              }, Math.max(0, remaining - 350))
            : undefined;
          const finish = () => {
            window.clearTimeout(fallback);
            window.clearTimeout(timer);
            signal.removeEventListener('abort', finish);
            progressWaitersRef.current.delete(finish);
            resolve();
          };
          const timer = window.setTimeout(finish, remaining);
          progressWaitersRef.current.add(finish);
          signal.addEventListener('abort', finish, { once: true });
          await promise;
        }
        if (signal.aborted || !containerRef.current) return;

        const savedProgress = progressRef.current;
        appliedRemoteProgressRef.current = savedProgress?.updated_at ?? null;

        const handle = buildReaderHandle(manifest);
        const savedParsed = parseReaderLocator(savedProgress?.cfi);
        const savedPct = savedProgress?.percentage ?? 0;
        // The stage also reports mount, image loads and relayout. None is a page turn.
        let position: { cfi: string; percentage: number; chapter: string } | undefined;
        const reportPosition = (cfi: string, percentage: number, chapter: string) => {
          if (signal.aborted) return;
          position = { cfi, percentage, chapter };
          if (navigatedRef.current) {
            firstPositionRef.current = null;
            updateProgressRef.current(cfi, percentage);
          } else {
            firstPositionRef.current = position;
          }
        };

        if (manifest.mode === 'paged') {
          setLoadingMsg(t('渲染当前页面…'));
          setLoadingDetail(manifest.format === 'cbz' ? t('加载漫画原图') : t('服务端按页生成高清图像与文本层'));

          const { PagedPDFStage: PagedStage } = (await stagePromise) as typeof import('./reader/pagedStage');
          if (signal.aborted || !containerRef.current) return;

          const stage = new PagedStage(containerRef.current, {
            bookId,
            manifest,
            theme: themeRef.current,
            bindReaderDocument: (target) => bindReaderDocumentRef.current(target),
            fetchPageText: fetchPDFPageText,
            pageImageUrl: (page, width) => {
              const local = localCopy();
              return local ? copyPath(local.token, `media/pages/${page}`)
                : api.getBookPageImageUrl(bookId, page, manifest.format, width);
            },
            onRelocate: (detail) => {
              const ch = findChapterForSection(manifest, detail.pageIndex);
              setPercentage(detail.percentage);
              setCurrentCFI(detail.cfi);
              setCurrentChapter(ch.label);
              setCurrentChapterHref(ch.href);
              setCurrentPageLabel(detail.pageLabel);
              handle.lastLocation = {
                cfi: detail.cfi,
                excerpt: detail.excerpt,
                pageItem: { label: detail.pageLabel },
              };
              reportPosition(detail.cfi, detail.percentage, ch.label);
            },
          });
          pagedStageRef.current = stage;
          const textModeBtn = stage.host.querySelector<HTMLButtonElement>('.zr-pdf-text-mode');
          if (textModeBtn) {
            textModeBtn.addEventListener(
              'click',
              () => {
                setPdfTextMode(textModeBtn.getAttribute('aria-pressed') === 'true');
              },
              { signal },
            );
          }

          let initialPage = 0;
          let initialHighlight: ParsedPagedLocator | null = null;
          if (savedParsed?.kind === 'paged') {
            initialPage = savedParsed.page;
            if (savedParsed.block !== undefined) initialHighlight = savedParsed;
          } else if (savedParsed?.kind === 'legacy-cfi') {
            initialPage = clamp(savedParsed.section, 0, Math.max(0, manifest.sections.length - 1));
          } else if (savedPct > 0 && manifest.sections.length > 1) {
            initialPage = clamp(
              Math.round((savedPct / 100) * (manifest.sections.length - 1)),
              0,
              manifest.sections.length - 1,
            );
          }

          if (copy && !hasOfflineSection(copy, initialPage)) {
            initialPage = copy.first;
            initialHighlight = null;
          }
          await stage.goToReadyPage(initialPage, initialHighlight, signal);
          if (signal.aborted || !containerRef.current) return;
          const hostEl = containerRef.current.querySelector('[data-zr-reader]');
          if (hostEl) {
            Object.defineProperty(hostEl, '__zrHandle', { value: handle, configurable: true });
          }
        } else {
          setLoadingMsg(t('加载当前章节…'));
          setLoadingDetail(t('服务端渲染单章 HTML 与排版样式'));

          const target = reflowStart(manifest, savedProgress?.cfi, savedPct);
          const { index: initialSection, opts: mountOpts } = copy && !hasOfflineSection(copy, target.index)
            ? { index: copy.first, opts: {} } : target;
          const [firstSection, { ReflowReaderStage: ReflowStage }] = await Promise.all([
            fetchSection(initialSection, signal),
            stagePromise as Promise<typeof import('./reader/reflowStage')>,
          ]);
          if (signal.aborted || !containerRef.current) return;

          const stage = new ReflowStage(containerRef.current, {
            manifest,
            theme: themeRef.current,
            stylesheet: getStylesheetRef.current(),
            bindReaderDocument: (target) => bindReaderDocumentRef.current(target),
            getOnImageOpen: () => onImageOpenRef.current,
            onInternalLink: (target) => {
              const origin = position;
              void handle.goTo?.(target, signal)?.then(() => {
                if (!signal.aborted && origin && handle.lastLocation?.cfi !== origin.cfi) {
                  onInternalJumpRef.current?.(origin);
                }
              }).catch((navErr) => {
                if (!isAbortLikeError(navErr)) {
                  toast.error(t('章节跳转失败，请重试'));
                }
              });
            },
            onRequestSection: (nextIndex, opts) => {
              beginNavigation();
              void navigateReflowSection(nextIndex, opts).catch((navErr) => {
                if (!isAbortLikeError(navErr)) {
                  toast.error(localCopy() ? t('此章节未保存到本机，请联网阅读') : t('章节加载失败，请重试'));
                }
              });
            },
            onRelocate: (detail) => {
              const stage = reflowStageRef.current;
              const anchors =
                stage && stage.sectionIndex === detail.sectionIndex
                  ? stage.currentAnchors
                  : sectionCacheRef.current.get(detail.sectionIndex)?.anchors;
              const ch = findChapterForSection(
                manifest,
                detail.sectionIndex,
                detail.blockIndex,
                anchors,
              );
              setPercentage(detail.percentage);
              setCurrentCFI(detail.cfi);
              setCurrentChapter(ch.label);
              setCurrentChapterHref(ch.href);
              setCurrentPageLabel(detail.pageLabel);
              handle.lastLocation = {
                cfi: detail.cfi,
                range: detail.range,
                excerpt: detail.excerpt,
                pageItem: { label: detail.pageLabel },
              };
              reportPosition(detail.cfi, detail.percentage, ch.label);
            },
          });
          reflowStageRef.current = stage;
          stage.setSection(firstSection, mountOpts);
          const navGeneration = navGenerationRef.current;
          window.requestAnimationFrame(() => {
            window.requestAnimationFrame(() => {
              if (!signal.aborted && reflowStageRef.current === stage &&
                  navGenerationRef.current === navGeneration) {
                prefetchAdjacentSections(initialSection, manifest.sections.length);
              }
            });
          });
          const hostEl = containerRef.current.querySelector('[data-zr-reader]');
          if (hostEl) {
            Object.defineProperty(hostEl, '__zrHandle', { value: handle, configurable: true });
          }
        }

        if (signal.aborted) return;
        // Native scrolling can move the text without going through the view handle.
        const onScrollInput = (event: Event) => {
          if (themeRef.current.flow !== 'scrolled') return;
          if (event instanceof PointerEvent && event.buttons === 0) return;
          beginNavigation();
        };
        for (const type of ['wheel', 'touchmove', 'pointermove']) {
          containerRef.current.addEventListener(type, onScrollInput, { passive: true, signal });
        }
        viewRef.current = handle;
        setReaderReady(true);
        setLoading(false);
        void reportClientMetric({ reader_open: true });
      } catch (err) {
        if (!signal.aborted) {
          void reportClientMetric({ reader_open: false });
          cleanupReader();
          setReaderReady(false);
          setFailure({
            message: err instanceof Error ? err.message : t('加载书籍失败'),
            canRetry: !(err instanceof ApiError && err.status === 404),
          });
          setLoading(false);
        }
      }
    },
    [
      beginNavigation,
      bookId,
      buildReaderHandle,
      cleanupReader,
      containerRef,
      fetchPDFPageText,
      fetchSection,
      localCopy,
      navigateReflowSection,
      prefetchAdjacentSections,
      viewRef,
    ],
  );

  useEffect(() => {
    if (!readerReady) return;
    reflowStageRef.current?.applyTheme(theme, getStylesheet());
    pagedStageRef.current?.applyTheme(theme);
  }, [getStylesheet, readerReady, theme]);

  useEffect(() => {
    const manifest = manifestRef.current;
    const handle = viewRef.current;
    if (!readerReady || !manifest || !handle || progressLoading) return;
    const parsed = parseReaderLocator(progress?.cfi);
    const legacy = parsed?.kind === 'legacy-cfi' && parsed.section < manifest.sections.length;
    const saveInitialPosition = () => {
      const initial = firstPositionRef.current;
      if (!initial || navigatedRef.current) return;
      firstPositionRef.current = null;
      updateProgressRef.current(initial.cfi, initial.percentage);
    };
    if (!progress?.remote || !progress.updated_at || !progress.cfi ||
        appliedRemoteProgressRef.current === progress.updated_at) {
      if ((!progress && emptyProgressConfirmed) || (legacy && progress?.remote)) {
        queueMicrotask(() => {
          if (viewRef.current === handle && progressRef.current === progress) saveInitialPosition();
        });
      }
      return;
    }
    appliedRemoteProgressRef.current = progress.updated_at;
    // A user jump may already be fetching the target but not yet have relocated.
    if (navigatedRef.current && firstPositionRef.current) return;
    navigatedRef.current = false;
    restoringRef.current?.abort();
    const controller = new AbortController();
    restoringRef.current = controller;
    const { signal } = controller;
    const restore = async () => {
      if (manifest.mode === 'reflow') {
        const { index, opts } = reflowStart(manifest, progress.cfi, progress.percentage);
        await navigateReflowSection(index, opts, signal);
      } else {
        await handle.goTo?.(progress.cfi!, signal);
      }
      if (!signal.aborted && legacy) saveInitialPosition();
    };
    void restore().catch((error) => {
      if (!isAbortLikeError(error)) toast.error(t('无法恢复阅读位置，请重新打开本书'));
    }).finally(() => {
      if (restoringRef.current === controller) restoringRef.current = null;
    });
  }, [emptyProgressConfirmed, navigateReflowSection, progress, progressLoading, readerReady, viewRef]);

  useEffect(() => {
    if (!isAuthenticated || !bookId) return;

    const controller = new AbortController();
    controllerRef.current = controller;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- Reset reader state for new book load.
    setLoading(true);
    setReaderReady(false);
    setRenderMode(null);
    setPdfTextMode(false);
    setFailure(null);
    setLoadingMsg(t('获取书籍目录…'));
    setLoadingDetail(t('服务端按需解析章节结构，无需下载整本书'));

    queueMicrotask(() => {
      if (!controller.signal.aborted) {
        void initReader(controller.signal);
      }
    });

    return () => {
      if (controllerRef.current === controller) {
        cleanupReader();
      }
    };
  }, [bookId, cleanupReader, initReader, isAuthenticated, loadAttempt]);

  const retry = useCallback(() => {
    if (!isAuthenticated || !failure?.canRetry) return;
    setFailure(null);
    setRenderMode(null);
    setPdfTextMode(false);
    setLoading(true);
    setLoadAttempt((attempt) => attempt + 1);
  }, [failure, isAuthenticated]);

  const searchBook = useCallback(
    async (
      query: string,
      callbacks?: BookSearchCallbacks,
      signal?: AbortSignal,
    ): Promise<BookSearchOutcome> => {
      const { searchBookContent } = await import('./reader/search');
      return searchBookContent(bookId, query, callbacks, signal);
    },
    [bookId],
  );

  const clearSearch = useCallback(() => {
    reflowStageRef.current?.clearHighlight();
    pagedStageRef.current?.clearHighlight();
  }, []);

  const goToFraction = useCallback(
    (fraction: number) => {
      if (!Number.isFinite(fraction)) return;
      return viewRef.current?.goToFraction?.(clamp(fraction, 0, 1));
    },
    [viewRef],
  );

  return {
    toc,
    bookTitle,
    bookAuthor,
    renderMode,
    pdfTextMode,
    dir,
    isTtsSupported: renderMode === 'reflow',
    isComic,
    percentage,
    currentCFI,
    currentChapter,
    currentChapterHref,
    currentPageLabel,
    error: failure?.message ?? null,
    loading,
    loadingMsg,
    loadingDetail,
    retry: failure?.canRetry ? retry : undefined,
    cleanupReader,
    searchBook,
    clearSearch,
    goToFraction,
  };
}
