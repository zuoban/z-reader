import {
  formatReflowPoint,
  type ParsedReflowLocator,
} from '@/lib/reader-locator';
import { clamp, normalizeBookmarkExcerpt } from '@/lib/reader-page';
import { PRESET_STYLES, type ReaderTheme } from '@/hooks/useReaderTheme';
import { withOpacity } from '@/lib/reader-ui';
import type { BookManifest, RenderedSection } from '@/lib/types';
import type { ReaderBindTarget } from '@/hooks/useReaderControls';
import { enhanceCodeBlocks, handleCodeCopyClick } from './codeBlocks';
import { bindImageZoomRoot } from './imageZoom';
import { resolveDomRangeFromLocator } from './ttsSentences';
import type { ReaderZoomImage } from './types';

export interface ReflowRelocateDetail {
  sectionIndex: number;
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

  private theme: ReaderTheme;
  private currentSection: RenderedSection | null = null;
  private pageIndex = 0;
  private totalPages = 1;
  private contentWidthPx = 1;
  private stridePx = 1;
  private currentBlockIndex = 0;
  private destroyed = false;

  private resizeObserver: ResizeObserver | null = null;
  private unbindControls: (() => void) | undefined;
  private unbindImages: (() => void) | undefined;
  private scrollTimer: ReturnType<typeof setTimeout> | null = null;
  private activeHighlightRange: Range | null = null;

