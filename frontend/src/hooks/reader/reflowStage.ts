import {
  formatReflowPoint,
  parseReaderLocator,
  type ParsedReflowLocator,
} from '@/lib/reader-locator';
import { clamp, normalizeBookmarkExcerpt } from '@/lib/reader-page';
import { PRESET_STYLES, type ReaderTheme } from '@/hooks/useReaderTheme';
import { READER_CHROME_PRESETS, withOpacity } from '@/lib/reader-ui';
import { t } from '@/locales';
import type { BookManifest, RenderedSection } from '@/lib/types';
import type { ReaderBindTarget } from '@/hooks/useReaderControls';
import { bindImageZoomRoot } from './imageZoom';
import { createPretextPagination } from './pretextPagination';
import { createNativeScrollTables } from './nativeScrollTables';
import { createPretextScrollLayout } from './pretextScrollLayout';
import { scrollReaderViewport } from './scrollPaging';
import { computeLocatorFromDomRange, resolveDomRangeFromLocator } from './ttsSentences';
import type { ReaderZoomImage } from './types';

type CodeBlocksModule = typeof import('./codeBlocks');

let cachedCodeBlocks: CodeBlocksModule | null = null;
let codeBlocksPromise: Promise<CodeBlocksModule> | null = null;

function loadCodeBlocks(): Promise<CodeBlocksModule> {
  if (cachedCodeBlocks) return Promise.resolve(cachedCodeBlocks);
  if (!codeBlocksPromise) {
    codeBlocksPromise = import('./codeBlocks')
      .then((mod) => {
        cachedCodeBlocks = mod;
        return mod;
      })
      .catch((err) => {
        codeBlocksPromise = null;
        throw err;
      });
  }
  return codeBlocksPromise;
}

export type ReflowHighlightKind = 'search' | 'tts';

const UNDERLINE_HEIGHT_PX = 2;
const UNDERLINE_OFFSET_PX = 2;
const UNDERLINE_MERGE_GAP_PX = 4;

interface UnderlineSegment {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

function rectsShareLineSegment(a: UnderlineSegment, b: UnderlineSegment): boolean {
  const overlapY = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
  const minHeight = Math.min(a.bottom - a.top, b.bottom - b.top);
  if (minHeight <= 0 || overlapY <= minHeight * 0.25) return false;
  return b.left <= a.right + UNDERLINE_MERGE_GAP_PX && a.left <= b.right + UNDERLINE_MERGE_GAP_PX;
}

function mergeUnderlineRects(rects: readonly DOMRect[]): UnderlineSegment[] {
  const segments: UnderlineSegment[] = [];
  for (const r of rects) {
    if (r.width <= 0 || r.height <= 0) continue;
    let merged: UnderlineSegment = {
      left: r.left,
      right: r.right,
      top: r.top,
      bottom: r.bottom,
    };
    for (let i = segments.length - 1; i >= 0; i -= 1) {
      const candidate = segments[i];
      if (!rectsShareLineSegment(merged, candidate)) continue;
      merged = {
        left: Math.min(merged.left, candidate.left),
        right: Math.max(merged.right, candidate.right),
        top: Math.min(merged.top, candidate.top),
        bottom: Math.max(merged.bottom, candidate.bottom),
      };
      segments.splice(i, 1);
    }
    segments.push(merged);
  }
  return segments;
}

export interface ReflowRelocateDetail {
  sectionIndex: number;
  blockIndex: number;
  cfi: string;
  percentage: number;
  pageLabel: string;
  excerpt: string;
  page: number;
  pages: number;
  range?: Range;
}

export interface ReflowSectionMountOptions {
  locator?: ParsedReflowLocator | null;
  intraFraction?: number;
  atEnd?: boolean;
  highlight?: boolean;
}

export interface ReflowStageCallbacks {
  manifest: BookManifest;
  theme: ReaderTheme;
  stylesheet: string;
  bindReaderDocument: (target: ReaderBindTarget) => (() => void) | undefined;
  getOnImageOpen: () => ((image: ReaderZoomImage) => void) | undefined;
  onInternalLink: (target: string) => void;
  onRequestSection: (nextIndex: number, opts?: ReflowSectionMountOptions) => void;
  onRelocate: (detail: ReflowRelocateDetail) => void;
}

export class ReflowReaderStage {
  readonly host: HTMLDivElement;
  readonly shadow: ShadowRoot;
  readonly chapterBody: HTMLElement;

  private readonly layoutStyleEl: HTMLStyleElement;
  private readonly themeStyleEl: HTMLStyleElement;
  private readonly bookStyleEl: HTMLStyleElement;
  private readonly stageEl: HTMLDivElement;
  private readonly frameEl: HTMLDivElement;
  private readonly trackEl: HTMLDivElement;
  private readonly highlightLayerEl: HTMLDivElement;
  private readonly scrollFooterEl: HTMLElement;
  private readonly prevChapterBtn: HTMLButtonElement;
  private readonly nextChapterBtn: HTMLButtonElement;

  private readonly manifest: BookManifest;
  private readonly callbacks: ReflowStageCallbacks;
  private readonly pretextScrollLayout: ReturnType<typeof createPretextScrollLayout>;
  private readonly pretextPagination: ReturnType<typeof createPretextPagination>;
  private readonly nativeScrollTables: ReturnType<typeof createNativeScrollTables>;

  private theme: ReaderTheme;
  private currentSection: RenderedSection | null = null;
  private chapterBlocks: NodeListOf<Element> | undefined;
  private blocksByID: Map<string, Element> | undefined;
  private pageIndex = 0;
  private totalPages = 1;
  private contentWidthPx = 1;
  private contentHeightPx = 1;
  private stridePx = 1;
  private layoutViewport: { width: number; height: number } | null = null;
  private currentBlockIndex = 0;
  private currentAnchor: Range | undefined;
  private destroyed = false;

  private resizeObserver: ResizeObserver | null = null;
  private relayoutFrame: number | null = null;
  private needsContentMeasurement = false;
  private paginationFontsChanged = false;
  private unbindControls: (() => void) | undefined;
  private unbindImages: (() => void) | undefined;
  private scrollTimer: ReturnType<typeof setTimeout> | null = null;
  private sectionTransitionTimer: number | null = null;
  private pendingSectionRequest: {
    from: number;
    to: number;
    atEnd: boolean;
    timer: number;
  } | null = null;
  private programmaticScrollTop: number | null = null;
  private activeHighlightRange: Range | null = null;
  private activeHighlightKind: ReflowHighlightKind = 'search';
  private reducedMotionQuery: MediaQueryList | null = null;
  private prefersReducedMotion = false;
  private readonly handleReducedMotionChange = (event: MediaQueryListEvent): void => {
    this.prefersReducedMotion = event.matches;
  };

  constructor(container: HTMLElement, callbacks: ReflowStageCallbacks) {
    this.manifest = callbacks.manifest;
    this.callbacks = callbacks;
    this.theme = callbacks.theme;

    this.host = document.createElement('div');
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      this.reducedMotionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
      this.prefersReducedMotion = this.reducedMotionQuery.matches;
      this.reducedMotionQuery.addEventListener?.('change', this.handleReducedMotionChange);
    }
    this.host.dataset.zrReader = 'reflow';
    this.host.dataset.zrDir = this.manifest.dir ?? 'ltr';
    this.host.className = 'h-full w-full overflow-hidden';
    this.host.style.display = 'block';
    this.host.style.width = '100%';
    this.host.style.height = '100%';

    this.shadow = this.host.attachShadow({ mode: 'open' });

    this.layoutStyleEl = document.createElement('style');
    this.layoutStyleEl.id = 'zr-layout-style';
    this.themeStyleEl = document.createElement('style');
    this.themeStyleEl.id = 'zr-theme-style';
    this.bookStyleEl = document.createElement('style');
    this.bookStyleEl.id = 'zr-book-style';

    this.stageEl = document.createElement('div');
    this.stageEl.className = 'zr-stage';

    this.frameEl = document.createElement('div');
    this.frameEl.className = 'zr-frame';

    this.trackEl = document.createElement('div');
    this.trackEl.className = 'zr-track';

    this.chapterBody = document.createElement('article');
    this.chapterBody.className = 'zr-chapter-body';
    this.chapterBody.tabIndex = -1;
    if (this.manifest.dir) this.chapterBody.dir = this.manifest.dir;
    if (this.manifest.language) this.chapterBody.lang = this.manifest.language;
    this.pretextScrollLayout = createPretextScrollLayout(this.chapterBody);
    this.pretextPagination = createPretextPagination(
      this.chapterBody, (apply, pages) => this.applyPretextPagination(apply, pages),
    );
    this.nativeScrollTables = createNativeScrollTables(this.chapterBody, this.bookStyleEl);

    this.highlightLayerEl = document.createElement('div');
    this.highlightLayerEl.className = 'zr-highlight-layer';
    this.highlightLayerEl.setAttribute('aria-hidden', 'true');

    this.trackEl.append(this.chapterBody, this.highlightLayerEl);

    this.scrollFooterEl = document.createElement('nav');
    this.scrollFooterEl.className = 'zr-scroll-footer';
    this.scrollFooterEl.setAttribute('aria-label', t('章节切换'));
    this.scrollFooterEl.dataset.readerInteractive = 'true';

    this.prevChapterBtn = document.createElement('button');
    this.prevChapterBtn.type = 'button';
    this.prevChapterBtn.className = 'zr-chapter-nav-btn';
    this.prevChapterBtn.textContent = t('上一章');
    this.prevChapterBtn.addEventListener('click', () => {
      if (this.currentSection && this.currentSection.index > 0) {
        this.requestSection(this.currentSection.index - 1, { atEnd: false });
      }
    });

    this.nextChapterBtn = document.createElement('button');
    this.nextChapterBtn.type = 'button';
    this.nextChapterBtn.className = 'zr-chapter-nav-btn';
    this.nextChapterBtn.textContent = t('下一章');
    this.nextChapterBtn.addEventListener('click', () => {
      if (
        this.currentSection &&
        this.currentSection.index + 1 < this.manifest.sections.length
      ) {
        this.requestSection(this.currentSection.index + 1);
      }
    });

    this.scrollFooterEl.append(this.prevChapterBtn, this.nextChapterBtn);
    this.frameEl.append(this.trackEl, this.scrollFooterEl);
    this.stageEl.append(this.frameEl);

    this.shadow.append(
      this.bookStyleEl,
      this.themeStyleEl,
      this.layoutStyleEl,
      this.stageEl,
    );

    container.replaceChildren(this.host);

    this.applyTheme(callbacks.theme, callbacks.stylesheet, false);
    this.bindEvents();
  }