  constructor(container: HTMLElement, callbacks: ReflowStageCallbacks) {
    this.manifest = callbacks.manifest;
    this.callbacks = callbacks;
    this.theme = callbacks.theme;

    this.host = document.createElement('div');
    this.host.dataset.zrReader = 'reflow';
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

    this.highlightLayerEl = document.createElement('div');
    this.highlightLayerEl.className = 'zr-highlight-layer';
    this.highlightLayerEl.setAttribute('aria-hidden', 'true');

    this.trackEl.append(this.chapterBody, this.highlightLayerEl);

    this.scrollFooterEl = document.createElement('nav');
    this.scrollFooterEl.className = 'zr-scroll-footer';
    this.scrollFooterEl.setAttribute('aria-label', '章节切换');
    this.scrollFooterEl.dataset.readerInteractive = 'true';

    this.prevChapterBtn = document.createElement('button');
    this.prevChapterBtn.type = 'button';
    this.prevChapterBtn.className = 'zr-chapter-nav-btn';
    this.prevChapterBtn.textContent = '上一章';
    this.prevChapterBtn.addEventListener('click', () => {
      if (this.currentSection && this.currentSection.index > 0) {
        this.callbacks.onRequestSection(this.currentSection.index - 1, { atEnd: false });
      }
    });

    this.nextChapterBtn = document.createElement('button');
    this.nextChapterBtn.type = 'button';
    this.nextChapterBtn.className = 'zr-chapter-nav-btn';
    this.nextChapterBtn.textContent = '下一章';
    this.nextChapterBtn.addEventListener('click', () => {
      if (
        this.currentSection &&
        this.currentSection.index + 1 < this.manifest.sections.length
      ) {
        this.callbacks.onRequestSection(this.currentSection.index + 1);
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
    this.stageEl.addEventListener('scroll', this.handleScroll, { passive: true });

    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => {
        if (!this.destroyed && this.currentSection) {
          this.relayoutPreservingAnchor();
        }
      });
      this.resizeObserver.observe(this.host);
    }
    if (typeof document !== 'undefined' && document.fonts?.addEventListener) {
      document.fonts.addEventListener('loadingdone', this.handleFontLoad);
    }
  }

  private handleFontLoad = (): void => {
    if (this.destroyed || this.theme.flow !== 'paginated' || !this.currentSection) return;
    this.relayoutPreservingAnchor();
  };

  private handleLinkClick = (event: MouseEvent): void => {
    if (handleCodeCopyClick(event)) return;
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
    if (this.destroyed || this.theme.flow !== 'paginated' || !this.currentSection) return;
    const target = event.target as Element | null;
    if (target?.tagName !== 'IMG') return;
    this.relayoutPreservingAnchor();
  };

  private handleScroll = (): void => {
    if (this.destroyed || this.theme.flow !== 'scrolled' || !this.currentSection) return;
    if (this.scrollTimer !== null) clearTimeout(this.scrollTimer);
    this.scrollTimer = setTimeout(() => {
      this.scrollTimer = null;
      if (!this.destroyed && this.currentSection) {
        this.emitRelocate();
      }
    }, 80);
  };

  get sectionIndex(): number {
    return this.currentSection?.index ?? 0;
  }

  get currentPage(): number {
    return this.pageIndex + 1;
  }

  get pageCount(): number {
    return this.totalPages;
  }

  applyTheme(theme: ReaderTheme, stylesheet: string, preservePosition = true): void {
    const prevBlock = this.currentBlockIndex;
    this.theme = theme;
    this.themeStyleEl.textContent = stylesheet;
    this.updateLayoutCSS();

    if (this.currentSection) {
      this.measurePagination();
      if (preservePosition) {
        const blockEl = this.chapterBody.querySelector(`[data-zr-block="${prevBlock}"]`);
        if (blockEl) {
          const range = document.createRange();
          range.selectNodeContents(blockEl);
          range.collapse(true);
          this.scrollToAnchor(range, false, false);
        }
      }
      this.redrawHighlight();
      this.emitRelocate();
    }
  }

  private computeLayoutMetrics() {
    const rect = this.getViewportSize();
    const outerW = Math.max(240, Math.min(rect.width, this.theme.maxInlineSize));
    const padX =
      rect.width <= 640 ? Math.max(8, this.theme.pagePaddingX - 8) : this.theme.pagePaddingX;
    const padTop = this.theme.pagePaddingY;
    const padBottom = this.theme.pagePaddingY + 36;
    const contentW = Math.max(180, Math.floor(outerW - padX * 2));
    const contentH = Math.max(140, Math.floor(rect.height - padTop - padBottom));
    const gapPx = Math.max(
      32,
      padX * 2,
      this.theme.gap > 0 ? Math.round((contentW * this.theme.gap) / 100) : 32,
    );
    const stridePx = Math.max(1, contentW + gapPx);
    return { rect, padX, padTop, padBottom, contentW, contentH, gapPx, stridePx };
  }

  private updateLayoutCSS(): void {
    const preset = PRESET_STYLES[this.theme.preset];
    const isDark = this.theme.preset === 'dark';
    const highlightBg = withOpacity(preset.link, isDark ? 0.32 : 0.2);
    const highlightRing = withOpacity(preset.link, isDark ? 0.55 : 0.35);
    const borderCol = withOpacity(preset.fg, isDark ? 0.16 : 0.14);
    const hoverBg = withOpacity(preset.fg, isDark ? 0.08 : 0.05);
    const { padX, padTop, padBottom, contentW, contentH, gapPx, stridePx } =
      this.computeLayoutMetrics();
    const isPaginated = this.theme.flow === 'paginated';
    this.contentWidthPx = contentW;
    this.stridePx = stridePx;

    this.layoutStyleEl.textContent = `
      :host {
        display: block;
        width: 100%;
        height: 100%;
        overflow: hidden;
        --zr-highlight-bg: ${highlightBg};
        --zr-highlight-ring: ${highlightRing};
      }
      .zr-stage {
        position: relative;
        width: 100%;
        height: 100%;
        box-sizing: border-box;
        ${isPaginated ? `padding: ${padTop}px ${padX}px ${padBottom}px;` : 'padding: 0;'}
        overflow-x: hidden;
        overflow-y: ${isPaginated ? 'hidden' : 'auto'};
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
      }
      .zr-track {
        position: relative;
        width: ${isPaginated ? `${contentW}px` : '100%'};
        height: ${isPaginated ? `${contentH}px` : 'auto'};
        will-change: ${isPaginated ? 'transform' : 'auto'};
      }
      .zr-chapter-body {
        position: relative;
        outline: none;
        box-sizing: border-box;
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
      .zr-scroll-footer {
        display: ${isPaginated ? 'none' : 'flex'};
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        padding: 16px ${this.theme.pagePaddingX}px 40px;
        border-top: 1px solid ${borderCol};
        margin-top: 24px;
      }
      .zr-chapter-nav-btn {
        appearance: none;
        background: transparent;
        color: ${preset.fg};
        border: 1px solid ${borderCol};
        border-radius: 8px;
        padding: 8px 16px;
        font-size: 13px;
        cursor: pointer;
        transition: background-color 150ms ease;
      }
      .zr-chapter-nav-btn:hover:not(:disabled) {
        background: ${hoverBg};
      }
      .zr-chapter-nav-btn:disabled {
        opacity: 0.35;
        cursor: not-allowed;
      }
    `;
  }

  private getViewportSize(): { width: number; height: number } {
    const rect = this.host.getBoundingClientRect();
    const width = rect.width > 0 ? Math.floor(rect.width) : window.innerWidth || 800;
    const height = rect.height > 0 ? Math.floor(rect.height) : window.innerHeight || 600;
    return { width, height };
  }

  private measurePagination(): void {
    if (this.theme.flow !== 'paginated') {
      this.totalPages = 1;
      this.pageIndex = 0;
      this.trackEl.style.transition = 'none';
      this.trackEl.style.transform = '';
      return;
    }

    const { contentW, gapPx, stridePx } = this.computeLayoutMetrics();
    this.contentWidthPx = contentW;
    this.stridePx = stridePx;

    const scrollW = this.chapterBody.scrollWidth || contentW;
    this.totalPages = Math.max(1, Math.round((scrollW + gapPx) / this.stridePx));
    this.pageIndex = clamp(this.pageIndex, 0, this.totalPages - 1);
  }

  private applyPageTransform(animated: boolean): void {
    if (this.theme.flow !== 'paginated') return;
    const reducedMotion =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const shouldAnimate = animated && this.theme.animated && !reducedMotion;
    this.trackEl.style.transition = shouldAnimate
      ? 'transform 200ms cubic-bezier(0.22, 1, 0.36, 1)'
      : 'none';
    this.trackEl.style.transform = `translate3d(${-this.pageIndex * this.stridePx}px, 0, 0)`;
  }

  private relayoutPreservingAnchor(): void {
    this.updateLayoutCSS();
    const blockIdx = this.currentBlockIndex;
    this.measurePagination();
    if (this.theme.flow === 'paginated') {
      const blockEl = this.chapterBody.querySelector(`[data-zr-block="${blockIdx}"]`);
      if (blockEl) {
        const page = this.findPageForElement(blockEl);
        this.pageIndex = clamp(page, 0, this.totalPages - 1);
      }
      this.applyPageTransform(false);
    }
    this.redrawHighlight();
    this.emitRelocate();
  }

  setSection(section: RenderedSection, options: ReflowSectionMountOptions = {}): void {
    if (this.destroyed) return;
    this.currentSection = section;
    this.clearHighlight();
    this.unbindImages?.();
    this.unbindImages = undefined;

    this.bookStyleEl.textContent = section.css || '';
    this.chapterBody.innerHTML = section.html || '';
    enhanceCodeBlocks(this.chapterBody);
    this.prevChapterBtn.disabled = section.index <= 0;
    this.nextChapterBtn.disabled = section.index + 1 >= this.manifest.sections.length;

    this.unbindImages = bindImageZoomRoot(
      this.chapterBody,
      this.callbacks.getOnImageOpen,
    );

    this.updateLayoutCSS();
    this.pageIndex = 0;
    this.applyPageTransform(false);
    this.measurePagination();

    if (options.locator) {
      const range = resolveDomRangeFromLocator(this.chapterBody, options.locator);
      if (range) {
        this.scrollToAnchor(range, Boolean(options.highlight), false);
      } else if (options.locator.anchor && section.anchors?.[options.locator.anchor] !== undefined) {
        const blk = section.anchors[options.locator.anchor];
        const fallbackRange = resolveDomRangeFromLocator(this.chapterBody, {
          kind: 'reflow',
          section: section.index,
          block: blk,
          offset: 0,
        });
        if (fallbackRange) {
          this.scrollToAnchor(fallbackRange, Boolean(options.highlight), false);
        }
      }
    } else if (options.atEnd) {
      if (this.theme.flow === 'paginated') {
        this.pageIndex = Math.max(0, this.totalPages - 1);
        this.applyPageTransform(false);
      } else {
        this.stageEl.scrollTop = Math.max(
          0,
          this.stageEl.scrollHeight - this.stageEl.clientHeight,
        );
      }
    } else if (typeof options.intraFraction === 'number' && Number.isFinite(options.intraFraction)) {
      const frac = clamp(options.intraFraction, 0, 1);
      if (this.theme.flow === 'paginated') {
        this.pageIndex = clamp(Math.floor(frac * this.totalPages), 0, this.totalPages - 1);
        this.applyPageTransform(false);
      } else {
        const maxScroll = Math.max(0, this.stageEl.scrollHeight - this.stageEl.clientHeight);
        this.stageEl.scrollTop = Math.round(frac * maxScroll);
      }
    } else {
      this.stageEl.scrollTop = 0;
    }

    this.emitRelocate();
  }

  next(): boolean {
    if (!this.currentSection) return false;
    if (this.theme.flow === 'paginated') {
      if (this.pageIndex + 1 < this.totalPages) {
        this.pageIndex += 1;
        this.applyPageTransform(true);
        this.emitRelocate();
        return true;
      }
      if (this.currentSection.index + 1 < this.manifest.sections.length) {
        this.callbacks.onRequestSection(this.currentSection.index + 1);
        return true;
      }
      return false;
    }

    const viewportH = Math.max(120, this.stageEl.clientHeight - 64);
    const maxScroll = Math.max(0, this.stageEl.scrollHeight - this.stageEl.clientHeight);
    if (this.stageEl.scrollTop + 8 < maxScroll) {
      this.stageEl.scrollTop = Math.min(maxScroll, this.stageEl.scrollTop + viewportH);
      this.emitRelocate();
      return true;
    }
    if (this.currentSection.index + 1 < this.manifest.sections.length) {
      this.callbacks.onRequestSection(this.currentSection.index + 1);
      return true;
    }
    return false;
  }

  prev(): boolean {
    if (!this.currentSection) return false;
    if (this.theme.flow === 'paginated') {
      if (this.pageIndex > 0) {
        this.pageIndex -= 1;
        this.applyPageTransform(true);
        this.emitRelocate();
        return true;
      }
      if (this.currentSection.index > 0) {
        this.callbacks.onRequestSection(this.currentSection.index - 1, { atEnd: true });
        return true;
      }
      return false;
    }

    const viewportH = Math.max(120, this.stageEl.clientHeight - 64);
    if (this.stageEl.scrollTop > 8) {
      this.stageEl.scrollTop = Math.max(0, this.stageEl.scrollTop - viewportH);
      this.emitRelocate();
      return true;
    }
    if (this.currentSection.index > 0) {
      this.callbacks.onRequestSection(this.currentSection.index - 1, { atEnd: true });
      return true;
    }
    return false;
  }

  scrollToAnchor(range: Range, highlight = false, animated = true): void {
    if (!this.currentSection) return;
    if (this.theme.flow === 'paginated') {
      const targetPage = this.findPageForRange(range);
      if (targetPage !== this.pageIndex) {
        this.pageIndex = clamp(targetPage, 0, this.totalPages - 1);
        this.applyPageTransform(animated);
      }
    } else {
      const rect = this.getRangePrimaryRect(range);
      if (rect && rect.height > 0) {
        const stageRect = this.stageEl.getBoundingClientRect();
        const delta = rect.top - stageRect.top - Math.min(120, stageRect.height * 0.25);
        this.stageEl.scrollTop = Math.max(0, this.stageEl.scrollTop + delta);
      } else {
        const startEl =
          range.startContainer.nodeType === Node.ELEMENT_NODE
            ? (range.startContainer as Element)
            : range.startContainer.parentElement;
        startEl?.scrollIntoView?.({ block: 'center' });
      }
    }

    if (highlight) {
      this.activeHighlightRange = range.cloneRange();
      this.redrawHighlight();
    }
    this.emitRelocate(range);
  }

  clearHighlight(): void {
    this.activeHighlightRange = null;
    this.highlightLayerEl.replaceChildren();
  }

  private redrawHighlight(): void {
    this.highlightLayerEl.replaceChildren();
    if (!this.activeHighlightRange) return;
    try {
      const trackRect = this.trackEl.getBoundingClientRect();
      const rects = Array.from(this.activeHighlightRange.getClientRects());
      for (const r of rects) {
        if (r.width <= 0 || r.height <= 0) continue;
        const box = document.createElement('div');
        box.className = 'zr-highlight-box';
        box.style.left = `${r.left - trackRect.left}px`;
        box.style.top = `${r.top - trackRect.top}px`;
        box.style.width = `${r.width}px`;
        box.style.height = `${r.height}px`;
        this.highlightLayerEl.append(box);
      }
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
    const bodyLeft = this.chapterBody.getBoundingClientRect().left;
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return 0;
    return clamp(
      Math.floor((rect.left - bodyLeft + 2) / this.stridePx),
      0,
      this.totalPages - 1,
    );
  }

  private findPageForRange(range: Range): number {
    const rect = this.getRangePrimaryRect(range);
    if (!rect) {
      const startEl =
        range.startContainer.nodeType === Node.ELEMENT_NODE
          ? (range.startContainer as Element)
          : range.startContainer.parentElement;
      return startEl ? this.findPageForElement(startEl) : 0;
    }
    const bodyLeft = this.chapterBody.getBoundingClientRect().left;
    return clamp(
      Math.floor((rect.left - bodyLeft + 2) / this.stridePx),
      0,
      this.totalPages - 1,
    );
  }

  private detectFirstVisibleBlock(): { blockIndex: number; text: string; element: Element | null } {
    const blocks = Array.from(this.chapterBody.querySelectorAll('[data-zr-block]'));
    if (blocks.length === 0) {
      return {
        blockIndex: 0,
        text: this.chapterBody.textContent ?? '',
        element: null,
      };
    }

    const frameRect = this.frameEl.getBoundingClientRect();
    const stageRect = this.stageEl.getBoundingClientRect();
    const bodyLeft = this.chapterBody.getBoundingClientRect().left;
    const hasGeometry = frameRect.width > 0 && frameRect.height > 0;
    const pageStart = this.pageIndex * this.stridePx;
    const pageEnd = pageStart + this.contentWidthPx;

    if (hasGeometry) {
      for (const el of blocks) {
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0) continue;
        const visible =
          this.theme.flow === 'paginated'
            ? rect.right - bodyLeft > pageStart + 2 && rect.left - bodyLeft < pageEnd - 2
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
    const secIdx = this.currentSection.index;
    const secMeta = this.manifest.sections[secIdx];
    const visible = this.detectFirstVisibleBlock();
    this.currentBlockIndex = visible.blockIndex;

    const intra = this.computeSectionFraction();
    const startFrac = secMeta?.start_frac ?? 0;
    const endFrac = secMeta?.end_frac ?? 1;
    const bookFrac = clamp(startFrac + (endFrac - startFrac) * intra, 0, 1);
    const percentage = Math.round(bookFrac * 1000) / 10;

    let range = anchorRange;
    if (!range && visible.element) {
      range = document.createRange();
      range.selectNodeContents(visible.element);
      range.collapse(true);
    }

    const cfi = formatReflowPoint(secIdx, visible.blockIndex, 0);
    const pageLabel =
      this.theme.flow === 'paginated'
        ? `${this.pageIndex + 1} / ${this.totalPages}`
        : `第 ${secIdx + 1} / ${this.manifest.sections.length} 章`;

    this.callbacks.onRelocate({
      sectionIndex: secIdx,
      cfi,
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
    if (this.scrollTimer !== null) {
      clearTimeout(this.scrollTimer);
      this.scrollTimer = null;
    }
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
    this.stageEl.removeEventListener('scroll', this.handleScroll);
    this.host.remove();
  }
}