  private bindEvents(): void {
    this.unbindControls = this.callbacks.bindReaderDocument(this.shadow);
    this.chapterBody.addEventListener('click', this.handleLinkClick);
    this.chapterBody.addEventListener('load', this.handleMediaLoad, true);
    this.stageEl.addEventListener('scroll', this.handleStageScroll, { passive: true });

    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => {
        this.scheduleRelayout();
      });
      this.resizeObserver.observe(this.host);
    }
    if (typeof document !== 'undefined' && document.fonts?.addEventListener) {
      document.fonts.addEventListener('loadingdone', this.handleFontLoad);
    }
  }

  private fontLoadTimer: number | null = null;

  private handleFontLoad = (): void => {
    if (this.destroyed) return;
    if (this.fontLoadTimer !== null) {
      window.clearTimeout(this.fontLoadTimer);
    }
    this.fontLoadTimer = window.setTimeout(() => {
      this.fontLoadTimer = null;
      if (this.destroyed) return;
      if (this.theme.flow === 'paginated') {
        this.paginationFontsChanged = true;
        this.scheduleRelayout(true);
      } else {
        this.pretextScrollLayout?.refresh(true);
      }
    }, 150);
  };

  private handleLinkClick = (event: MouseEvent): void => {
    if (cachedCodeBlocks?.handleCodeCopyClick(event)) return;
    const target = event.target as Element | null;
    const anchor = target?.closest('a[href], a[data-zr-href]');
    if (!anchor) return;

    const internalTarget = anchor.getAttribute('data-zr-href');
    if (internalTarget) {
      event.preventDefault();
      event.stopPropagation();
      this.callbacks.onInternalLink(internalTarget);
      return;
    }

    const rawHref = anchor.getAttribute('href');
    if (!rawHref) return;
    event.preventDefault();
    event.stopPropagation();
    try {
      const url = new URL(rawHref, window.location.href);
      if (['https:', 'http:', 'mailto:'].includes(url.protocol)) {
        window.open(url.href, '_blank', 'noopener,noreferrer');
      }
    } catch {
      // Ignore invalid links.
    }
  };

  private handleMediaLoad = (event: Event): void => {
    const target = event.target as Element | null;
    if (this.theme.flow === 'paginated' && target?.tagName === 'IMG') {
      this.scheduleRelayout(true);
    }
  };

  private handleStageScroll = (): void => {
    if (this.destroyed || this.theme.flow !== 'scrolled' || !this.currentSection) return;
    if (
      this.programmaticScrollTop !== null &&
      Math.abs(this.stageEl.scrollTop - this.programmaticScrollTop) < 1
    ) {
      this.programmaticScrollTop = null;
      return;
    }
    this.programmaticScrollTop = null;
    this.scheduleScrollRelocate();
  };

  private setStageScrollTop(top: number): void {
    this.stageEl.scrollTop = top;
    this.programmaticScrollTop = this.stageEl.scrollTop;
  }

  private scheduleScrollRelocate = (): void => {
    if (this.destroyed || this.theme.flow !== 'scrolled' || !this.currentSection) return;
    this.cancelScrollRelocate();
    const targetSection = this.currentSection;
    this.scrollTimer = setTimeout(() => {
      this.scrollTimer = null;
      if (
        !this.destroyed &&
        this.theme.flow === 'scrolled' &&
        this.currentSection === targetSection
      ) {
        this.emitRelocate();
      }
    }, 80);
  };

  private cancelScrollRelocate(): void {
    if (this.scrollTimer === null) return;
    clearTimeout(this.scrollTimer);
    this.scrollTimer = null;
  }

  private clearSectionTransition(): void {
    if (this.sectionTransitionTimer !== null) {
      window.clearTimeout(this.sectionTransitionTimer);
      this.sectionTransitionTimer = null;
    }
    delete this.frameEl.dataset.zrSectionTransition;
  }

  private clearPendingSectionRequest(): void {
    if (!this.pendingSectionRequest) return;
    window.clearTimeout(this.pendingSectionRequest.timer);
    this.pendingSectionRequest = null;
  }

  private requestSection(targetIndex: number, opts?: ReflowSectionMountOptions): boolean {
    if (this.destroyed || !this.currentSection) return false;
    const from = this.currentSection.index;
    const atEnd = Boolean(opts?.atEnd);
    const pending = this.pendingSectionRequest;
    if (pending && pending.from === from && pending.to === targetIndex && pending.atEnd === atEnd) {
      return false;
    }
    this.clearPendingSectionRequest();
    this.cancelScrollRelocate();
    const timer = window.setTimeout(() => {
      if (this.pendingSectionRequest?.timer === timer) {
        this.pendingSectionRequest = null;
      }
    }, 1500);
    this.pendingSectionRequest = { from, to: targetIndex, atEnd, timer };
    if (opts) this.callbacks.onRequestSection(targetIndex, opts);
    else this.callbacks.onRequestSection(targetIndex);
    return true;
  }

  get sectionIndex(): number {
    return this.currentSection?.index ?? 0;
  }

  get currentAnchors(): Record<string, number> | undefined {
    return this.currentSection?.anchors;
  }

  get currentPage(): number {
    return this.pageIndex + 1;
  }

  get pageCount(): number {
    return this.totalPages;
  }

  applyTheme(theme: ReaderTheme, stylesheet: string, preservePosition = true): void {
    const prevBlock = this.currentBlockIndex;
    const anchor = preservePosition ? this.currentAnchor : undefined;
    const prevPage = this.pageIndex;
    const prevStride = this.stridePx;
    const flowChanged = this.theme.flow !== theme.flow;
    const stylesheetChanged = this.themeStyleEl.textContent !== stylesheet;
    const fontSize = `${theme.fontSize}px`;
    const fontSizeChanged =
      this.chapterBody.style.getPropertyValue('--zr-reader-font-size') !== fontSize;
    const colorOnlyChange = !flowChanged && !fontSizeChanged &&
      this.theme.preset !== theme.preset &&
      this.theme.fontFamily === theme.fontFamily &&
      this.theme.lineHeight === theme.lineHeight &&
      this.theme.paragraphSpacing === theme.paragraphSpacing &&
      this.theme.maxInlineSize === theme.maxInlineSize &&
      this.theme.pagePaddingX === theme.pagePaddingX &&
      this.theme.pagePaddingY === theme.pagePaddingY &&
      this.theme.gap === theme.gap &&
      this.theme.chineseIndent === theme.chineseIndent &&
      this.theme.punctuationSqueeze === theme.punctuationSqueeze;
    if (colorOnlyChange) {
      this.theme = theme;
      this.updateLayoutCSS();
      if (stylesheetChanged) this.themeStyleEl.textContent = stylesheet;
      return;
    }
    const preserveScrollOffset = preservePosition && this.currentSection &&
      !flowChanged && theme.flow === 'scrolled';
    const scrollFontChange = preserveScrollOffset && fontSizeChanged && !stylesheetChanged &&
      this.theme.preset === theme.preset &&
      this.theme.maxInlineSize === theme.maxInlineSize &&
      this.theme.pagePaddingX === theme.pagePaddingX &&
      this.theme.pagePaddingY === theme.pagePaddingY &&
      this.theme.gap === theme.gap;
    const scrollAnchor = preserveScrollOffset && this.stageEl.scrollTop > 0
      ? this.chapterBody.querySelector(`[data-zr-block="${prevBlock}"]`)
      : null;
    const scrollAnchorTop = scrollAnchor?.getBoundingClientRect().top;
    const deferScrollRelocate = scrollFontChange &&
      (scrollAnchor !== null || !this.nativeScrollTables.hasActiveTables);

    this.theme = theme;
    if (flowChanged) {
      this.cancelScrollRelocate();
      this.clearPendingSectionRequest();
      this.pretextScrollLayout?.reset();
      this.pretextPagination?.reset();
      this.nativeScrollTables.disable();
      this.setStageScrollTop(0);
    }
    const layoutChanged = !scrollFontChange && this.updateLayoutCSS();
    if (stylesheetChanged) this.themeStyleEl.textContent = stylesheet;
    if (fontSizeChanged) this.chapterBody.style.setProperty('--zr-reader-font-size', fontSize);

    if (this.currentSection && (layoutChanged || stylesheetChanged || fontSizeChanged)) {
      if (!scrollFontChange) this.cancelScheduledRelayout();
      this.pretextPagination?.clear();
      this.measurePagination();
      if (this.pageIndex !== prevPage || this.stridePx !== prevStride) {
        this.applyPageTransform(false);
      }
      if (preserveScrollOffset) {
        if (scrollAnchor && scrollAnchorTop !== undefined) {
          const delta = scrollAnchor.getBoundingClientRect().top - scrollAnchorTop;
          if (Math.abs(delta) >= 1) this.stageEl.scrollTop += delta;
        }
      } else if (anchor) {
        this.scrollToAnchor(anchor, false, false, false);
      }
      this.redrawHighlight();
      if (deferScrollRelocate) this.scheduleScrollRelocate();
      else this.emitRelocate(preserveScrollOffset ? undefined : anchor);
      if (theme.flow === 'scrolled') {
        if (flowChanged) this.pretextScrollLayout?.attach();
        else this.pretextScrollLayout?.refresh();
        this.nativeScrollTables.enable();
      } else {
        if (flowChanged) this.pretextPagination?.attach();
        this.refreshPretextPagination();
      }
    }
  }

  private computeLayoutMetrics(viewport: { width: number; height: number }) {
    const width = Math.floor(viewport.width);
    const height = Math.floor(viewport.height);
    const outerW = Math.max(240, Math.min(width, this.theme.maxInlineSize));
    const padX =
      width <= 640 ? Math.max(8, this.theme.pagePaddingX - 8) : this.theme.pagePaddingX;
    const padTop = this.theme.pagePaddingY;
    const padBottom = this.theme.pagePaddingY + 36;
    const contentW = Math.max(180, Math.floor(outerW - padX * 2));
    const contentH = Math.max(140, Math.floor(height - padTop - padBottom));
    const gapPx = Math.max(
      32,
      padX * 2,
      this.theme.gap > 0 ? Math.round((contentW * this.theme.gap) / 100) : 32,
    );
    return { padX, padTop, padBottom, contentW, contentH, gapPx };
  }

  private updateLayoutCSS(): boolean {
    const viewport = this.getViewportSize();
    const viewportChanged = this.layoutViewport?.width !== viewport.width ||
      this.layoutViewport?.height !== viewport.height;
    this.layoutViewport = viewport;
    const preset = PRESET_STYLES[this.theme.preset];
    const isDark = this.theme.preset === 'dark';
    const highlightBg = withOpacity(preset.link, isDark ? 0.32 : 0.2);
    const highlightRing = withOpacity(preset.link, isDark ? 0.55 : 0.35);
    const chromeAccent = READER_CHROME_PRESETS[this.theme.preset].link;
    const ttsUnderline = withOpacity(chromeAccent, isDark ? 0.88 : 0.82);
    const ttsUnderlineHighContrast = isDark ? '#a5b4fc' : '#3730a3';
    const borderCol = withOpacity(preset.fg, isDark ? 0.16 : 0.14);
    const hoverBg = withOpacity(preset.fg, isDark ? 0.08 : 0.05);
    const { padX, padTop, padBottom, contentW, contentH, gapPx } =
      this.computeLayoutMetrics(viewport);
    const isPaginated = this.theme.flow === 'paginated';
    this.contentWidthPx = contentW;
    this.contentHeightPx = contentH;
    this.stridePx = contentW + gapPx;

    const css = `
      :host {
        display: block;
        width: 100%;
        height: 100%;
        overflow: hidden;
        --zr-highlight-bg: ${highlightBg};
        --zr-highlight-ring: ${highlightRing};
        --zr-tts-underline: ${ttsUnderline};
      }
      @media (prefers-contrast: more) {
        :host {
          --zr-tts-underline: ${ttsUnderlineHighContrast};
        }
      }
      .zr-stage {
        position: relative;
        width: 100%;
        height: 100%;
        box-sizing: border-box;
        ${isPaginated ? `padding: ${padTop}px ${padX}px ${padBottom}px;` : 'padding: 0;'}
        overflow-x: hidden;
        overflow-y: ${isPaginated ? 'hidden' : 'auto'};
        overscroll-behavior: contain;
        scrollbar-gutter: stable;
        -webkit-overflow-scrolling: touch;
      }
      .zr-frame {
        position: relative;
        margin: 0 auto;
        width: ${isPaginated ? `${contentW}px` : '100%'};
        max-width: ${isPaginated ? `${contentW}px` : `${this.theme.maxInlineSize}px`};
        height: ${isPaginated ? `${contentH}px` : 'auto'};
        overflow: ${isPaginated ? 'hidden' : 'visible'};
        box-sizing: border-box;
        isolation: isolate;
      }

      @keyframes zr-section-enter {
        from {
          opacity: 0.72;
          transform: translateY(0.65rem);
        }
        to {
          opacity: 1;
          transform: translateY(0);
        }
      }

      .zr-frame[data-zr-section-transition="enter"] {
        animation: zr-section-enter 260ms cubic-bezier(0.22, 1, 0.36, 1) both;
      }
      .zr-track {
        position: relative;
        width: ${isPaginated ? `${contentW}px` : '100%'};
        height: ${isPaginated ? `${contentH}px` : 'auto'};
        will-change: ${isPaginated ? 'transform' : 'auto'};
        backface-visibility: hidden;
      }
      .zr-chapter-body {
        position: relative;
        outline: none;
        box-sizing: border-box;
        scroll-margin-block: ${padTop}px;
        ${
          isPaginated
            ? `
          height: ${contentH}px !important;
          width: ${contentW}px !important;
          padding: 0 !important;
          margin: 0 !important;
          column-width: ${contentW}px !important;
          column-gap: ${gapPx}px !important;
          column-fill: auto !important;
        `
            : `
          min-height: 100%;
          width: 100%;
          margin: 0 auto;
        `
        }
      }
      .zr-chapter-body * {
        box-sizing: border-box;
        max-width: 100%;
      }
      ${
        !isPaginated
          ? `
      .zr-chapter-body > [data-zr-block] {
        content-visibility: auto;
        contain-intrinsic-block-size: auto 4.5em;
      }
      `
          : ''
      }
      .zr-chapter-body[data-zr-pretext-pages] [data-zr-pretext-break] {
        break-before: column !important;
      }
      .zr-chapter-body img,
      .zr-chapter-body svg:not(.zr-code-copy-icon) {
        max-height: ${isPaginated ? `${Math.max(120, contentH - 32)}px !important` : '82vh'};
        object-fit: contain;
        break-inside: avoid;
      }
      .zr-highlight-layer {
        position: absolute;
        inset: 0;
        pointer-events: none;
        z-index: 5;
      }
      .zr-highlight-box {
        position: absolute;
        background: var(--zr-highlight-bg);
        box-shadow: 0 0 0 1px var(--zr-highlight-ring);
        border-radius: 3px;
        pointer-events: none;
      }
      .zr-highlight-underline {
        position: absolute;
        height: ${UNDERLINE_HEIGHT_PX}px;
        background: var(--zr-tts-underline);
        border-radius: 999px;
        pointer-events: none;
      }
      .zr-scroll-footer {
        display: ${isPaginated ? 'none' : 'flex'};
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        padding: 16px ${this.theme.pagePaddingX}px 40px;
        border-top: 1px solid ${borderCol};
        margin-top: 24px;
        border-radius: 1rem 1rem 0 0;
        background: ${withOpacity(preset.fg, isDark ? 0.035 : 0.018)};
        box-shadow: 0 -12px 28px -28px ${withOpacity(preset.fg, isDark ? 0.9 : 0.55)};
      }
      .zr-chapter-nav-btn {
        appearance: none;
        background: transparent;
        color: ${preset.fg};
        border: 1px solid ${borderCol};
        border-radius: 999px;
        min-height: 40px;
        padding: 8px 16px;
        font-size: 13px;
        cursor: pointer;
        transition: background-color 150ms ease, border-color 150ms ease, transform 150ms ease;
      }
      .zr-chapter-nav-btn:hover:not(:disabled) {
        background: ${hoverBg};
        border-color: ${withOpacity(preset.fg, isDark ? 0.32 : 0.24)};
        transform: translateY(-1px);
      }
      .zr-chapter-nav-btn:focus-visible {
        outline: 2px solid ${preset.link};
        outline-offset: 3px;
      }
      .zr-chapter-nav-btn:active:not(:disabled) {
        transform: translateY(0) scale(0.98);
      }
      @media (prefers-reduced-motion: reduce) {
        .zr-frame[data-zr-section-transition="enter"] {
          animation: none;
        }
        .zr-chapter-nav-btn {
          transition: background-color 150ms ease, border-color 150ms ease;
        }
      }
      .zr-chapter-nav-btn:disabled {
        opacity: 0.35;
        cursor: not-allowed;
      }
    `;
    if (this.layoutStyleEl.textContent === css) return viewportChanged;
    this.layoutStyleEl.textContent = css;
    return true;
  }

  private getViewportSize(): { width: number; height: number } {
    const rect = this.host.getBoundingClientRect();
    const width = rect.width > 0 ? rect.width : window.innerWidth || 800;
    const height = rect.height > 0 ? rect.height : window.innerHeight || 600;
    return { width, height };
  }

  private measurePagination(): void {
    if (this.theme.flow !== 'paginated') {
      this.totalPages = 1;
      this.pageIndex = 0;
      if (this.trackEl.style.transition !== 'none') this.trackEl.style.transition = 'none';
      if (this.trackEl.style.transform) this.trackEl.style.transform = '';
      return;
    }

    const gapPx = this.stridePx - this.contentWidthPx;
    const scrollW = this.chapterBody.scrollWidth || this.contentWidthPx;
    this.totalPages = Math.max(1, Math.round((scrollW + gapPx) / this.stridePx));
    this.pageIndex = clamp(this.pageIndex, 0, this.totalPages - 1);
  }

  private refreshPretextPagination(): void {
    this.pretextPagination?.refresh(this.contentHeightPx, this.paginationFontsChanged);
    this.paginationFontsChanged = false;
  }

  private isRTL(): boolean {
    return this.manifest.dir === 'rtl';
  }

  private applyPretextPagination(apply: () => void, expectedPages: number): void {
    if (this.destroyed || !this.currentSection || this.theme.flow !== 'paginated' ||
        expectedPages > this.totalPages + Math.max(1, Math.floor(this.totalPages / 10))) return;
    const prevPage = this.pageIndex;
    const anchor = this.currentAnchor;
    apply();
    this.measurePagination();
    if (this.totalPages !== expectedPages) {
      this.pretextPagination?.clear();
      this.measurePagination();
      this.pageIndex = Math.min(prevPage, Math.max(0, this.totalPages - 1));
      this.applyPageTransform(false);
      return;
    }
    this.restorePageAnchor(anchor);
    this.redrawHighlight();
    this.emitRelocate(anchor);
  }

  private restorePageAnchor(anchor: Range | undefined): void {
    if (anchor) this.pageIndex = this.findPageForRange(anchor);
    this.applyPageTransform(false);
  }

  private applyPageTransform(animated: boolean): void {
    if (this.theme.flow !== 'paginated') return;
    const shouldAnimate = animated && this.theme.animated && !this.prefersReducedMotion;
    const transition = shouldAnimate
      ? 'transform 200ms cubic-bezier(0.22, 1, 0.36, 1)'
      : 'none';
    const offsetPx = (this.isRTL() ? this.pageIndex : -this.pageIndex) * this.stridePx;
    const transform = `translate3d(${offsetPx}px, 0px, 0px)`;
    if (this.trackEl.style.transition !== transition) this.trackEl.style.transition = transition;
    if (this.trackEl.style.transform !== transform) this.trackEl.style.transform = transform;
  }

  private scheduleRelayout(contentChanged = false): void {
    if (this.destroyed || !this.currentSection) return;
    this.needsContentMeasurement ||= contentChanged;
    if (this.relayoutFrame !== null) return;
    this.relayoutFrame = window.requestAnimationFrame(() => {
      this.relayoutFrame = null;
      if (this.destroyed || !this.currentSection) return;
      const needsContentMeasurement = this.needsContentMeasurement;
      this.needsContentMeasurement = false;
      if (this.updateLayoutCSS() || needsContentMeasurement) {
        this.pretextPagination?.clear();
        this.relayoutPreservingAnchor();
        if (this.theme.flow === 'scrolled') this.pretextScrollLayout?.refresh();
        else this.refreshPretextPagination();
      }
    });
  }

  private cancelScheduledRelayout(): void {
    if (this.relayoutFrame !== null) {
      window.cancelAnimationFrame(this.relayoutFrame);
      this.relayoutFrame = null;
    }
    this.needsContentMeasurement = false;
  }

  private relayoutPreservingAnchor(): void {
    this.measurePagination();
    if (this.theme.flow === 'paginated') {
      this.restorePageAnchor(this.currentAnchor);
    }
    this.redrawHighlight();
    this.emitRelocate(this.theme.flow === 'paginated' ? this.currentAnchor : undefined);
  }

  setSection(section: RenderedSection, options: ReflowSectionMountOptions = {}): void {
    if (this.destroyed) return;
    this.cancelScheduledRelayout();
    if (this.fontLoadTimer !== null) {
      window.clearTimeout(this.fontLoadTimer);
      this.fontLoadTimer = null;
    }
    this.cancelScrollRelocate();
    this.clearPendingSectionRequest();
    this.clearSectionTransition();
    this.programmaticScrollTop = null;
    this.pretextScrollLayout?.reset();
    this.pretextPagination?.reset();
    this.currentAnchor = undefined;
    this.updateLayoutCSS();
    this.currentSection = section;
    this.clearHighlight();
    this.unbindImages?.();
    this.unbindImages = undefined;

    const bookStylesheet = section.css || '';
    if (this.bookStyleEl.textContent !== bookStylesheet) {
      this.bookStyleEl.textContent = bookStylesheet;
    }
    this.chapterBlocks = undefined;
    this.blocksByID = undefined;
    this.frameEl.dataset.zrSectionTransition = 'enter';
    const transitionTimer = window.setTimeout(() => {
      if (this.sectionTransitionTimer !== transitionTimer) return;
      this.sectionTransitionTimer = null;
      if (!this.destroyed) delete this.frameEl.dataset.zrSectionTransition;
    }, 280);
    this.sectionTransitionTimer = transitionTimer;
    this.chapterBody.dataset.zrSection = String(section.index);
    this.chapterBody.innerHTML = section.html || '';
    this.nativeScrollTables.mount(section.block_count);
    if (this.chapterBody.querySelector('pre')) {
      if (cachedCodeBlocks) {
        cachedCodeBlocks.enhanceCodeBlocks(this.chapterBody);
      } else {
        const targetSection = section;
        void loadCodeBlocks()
          .then((mod) => {
            if (this.destroyed || this.currentSection !== targetSection) return;
            const anchorStr = this.currentAnchor
              ? computeLocatorFromDomRange(targetSection.index, this.chapterBody, this.currentAnchor)
              : null;
            const highlightStr = this.activeHighlightRange
              ? computeLocatorFromDomRange(targetSection.index, this.chapterBody, this.activeHighlightRange)
              : null;
            mod.enhanceCodeBlocks(this.chapterBody);
            const anchorParsed = anchorStr ? parseReaderLocator(anchorStr) : null;
            if (anchorParsed?.kind === 'reflow') {
              this.currentAnchor = resolveDomRangeFromLocator(this.chapterBody, anchorParsed) ?? this.currentAnchor;
            }
            const highlightParsed = highlightStr ? parseReaderLocator(highlightStr) : null;
            if (highlightParsed?.kind === 'reflow') {
              this.activeHighlightRange = resolveDomRangeFromLocator(this.chapterBody, highlightParsed) ?? this.activeHighlightRange;
            }
            this.scheduleRelayout(true);
          })
          .catch(() => {});
      }
    }
    this.prevChapterBtn.disabled = section.index <= 0;
    this.nextChapterBtn.disabled = section.index + 1 >= this.manifest.sections.length;

    this.unbindImages = bindImageZoomRoot(
      this.chapterBody,
      this.callbacks.getOnImageOpen,
    );

    this.pageIndex = 0;
    this.applyPageTransform(false);
    this.measurePagination();

    let anchor: Range | undefined;
    if (options.locator) {
      anchor = resolveDomRangeFromLocator(this.chapterBody, options.locator) ?? undefined;
      if (!anchor && options.locator.anchor && section.anchors?.[options.locator.anchor] !== undefined) {
        const blk = section.anchors[options.locator.anchor];
        anchor = resolveDomRangeFromLocator(this.chapterBody, {
          kind: 'reflow',
          section: section.index,
          block: blk,
          offset: 0,
        }) ?? undefined;
      }
      if (anchor) this.scrollToAnchor(anchor, Boolean(options.highlight), false, false);
      else this.setStageScrollTop(0);
    } else if (options.atEnd) {
      if (this.theme.flow === 'paginated') {
        this.pageIndex = Math.max(0, this.totalPages - 1);
        this.applyPageTransform(false);
      } else {
        this.setStageScrollTop(Math.max(
          0,
          this.stageEl.scrollHeight - this.stageEl.clientHeight,
        ));
      }
    } else if (typeof options.intraFraction === 'number' && Number.isFinite(options.intraFraction)) {
      const frac = clamp(options.intraFraction, 0, 1);
      if (this.theme.flow === 'paginated') {
        this.pageIndex = clamp(Math.floor(frac * this.totalPages), 0, this.totalPages - 1);
        this.applyPageTransform(false);
      } else {
        const maxScroll = Math.max(0, this.stageEl.scrollHeight - this.stageEl.clientHeight);
        this.setStageScrollTop(Math.round(frac * maxScroll));
      }
    } else {
      this.setStageScrollTop(0);
    }

    this.emitRelocate(anchor);
    if (this.theme.flow === 'scrolled') {
      this.pretextScrollLayout?.attach();
      this.nativeScrollTables.enable();
    } else {
      this.pretextPagination?.attach();
      this.refreshPretextPagination();
    }
  }

  next(): boolean {
    if (!this.currentSection) return false;
    if (this.theme.flow === 'paginated') {
      if (this.pageIndex + 1 < this.totalPages) {
        this.clearPendingSectionRequest();
        this.pageIndex += 1;
        this.applyPageTransform(true);
        this.emitRelocate();
        return true;
      }
      if (this.currentSection.index + 1 < this.manifest.sections.length) {
        return this.requestSection(this.currentSection.index + 1);
      }
      return false;
    }

    if (this.stageEl.clientHeight === 0) return false;
    if (scrollReaderViewport(this.stageEl, 1, this.theme.fontSize * this.theme.lineHeight)) {
      this.clearPendingSectionRequest();
      this.programmaticScrollTop = this.stageEl.scrollTop;
      this.emitRelocate();
      return true;
    }
    if (this.currentSection.index + 1 < this.manifest.sections.length) {
      return this.requestSection(this.currentSection.index + 1);
    }
    return false;
  }

  prev(): boolean {
    if (!this.currentSection) return false;
    if (this.theme.flow === 'paginated') {
      if (this.pageIndex > 0) {
        this.clearPendingSectionRequest();
        this.pageIndex -= 1;
        this.applyPageTransform(true);
        this.emitRelocate();
        return true;
      }
      if (this.currentSection.index > 0) {
        return this.requestSection(this.currentSection.index - 1, { atEnd: true });
      }
      return false;
    }

    if (this.stageEl.clientHeight === 0) return false;
    if (scrollReaderViewport(this.stageEl, -1, this.theme.fontSize * this.theme.lineHeight)) {
      this.clearPendingSectionRequest();
      this.programmaticScrollTop = this.stageEl.scrollTop;
      this.emitRelocate();
      return true;
    }
    if (this.currentSection.index > 0) {
      return this.requestSection(this.currentSection.index - 1, { atEnd: true });
    }
    return false;
  }

  scrollToAnchor(
    range: Range,
    highlight: boolean | ReflowHighlightKind = false,
    animated = true,
    report = true,
  ): void {
    if (!this.currentSection) return;
    this.clearPendingSectionRequest();
    const isTTS = highlight === 'tts';
    let shouldReport = report;
    if (this.theme.flow === 'paginated') {
      const targetPage = this.findPageForRange(range);
      const pageChanged = targetPage !== this.pageIndex;
      if (pageChanged) {
        this.pageIndex = clamp(targetPage, 0, this.totalPages - 1);
        this.applyPageTransform(animated);
      }
      if (isTTS && !pageChanged) {
        shouldReport = false;
      }
    } else {
      const startEl =
        range.startContainer.nodeType === Node.ELEMENT_NODE
          ? (range.startContainer as Element)
          : range.startContainer.parentElement;
      const blockEl = startEl?.closest('[data-zr-block]');
      const blockIdx = blockEl ? Number(blockEl.getAttribute('data-zr-block')) : Number.NaN;
      const wrapper = startEl && this.nativeScrollTables.getActiveWrapper(startEl);
      if (wrapper) wrapper.style.contentVisibility = 'visible';
      let scrolled = false;
      try {
        let rect = this.getRangePrimaryRect(range);
        if (!rect || rect.height <= 0) {
          const block = blockEl ?? startEl;
          block?.scrollIntoView?.({ block: 'center' });
          rect = this.getRangePrimaryRect(range);
        }
        if (rect && rect.height > 0) {
          const stageRect = this.stageEl.getBoundingClientRect();
          const inComfortZone = isTTS && stageRect.height > 0 &&
            rect.top >= stageRect.top + stageRect.height * 0.15 &&
            rect.bottom <= stageRect.bottom - stageRect.height * 0.25;
          if (!inComfortZone) {
            const delta = rect.top - stageRect.top - Math.min(120, stageRect.height * 0.25);
            this.setStageScrollTop(Math.max(0, this.stageEl.scrollTop + delta));
            scrolled = true;
          }
        }
      } finally {
        if (wrapper) wrapper.style.contentVisibility = 'auto';
      }
      if (isTTS && !scrolled && Number.isFinite(blockIdx) && blockIdx === this.currentBlockIndex) {
        shouldReport = false;
      }
    }

    if (highlight) {
      this.activeHighlightRange = range.cloneRange();
      this.activeHighlightKind = isTTS ? 'tts' : 'search';
      this.redrawHighlight();
    }
    if (shouldReport) this.emitRelocate(range);
  }

  clearHighlight(): void {
    this.activeHighlightRange = null;
    this.activeHighlightKind = 'search';
    this.highlightLayerEl.replaceChildren();
  }

  private redrawHighlight(): void {
    if (this.highlightLayerEl.firstChild) this.highlightLayerEl.replaceChildren();
    if (!this.activeHighlightRange) return;
    try {
      const trackRect = this.trackEl.getBoundingClientRect();
      const rects = Array.from(this.activeHighlightRange.getClientRects());
      const fragment = document.createDocumentFragment();
      if (this.activeHighlightKind === 'tts') {
        const maxTop = this.theme.flow === 'paginated'
          ? Math.max(0, this.contentHeightPx - UNDERLINE_HEIGHT_PX)
          : Number.POSITIVE_INFINITY;
        for (const seg of mergeUnderlineRects(rects)) {
          const line = document.createElement('div');
          line.className = 'zr-highlight-underline';
          line.style.left = `${seg.left - trackRect.left}px`;
          line.style.top = `${Math.min(seg.bottom - trackRect.top + UNDERLINE_OFFSET_PX, maxTop)}px`;
          line.style.width = `${seg.right - seg.left}px`;
          fragment.append(line);
        }
      } else {
        for (const r of rects) {
          if (r.width <= 0 || r.height <= 0) continue;
          const box = document.createElement('div');
          box.className = 'zr-highlight-box';
          box.style.left = `${r.left - trackRect.left}px`;
          box.style.top = `${r.top - trackRect.top}px`;
          box.style.width = `${r.width}px`;
          box.style.height = `${r.height}px`;
          fragment.append(box);
        }
      }
      this.highlightLayerEl.replaceChildren(fragment);
    } catch {
      // Ignore layout queries when detached or in jsdom without rect geometry.
    }
  }

  private getRangePrimaryRect(range: Range): DOMRect | null {
    try {
      const rects = range.getClientRects();
      if (rects.length > 0 && (rects[0].width > 0 || rects[0].height > 0)) {
        return rects[0];
      }
      const rect = range.getBoundingClientRect();
      if (rect.width > 0 || rect.height > 0) return rect;
    } catch {
      // ignore
    }
    return null;
  }

  private findPageForElement(el: Element): number {
    const bodyRect = this.chapterBody.getBoundingClientRect();
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return 0;
    const inlineOffset = this.isRTL() ? bodyRect.right - rect.right : rect.left - bodyRect.left;
    return clamp(
      Math.floor((inlineOffset + 2) / this.stridePx),
      0,
      this.totalPages - 1,
    );
  }

  private findPageForRange(range: Range, cachedBodyRect?: DOMRect): number {
    const rect = this.getRangePrimaryRect(range);
    if (!rect) {
      const startEl =
        range.startContainer.nodeType === Node.ELEMENT_NODE
          ? (range.startContainer as Element)
          : range.startContainer.parentElement;
      return startEl ? this.findPageForElement(startEl) : 0;
    }
    const bodyRect = cachedBodyRect ?? this.chapterBody.getBoundingClientRect();
    const inlineOffset = this.isRTL() ? bodyRect.right - rect.right : rect.left - bodyRect.left;
    return clamp(
      Math.floor((inlineOffset + 2) / this.stridePx),
      0,
      this.totalPages - 1,
    );
  }

  private getChapterBlocks(): NodeListOf<Element> {
    return this.chapterBlocks ??= this.chapterBody.querySelectorAll('[data-zr-block]');
  }

  resolveLocator(locator: ParsedReflowLocator): Range | null {
    if (locator.anchor) return resolveDomRangeFromLocator(this.chapterBody, locator);
    if (!this.blocksByID) {
      this.blocksByID = new Map();
      for (const element of this.getChapterBlocks()) {
        const id = element.getAttribute('data-zr-block')!;
        if (!this.blocksByID.has(id)) this.blocksByID.set(id, element);
      }
    }
    return resolveDomRangeFromLocator(this.chapterBody, locator, this.blocksByID);
  }

  private detectFirstVisibleBlock(): { blockIndex: number; text: string; element: Element | null } {
    const blocks = this.getChapterBlocks();
    if (blocks.length === 0) {
      return {
        blockIndex: 0,
        text: this.chapterBody.textContent ?? '',
        element: null,
      };
    }

    const frameRect = this.frameEl.getBoundingClientRect();
    const stageRect = this.stageEl.getBoundingClientRect();
    const bodyRect = this.chapterBody.getBoundingClientRect();
    const bodyLeft = bodyRect.left;
    const bodyRight = bodyRect.right;
    const isRTL = this.isRTL();
    const hasGeometry = frameRect.width > 0 && frameRect.height > 0;
    const pageStart = this.pageIndex * this.stridePx;
    const pageEnd = pageStart + this.contentWidthPx;

    if (hasGeometry) {
      const isPaginated = this.theme.flow === 'paginated';
      let lo = 0;
      let hi = blocks.length - 1;
      let candidate = -1;
      if (!isPaginated && blocks.length > 16) {
        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          const midEl = blocks[mid];
          const wrapper = this.nativeScrollTables.getActiveWrapper(midEl);
          const rect = (wrapper ?? midEl).getBoundingClientRect();
          if (rect.bottom <= stageRect.top + 8) {
            lo = mid + 1;
          } else {
            candidate = mid;
            hi = mid - 1;
          }
        }
      } else if (isPaginated && blocks.length > 16) {
        while (lo <= hi) {
          const mid = (lo + hi) >> 1;
          let probe = mid;
          let rect = blocks[probe].getBoundingClientRect();
          while ((rect.height <= 0 || rect.width <= 0) && probe < hi) {
            probe += 1;
            rect = blocks[probe].getBoundingClientRect();
          }
          if (rect.height <= 0 || rect.width <= 0) {
            hi = mid - 1;
            continue;
          }
          const trailingOffset = isRTL ? bodyRight - rect.left : rect.right - bodyLeft;
          if (trailingOffset <= pageStart + 2) {
            lo = probe + 1;
          } else {
            candidate = probe;
            hi = mid - 1;
          }
        }
      } else {
        candidate = 0;
      }

      if (candidate >= 0) {
        let checkedWrapper: HTMLElement | null = null;
        let skipWrapper = false;
        for (let i = candidate; i < blocks.length; i += 1) {
          const el = blocks[i];
          if (!isPaginated) {
            const wrapper = this.nativeScrollTables.getActiveWrapper(el);
            if (wrapper !== checkedWrapper) {
              checkedWrapper = wrapper;
              const rect = wrapper?.getBoundingClientRect();
              skipWrapper = Boolean(rect && (rect.bottom <= stageRect.top + 8 ||
                rect.top >= stageRect.bottom - 8));
            }
            if (skipWrapper) continue;
          }
          const rect = el.getBoundingClientRect();
          if (rect.height <= 0) continue;
          const visible = isPaginated
            ? rect.width > 0 && (isRTL
              ? bodyRight - rect.left > pageStart + 2 && bodyRight - rect.right < pageEnd - 2
              : rect.right - bodyLeft > pageStart + 2 && rect.left - bodyLeft < pageEnd - 2)
            : rect.bottom > stageRect.top + 8 && rect.top < stageRect.bottom - 8;
          if (visible) {
            const idx = Number.parseInt(el.getAttribute('data-zr-block') ?? '0', 10);
            return {
              blockIndex: Number.isFinite(idx) ? idx : 0,
              text: el.textContent ?? '',
              element: el,
            };
          }
        }
      }
    }

    const first = blocks[0];
    const idx = Number.parseInt(first.getAttribute('data-zr-block') ?? '0', 10);
    return {
      blockIndex: Number.isFinite(idx) ? idx : 0,
      text: first.textContent ?? '',
      element: first,
    };
  }

  getBookmarkExcerpt(): string {
    const visible = this.detectFirstVisibleBlock();
    return normalizeBookmarkExcerpt(visible.text);
  }

  private getVisibleStart(element: Element): Range {
    const range = document.createRange();
    range.selectNodeContents(element);
    range.collapse(true);
    const bodyRect = this.chapterBody.getBoundingClientRect();
    if (this.findPageForRange(range, bodyRect) >= this.pageIndex) return range;

    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = node as Text;
      if (!text.data.trim()) continue;
      let low = 0;
      let high = text.length - 1;
      range.setStart(text, high);
      range.setEnd(text, high + 1);
      if (this.findPageForRange(range, bodyRect) < this.pageIndex) continue;
      while (low < high) {
        const mid = Math.floor((low + high) / 2);
        range.setStart(text, mid);
        range.setEnd(text, mid + 1);
        if (this.findPageForRange(range, bodyRect) < this.pageIndex) low = mid + 1;
        else high = mid;
      }
      if (/[\uDC00-\uDFFF]/u.test(text.data.charAt(low)) && low > 0) low -= 1;
      range.setStart(text, low);
      range.collapse(true);
      return range;
    }
    range.selectNodeContents(element);
    range.collapse(true);
    return range;
  }

  private computeSectionFraction(): number {
    if (this.theme.flow === 'paginated') {
      if (this.totalPages <= 1) return 0;
      return clamp(this.pageIndex / (this.totalPages - 1), 0, 1);
    }
    const maxScroll = Math.max(0, this.stageEl.scrollHeight - this.stageEl.clientHeight);
    if (maxScroll <= 0) return 0;
    return clamp(this.stageEl.scrollTop / maxScroll, 0, 1);
  }

  private emitRelocate(anchorRange?: Range): void {
    if (!this.currentSection) return;
    this.cancelScrollRelocate();
    const secIdx = this.currentSection.index;
    const secMeta = this.manifest.sections[secIdx];
    const visible = this.detectFirstVisibleBlock();
    this.currentBlockIndex = visible.blockIndex;

    const intra = this.computeSectionFraction();
    const startFrac = secMeta?.start_frac ?? 0;
    const endFrac = secMeta?.end_frac ?? 1;
    const bookFrac = clamp(startFrac + (endFrac - startFrac) * intra, 0, 1);
    const percentage = Math.round(bookFrac * 1000) / 10;

    const range = anchorRange ?? (visible.element
      ? (this.theme.flow === 'paginated'
        ? this.getVisibleStart(visible.element)
        : (() => {
            const collapsed = document.createRange();
            collapsed.selectNodeContents(visible.element);
            collapsed.collapse(true);
            return collapsed;
          })())
      : undefined);
    this.currentAnchor = range?.cloneRange();
    this.currentAnchor?.collapse(true);
    const cfi = this.currentAnchor?.startContainer.nodeType === Node.TEXT_NODE
      ? computeLocatorFromDomRange(secIdx, this.chapterBody, this.currentAnchor)
      : null;
    const pageLabel =
      this.theme.flow === 'paginated'
        ? t('本章 {0}/{1} 页', this.pageIndex + 1, this.totalPages)
        : t('第 {0}/{1} 章', secIdx + 1, this.manifest.sections.length);

    this.callbacks.onRelocate({
      sectionIndex: secIdx,
      blockIndex: visible.blockIndex,
      cfi: cfi?.replace(/&eblk=.*$/, '') ?? formatReflowPoint(secIdx, visible.blockIndex, 0),
      percentage,
      pageLabel,
      excerpt: normalizeBookmarkExcerpt(visible.text),
      page: this.pageIndex + 1,
      pages: this.totalPages,
      range,
    });
  }

  destroy(): void {
    this.destroyed = true;
    this.pretextScrollLayout?.reset();
    this.pretextPagination?.reset();
    this.nativeScrollTables.disable();
    this.cancelScheduledRelayout();
    if (this.fontLoadTimer !== null) {
      window.clearTimeout(this.fontLoadTimer);
      this.fontLoadTimer = null;
    }
    this.cancelScrollRelocate();
    this.clearPendingSectionRequest();
    this.clearSectionTransition();
    this.reducedMotionQuery?.removeEventListener?.('change', this.handleReducedMotionChange);
    this.reducedMotionQuery = null;
    this.resizeObserver?.disconnect();
    this.resizeObserver = null;
    if (typeof document !== 'undefined' && document.fonts?.removeEventListener) {
      document.fonts.removeEventListener('loadingdone', this.handleFontLoad);
    }
    this.unbindImages?.();
    this.unbindImages = undefined;
    this.unbindControls?.();
    this.unbindControls = undefined;
    this.chapterBody.removeEventListener('click', this.handleLinkClick);
    this.chapterBody.removeEventListener('load', this.handleMediaLoad, true);
    this.stageEl.removeEventListener('scroll', this.handleStageScroll);
    this.host.remove();
  }
}
