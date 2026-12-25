import { api } from '@/lib/api';
import { formatPagedLocator, type ParsedPagedLocator } from '@/lib/reader-locator';
import { clamp, normalizeBookmarkExcerpt } from '@/lib/reader-page';
import { FONT_FAMILY_OPTIONS, PRESET_STYLES, type ReaderTheme } from '@/hooks/useReaderTheme';
import type { BookManifest, RenderedPDFPageText } from '@/lib/types';
import type { ReaderBindTarget } from '@/hooks/useReaderControls';
import { createPretextScrollLayout } from './pretextScrollLayout';
import { scrollReaderViewport } from './scrollPaging';
import { pdfSpanSeparator } from './pdfText';

export interface PagedRelocateDetail {
  pageIndex: number;
  cfi: string;
  percentage: number;
  pageLabel: string;
  excerpt: string;
}

export interface PagedStageCallbacks {
  bookId: string;
  manifest: BookManifest;
  theme: ReaderTheme;
  bindReaderDocument: (target: ReaderBindTarget) => (() => void) | undefined;
  fetchPageText: (pageIndex: number, signal?: AbortSignal) => Promise<RenderedPDFPageText | null>;
  pageImageUrl?: (page: number, width: number) => string;
  onRelocate: (detail: PagedRelocateDetail) => void;
}

const PDF_ZOOM_STEPS = [1, 1.25, 1.5, 2, 2.5];

export class PagedPDFStage {
  readonly host: HTMLDivElement;

  private readonly scrollEl: HTMLDivElement;
  private readonly pagesWrapperEl: HTMLDivElement;
  private readonly zoomBarEl: HTMLDivElement;
  private readonly zoomOutBtn: HTMLButtonElement;
  private readonly zoomInBtn: HTMLButtonElement;
  private readonly zoomLabelEl: HTMLSpanElement;
  private readonly zoomControlsEl: HTMLDivElement;

  private readonly bookId: string;
  private readonly manifest: BookManifest;
  private readonly callbacks: PagedStageCallbacks;

  private theme: ReaderTheme;
  private currentPageIndex = 0;
  private hasNavigated = false;
  private pageJump: AbortController | null = null;
  private zoomScale = 1;
  private textMode = false;
  private destroyed = false;
  private highlightTarget: ParsedPagedLocator | null = null;

  private pageSlots = new Map<number, HTMLDivElement>();
  private mountedPages = new Set<number>();
  private loadedTexts = new Map<number, RenderedPDFPageText>();
  private pendingTextFetches = new Map<number, { promise: Promise<RenderedPDFPageText | null>; signal?: AbortSignal }>();
  private textLayouts = new Map<number, NonNullable<ReturnType<typeof createPretextScrollLayout>>>();
  private intersectionObserver: IntersectionObserver | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private resizeFrame: number | null = null;
  private lastHostWidth = 0;
  private lastZoomScale = 1;
  private warmedImageUrls = new Set<string>();
  private unbindControls: (() => void) | undefined;
  private scrollTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(container: HTMLElement, callbacks: PagedStageCallbacks) {
    this.bookId = callbacks.bookId;
    this.manifest = callbacks.manifest;
    this.callbacks = callbacks;
    this.theme = callbacks.theme;

    this.host = document.createElement('div');
    this.host.dataset.zrReader = 'paged';
    this.host.dataset.zrPages = String(this.totalPages);
    this.host.className = 'relative h-full w-full overflow-hidden';

    this.scrollEl = document.createElement('div');
    this.scrollEl.className =
      'zr-pdf-scroll h-full w-full overflow-auto px-3 py-4 sm:px-6';
    this.scrollEl.tabIndex = -1;

    this.pagesWrapperEl = document.createElement('div');
    this.pagesWrapperEl.className = 'mx-auto flex w-max min-w-full flex-col gap-4';

    this.zoomBarEl = document.createElement('div');
    this.zoomBarEl.dataset.readerInteractive = 'true';
    this.zoomBarEl.setAttribute('role', 'toolbar');
    this.zoomBarEl.setAttribute('aria-label', '页面缩放');
    this.zoomBarEl.className =
      'zr-pdf-zoom-bar fixed bottom-[calc(var(--status-bar-reserved,2.75rem)+0.75rem)] right-[max(1rem,env(safe-area-inset-right,0px))] z-30 flex items-center gap-1 rounded-lg border border-border bg-popover px-2 py-1 text-xs tabular-nums text-popover-foreground shadow-sm';

    this.zoomOutBtn = document.createElement('button');
    this.zoomOutBtn.type = 'button';
    this.zoomOutBtn.setAttribute('aria-label', '缩小页面');
    this.zoomOutBtn.className = 'zr-pdf-zoom-btn inline-flex min-h-8 min-w-8 items-center justify-center rounded px-1.5 py-0.5 font-semibold cursor-pointer hover:bg-muted disabled:opacity-40 disabled:cursor-not-allowed [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:min-w-11';
    this.zoomOutBtn.textContent = '−';
    this.zoomOutBtn.addEventListener('click', () => this.stepZoom(-1));

    this.zoomLabelEl = document.createElement('span');
    this.zoomLabelEl.className = 'min-w-10 text-center font-mono tabular-nums';
    this.zoomLabelEl.setAttribute('role', 'status');
    this.zoomLabelEl.setAttribute('aria-live', 'polite');
    this.zoomLabelEl.textContent = '100%';

    this.zoomInBtn = document.createElement('button');
    this.zoomInBtn.type = 'button';
    this.zoomInBtn.setAttribute('aria-label', '放大页面');
    this.zoomInBtn.className = 'zr-pdf-zoom-btn inline-flex min-h-8 min-w-8 items-center justify-center rounded px-1.5 py-0.5 font-semibold cursor-pointer hover:bg-muted disabled:opacity-40 disabled:cursor-not-allowed [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:min-w-11';
    this.zoomInBtn.textContent = '+';
    this.zoomInBtn.addEventListener('click', () => this.stepZoom(1));

    this.zoomControlsEl = document.createElement('div');
    this.zoomControlsEl.className = 'flex items-center gap-1';
    this.zoomControlsEl.append(this.zoomOutBtn, this.zoomLabelEl, this.zoomInBtn);
    this.updateZoomButtons();

    this.zoomBarEl.append(this.zoomControlsEl);
    if (this.manifest.format !== 'cbz') this.addTextModeButton();

    this.scrollEl.append(this.pagesWrapperEl);
    this.host.append(this.scrollEl, this.zoomBarEl);
    container.replaceChildren(this.host);

    this.unbindControls = this.callbacks.bindReaderDocument(this.host);
    this.scrollEl.addEventListener('scroll', this.handleScroll, { passive: true });
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => {
        if (this.resizeFrame !== null) return;
        this.resizeFrame = window.requestAnimationFrame(() => {
          this.resizeFrame = null;
          if (this.destroyed) return;
          if (this.textMode) {
            this.refreshTextLayouts();
          } else {
            this.refreshMountedPageSizes();
          }
        });
      });
      this.resizeObserver.observe(this.host);
    }
    document.fonts?.addEventListener?.('loadingdone', this.handleFontLoad);
    this.updateTextTheme();
    this.rebuildMode();
  }

  private addTextModeButton() {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'zr-pdf-text-mode cursor-pointer rounded-full px-2 py-1 aria-pressed:bg-black/10 dark:aria-pressed:bg-white/15';
    button.textContent = '文本重排';
    button.title = '切换文本重排';
    button.setAttribute('aria-label', '切换文本重排');
    button.setAttribute('aria-pressed', 'false');
    button.addEventListener('click', () => {
      this.textMode = !this.textMode;
      button.setAttribute('aria-pressed', String(this.textMode));
      this.zoomControlsEl.hidden = this.textMode;
      this.rebuildMode();
      this.goToPage(this.currentPageIndex, this.highlightTarget);
    });
    this.zoomBarEl.append(button);
  }

  get pageIndex(): number {
    return this.currentPageIndex;
  }

  get totalPages(): number {
    return this.manifest.sections.length;
  }

  applyTheme(theme: ReaderTheme): void {
    const flowChanged = theme.flow !== this.theme.flow;
    const textMetricsChanged = theme.fontSize !== this.theme.fontSize ||
      theme.fontFamily !== this.theme.fontFamily || theme.lineHeight !== this.theme.lineHeight ||
      theme.maxInlineSize !== this.theme.maxInlineSize || theme.pagePaddingX !== this.theme.pagePaddingX;
    this.theme = theme;
    this.updateTextTheme();
    if (flowChanged) {
      this.rebuildMode();
      this.goToPage(this.currentPageIndex, this.highlightTarget);
    } else if (this.textMode && textMetricsChanged) {
      this.refreshTextLayouts();
    }
  }

  private updateTextTheme(): void {
    const css = this.pagesWrapperEl.style;
    const { fontSize, fontFamily, lineHeight, maxInlineSize, pagePaddingX, preset } = this.theme;
    const style = PRESET_STYLES[preset];
    const properties = {
      '--zr-pdf-text-font': FONT_FAMILY_OPTIONS[fontFamily].stack,
      '--zr-pdf-text-size': `${fontSize}px`,
      '--zr-pdf-text-line-height': String(lineHeight),
      '--zr-pdf-text-width': `${maxInlineSize}px`,
      '--zr-pdf-text-padding': `${pagePaddingX}px`,
      '--zr-pdf-text-bg': style.bg,
      '--zr-pdf-text-fg': style.fg,
    };
    for (const [name, value] of Object.entries(properties)) {
      if (css.getPropertyValue(name) !== value) css.setProperty(name, value);
    }
  }

  private refreshTextLayouts(invalidateFonts = false): void {
    for (const layout of this.textLayouts.values()) layout.refresh(invalidateFonts);
  }

  private handleFontLoad = (): void => this.refreshTextLayouts(true);

  private resetTextLayouts(): void {
    for (const layout of this.textLayouts.values()) layout.reset();
    this.textLayouts.clear();
  }

  private updateZoomButtons(): void {
    this.zoomOutBtn.disabled = this.zoomScale <= PDF_ZOOM_STEPS[0] + 0.01;
    this.zoomInBtn.disabled = this.zoomScale >= PDF_ZOOM_STEPS[PDF_ZOOM_STEPS.length - 1] - 0.01;
  }

  private computeRequestImageWidth(pageWidthCss: number): number {
    const dpr =
      typeof window !== 'undefined' && Number.isFinite(window.devicePixelRatio)
        ? Math.max(1, window.devicePixelRatio)
        : 1;
    return Math.round(pageWidthCss * dpr) > 1400 || this.zoomScale > 1.25 ? 2000 : 1200;
  }

  private stepZoom(direction: -1 | 1): void {
    const idx = PDF_ZOOM_STEPS.findIndex((s) => Math.abs(s - this.zoomScale) < 0.05);
    const nextIdx = clamp(
      (idx === -1 ? 0 : idx) + direction,
      0,
      PDF_ZOOM_STEPS.length - 1,
    );
    const nextScale = PDF_ZOOM_STEPS[nextIdx];
    if (nextScale === this.zoomScale) return;
    this.pageJump?.abort();
    const prevScrollRatio =
      this.theme.flow === 'scrolled' && this.scrollEl.scrollHeight > 0
        ? this.scrollEl.scrollTop / this.scrollEl.scrollHeight
        : null;
    this.zoomScale = nextScale;
    this.zoomLabelEl.textContent = `${Math.round(this.zoomScale * 100)}%`;
    this.updateZoomButtons();
    this.refreshMountedPageSizes();
    if (prevScrollRatio !== null && this.scrollEl.scrollHeight > 0) {
      this.scrollEl.scrollTop = Math.round(prevScrollRatio * this.scrollEl.scrollHeight);
    }
  }

  private computeTargetPageWidth(sectionWidth = 612, containerW?: number): number {
    const measuredW = containerW ?? (this.host.getBoundingClientRect().width || window.innerWidth || 960);
    const baseW = Math.min(Math.max(280, measuredW - 32), Math.max(sectionWidth * 1.35, 860));
    return Math.round(baseW * this.zoomScale);
  }

  private rebuildMode(): void {
    if (this.scrollTimer !== null) clearTimeout(this.scrollTimer);
    this.scrollTimer = null;
    this.resetTextLayouts();
    this.intersectionObserver?.disconnect();
    this.intersectionObserver = null;
    this.pageSlots.clear();
    this.mountedPages.clear();
    this.warmedImageUrls.clear();
    this.pagesWrapperEl.replaceChildren();

    if (this.theme.flow === 'scrolled') {
      if (typeof IntersectionObserver !== 'undefined') {
        this.intersectionObserver = new IntersectionObserver(
          (entries) => {
            for (const entry of entries) {
              if (!entry.isIntersecting) continue;
              const idx = Number.parseInt(
                (entry.target as HTMLElement).dataset.pageIndex ?? '',
                10,
              );
              if (Number.isFinite(idx)) {
                this.mountPageContent(idx);
              }
            }
          },
          { root: this.scrollEl, rootMargin: '400px 0px' },
        );
      }

      const containerW = this.host.getBoundingClientRect().width || window.innerWidth || 960;
      const fragment = document.createDocumentFragment();
      for (const sec of this.manifest.sections) {
        const slot = this.createPageSlot(sec.index, sec.width || 612, sec.height || 792, containerW);
        this.pageSlots.set(sec.index, slot);
        fragment.append(slot);
      }
      this.pagesWrapperEl.append(fragment);
      if (this.intersectionObserver) {
        for (const slot of this.pageSlots.values()) this.intersectionObserver.observe(slot);
      }
    }
  }

  private createPageSlot(pageIdx: number, ptW: number, ptH: number, containerW?: number): HTMLDivElement {
    const slot = document.createElement('div');
    slot.dataset.pageIndex = String(pageIdx);
    slot.className =
      'zr-pdf-page relative mx-auto overflow-hidden rounded-sm bg-white shadow-md select-text';
    const w = this.computeTargetPageWidth(ptW, containerW);
    const ratio = ptW > 0 && ptH > 0 ? ptW / ptH : 612 / 792;
    slot.style.width = this.textMode ? 'min(100%, var(--zr-pdf-text-width))' : `${w}px`;
    slot.style.aspectRatio = `${ratio}`;
    return slot;
  }

  private refreshMountedPageSizes(): void {
    if (this.textMode) return;
    const containerW = this.host.getBoundingClientRect().width || window.innerWidth || 960;
    const roundedW = Math.floor(containerW);
    if (roundedW === this.lastHostWidth && this.zoomScale === this.lastZoomScale) {
      return;
    }
    this.lastHostWidth = roundedW;
    this.lastZoomScale = this.zoomScale;
    const updates: Array<{
      pageIdx: number;
      slot: HTMLDivElement;
      w: number;
      img: HTMLImageElement | null;
      nextSrc: string | null;
      textLayer: HTMLDivElement | null;
      pageText: RenderedPDFPageText | undefined;
    }> = [];
    for (const [pageIdx, slot] of this.pageSlots) {
      const sec = this.manifest.sections[pageIdx];
      const w = this.computeTargetPageWidth(sec?.width || 612, containerW);
      let img: HTMLImageElement | null = null;
      let nextSrc: string | null = null;
      let textLayer: HTMLDivElement | null = null;
      let pageText: RenderedPDFPageText | undefined;
      if (slot.childElementCount > 0) {
        img = slot.querySelector('img');
        if (img) {
          const imageW = this.computeRequestImageWidth(w);
          const candidateSrc = this.imageUrl(pageIdx, imageW);
          if (img.getAttribute('src') !== candidateSrc) nextSrc = candidateSrc;
        }
        textLayer = slot.querySelector('.zr-pdf-text-layer') as HTMLDivElement | null;
        pageText = textLayer ? this.loadedTexts.get(pageIdx) : undefined;
      }
      updates.push({ pageIdx, slot, w, img, nextSrc, textLayer, pageText });
    }
    for (const update of updates) {
      update.slot.style.width = `${update.w}px`;
    }
    for (const update of updates) {
      if (update.img && update.nextSrc) {
        this.loadPageImage(update.slot, update.img, update.pageIdx, update.nextSrc);
      }
      if (update.textLayer && update.pageText) {
        this.scaleTextLayerFonts(update.textLayer, update.pageText);
      }
    }
  }

  private pruneOffscreenPages(anchorPage: number, incomingPage: number): void {
    if (this.theme.flow !== 'scrolled' || this.mountedPages.size <= 12) return;
    const toPrune: Array<{ pageIdx: number; slot: HTMLDivElement | undefined; minHeight: string | null }> = [];
    for (const mountedIdx of Array.from(this.mountedPages)) {
      if (mountedIdx !== incomingPage && Math.abs(mountedIdx - anchorPage) > 6) {
        const slot = this.pageSlots.get(mountedIdx);
        const minHeight = slot?.dataset.zrPdfText === 'ready' ? `${slot.offsetHeight}px` : null;
        toPrune.push({ pageIdx: mountedIdx, slot, minHeight });
      }
    }
    for (const { pageIdx, slot, minHeight } of toPrune) {
      if (slot) {
        if (minHeight !== null) slot.style.minHeight = minHeight;
        delete slot.dataset.zrPdfText;
        slot.replaceChildren();
      }
      this.textLayouts.get(pageIdx)?.reset();
      this.textLayouts.delete(pageIdx);
      this.mountedPages.delete(pageIdx);
    }
  }

  private mountPageContent(pageIdx: number, readyImage?: HTMLImageElement): void {
    if (this.destroyed || this.mountedPages.has(pageIdx)) return;
    const slot = this.pageSlots.get(pageIdx);
    if (!slot) return;
    this.mountedPages.add(pageIdx);
    this.pruneOffscreenPages(this.currentPageIndex, pageIdx);

    if (this.textMode && !readyImage) {
      void this.mountReflowedPage(slot, pageIdx);
    } else {
      this.mountOriginalPage(slot, pageIdx, undefined, readyImage);
    }
  }

  private async mountReflowedPage(slot: HTMLDivElement, pageIdx: number): Promise<void> {
    const pending = document.createComment('');
    slot.append(pending);
    const pageText = this.loadedTexts.get(pageIdx) ?? await this.startPageTextFetch(pageIdx);
    if (this.destroyed || this.pageSlots.get(pageIdx) !== slot ||
        pending.parentNode !== slot) return;
    if (!pageText?.spans.some((span) => span.text.trim())) {
      this.mountOriginalPage(slot, pageIdx, pageText);
      return;
    }

    this.cachePageText(pageIdx, pageText);
    const container = document.createElement('div');
    container.className = 'zr-pdf-reflow-text';
    container.style.background = 'var(--zr-pdf-text-bg)';
    container.style.color = 'var(--zr-pdf-text-fg)';
    container.style.fontFamily = 'var(--zr-pdf-text-font)';
    container.style.fontSize = 'var(--zr-pdf-text-size)';
    container.style.lineHeight = 'var(--zr-pdf-text-line-height)';
    container.style.padding = 'var(--zr-pdf-text-padding)';
    container.style.overflowWrap = 'anywhere';
    container.dir = this.manifest.dir ?? 'auto';
    if (this.manifest.language) container.lang = this.manifest.language;

    const paragraph = document.createElement('p');
    paragraph.dataset.zrBlock = '-1';
    let previous = '';
    for (const span of pageText.spans) {
      const text = span.text.trim();
      if (!text) continue;
      if (previous && pdfSpanSeparator(previous, text)) paragraph.append(' ');
      const element = document.createElement('span');
      element.dataset.zrBlock = String(span.index);
      element.textContent = span.text;
      paragraph.append(element);
      previous = text;
    }
    container.append(paragraph);
    slot.replaceChildren(container);
    slot.style.aspectRatio = 'auto';
    slot.style.minHeight = '';
    slot.dataset.zrPdfText = 'ready';
    const layout = createPretextScrollLayout(container, 1);
    if (layout) {
      this.textLayouts.set(pageIdx, layout);
      layout.attach();
    }
    this.updateReflowHighlight(slot, pageIdx, pageIdx === this.currentPageIndex);
    this.reportLoadedPage(pageIdx);
  }

  private updateReflowHighlight(slot: HTMLElement, pageIdx: number, scroll: boolean): void {
    const old = slot.querySelector<HTMLElement>('.zr-pdf-reflow-highlight');
    old?.classList.remove('zr-pdf-reflow-highlight');
    const block = this.highlightTarget?.page === pageIdx ? this.highlightTarget.block : undefined;
    if (block === undefined) return;
    const target = slot.querySelector(`.zr-pdf-reflow-text span[data-zr-block="${block}"]`);
    if (this.highlightTarget?.endBlock === undefined) target?.classList.add('zr-pdf-reflow-highlight');
    if (scroll) target?.scrollIntoView?.({ block: 'center' });
  }

  private cachePageText(pageIdx: number, pageText: RenderedPDFPageText): void {
    this.loadedTexts.delete(pageIdx);
    this.loadedTexts.set(pageIdx, pageText);
    if (this.loadedTexts.size > 24) {
      const oldest = this.loadedTexts.keys().next().value;
      if (oldest !== undefined) this.loadedTexts.delete(oldest);
    }
  }

  private mountOriginalPage(
    slot: HTMLDivElement,
    pageIdx: number,
    text?: RenderedPDFPageText | null,
    readyImage?: HTMLImageElement,
  ): void {
    const sec = this.manifest.sections[pageIdx];
    const imageW = this.computeRequestImageWidth(this.computeTargetPageWidth(sec?.width || 612));
    const img = readyImage ?? document.createElement('img');
    img.alt = `第 ${pageIdx + 1} 页`;
    img.decoding = 'async';
    img.draggable = false;
    img.className = 'block h-full w-full object-contain pointer-events-none';

    slot.replaceChildren(img);
    if (readyImage) {
      img.dataset.loaded = 'true';
    } else {
      this.loadPageImage(slot, img, pageIdx, this.imageUrl(pageIdx, imageW));
    }
    if (this.manifest.format !== 'cbz') this.mountTextLayer(slot, pageIdx, text);

    // Warm next page image silently once per URL.
    if (!this.textMode && pageIdx + 1 < this.manifest.sections.length && typeof Image !== 'undefined') {
      const nextUrl = this.imageUrl(pageIdx + 1, imageW);
      if (!this.mountedPages.has(pageIdx + 1) && !this.warmedImageUrls.has(nextUrl)) {
        if (this.warmedImageUrls.size > 32) this.warmedImageUrls.clear();
        this.warmedImageUrls.add(nextUrl);
        const pre = new Image();
        pre.decoding = 'async';
        pre.src = nextUrl;
      }
    }
  }

  private mountTextLayer(slot: HTMLDivElement, pageIdx: number, text?: RenderedPDFPageText | null) {
    const textLayer = document.createElement('div');
    textLayer.className = 'zr-pdf-text-layer absolute inset-0 overflow-hidden';
    slot.append(textLayer);
    const cachedText = text === undefined ? this.loadedTexts.get(pageIdx) : text;
    if (cachedText !== undefined) {
      if (cachedText) this.renderTextLayer(textLayer, pageIdx, cachedText);
    } else {
      const existing = this.pendingTextFetches.get(pageIdx);
      const pending = existing && !existing.signal?.aborted
        ? existing.promise
        : this.startPageTextFetch(pageIdx);
      void pending.then((pageText) => {
        if (this.destroyed || !pageText || this.pageSlots.get(pageIdx) !== slot ||
            textLayer.parentElement !== slot) return;
        this.renderTextLayer(textLayer, pageIdx, pageText);
        this.reportLoadedPage(pageIdx);
      });
    }
  }

  private loadPageImage(
    slot: HTMLDivElement, img: HTMLImageElement, pageIdx: number, src: string,
  ): void {
    const isMounted = () => !this.destroyed && this.pageSlots.get(pageIdx) === slot &&
      img.parentElement === slot;
    slot.querySelector('.zr-pdf-retry')?.remove();
    delete img.dataset.loaded;
    img.style.visibility = '';
    img.onload = () => {
      if (!isMounted()) return;
      img.dataset.loaded = 'true';
      this.reportLoadedPage(pageIdx);
    };
    img.onerror = () => {
      if (!isMounted()) return;
      img.style.visibility = 'hidden';
      img.removeAttribute('src');
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.className = 'zr-pdf-retry absolute inset-0 z-10 m-auto size-fit rounded border border-border bg-popover px-3 py-2 text-sm text-popover-foreground shadow-sm';
      retry.title = '重新加载页面';
      retry.dataset.readerInteractive = 'true';
      retry.textContent = `第 ${pageIdx + 1} 页加载失败，点击重试`;
      retry.addEventListener('click', () => this.loadPageImage(slot, img, pageIdx, src));
      slot.append(retry);
    };
    img.src = src;
  }

  private reportLoadedPage(pageIdx: number): void {
    const slot = this.pageSlots.get(pageIdx);
    if (this.hasNavigated && pageIdx === this.currentPageIndex && (slot?.dataset.zrPdfText === 'ready' ||
        slot?.querySelector('img')?.dataset.loaded === 'true')) {
      this.emitRelocate();
    }
  }

  private imageUrl(page: number, width: number) {
    return this.callbacks.pageImageUrl?.(page, width) ??
      api.getBookPageImageUrl(this.bookId, page, this.manifest.format, width);
  }

  private scaleTextLayerFonts(container: HTMLDivElement, pageText: RenderedPDFPageText): void {
    const containerH = container.clientHeight || container.parentElement?.clientHeight || 0;
    if (containerH <= 0) return;
    const children = container.children;
    for (let i = 0; i < children.length && i < pageText.spans.length; i += 1) {
      const el = children[i] as HTMLElement;
      el.style.fontSize = `${Math.max(1, pageText.spans[i].height * containerH)}px`;
    }
  }

  private updateTextLayerHighlight(container: HTMLDivElement, pageIdx: number): void {
    const highlightedBlock = this.highlightTarget?.page === pageIdx &&
      this.highlightTarget.endBlock === undefined ? this.highlightTarget.block : undefined;
    for (const child of container.children) {
      const el = child as HTMLElement;
      const matches = highlightedBlock !== undefined && el.dataset.zrBlock === String(highlightedBlock);
      el.classList.toggle('zr-pdf-image-highlight', matches);
    }
  }

  private renderTextLayer(
    container: HTMLDivElement,
    pageIdx: number,
    pageText: RenderedPDFPageText,
  ): void {
    const target = this.highlightTarget?.page === pageIdx ? this.highlightTarget : null;
    const highlightedBlock = target?.endBlock === undefined ? target?.block : undefined;
    const containerH = container.clientHeight || container.parentElement?.clientHeight || 0;
    const fragment = document.createDocumentFragment();

    for (const span of pageText.spans) {
      const el = document.createElement('span');
      el.className = highlightedBlock !== undefined && span.index === highlightedBlock
        ? 'zr-pdf-text-span zr-pdf-image-highlight'
        : 'zr-pdf-text-span';
      el.dataset.zrBlock = String(span.index);
      el.textContent = span.text;
      el.style.left = `${span.left * 100}%`;
      el.style.top = `${span.top * 100}%`;
      el.style.width = `${Math.max(span.width * 100, 1)}%`;
      el.style.height = `${Math.max(span.height * 100, 1)}%`;
      if (containerH > 0) {
        el.style.fontSize = `${Math.max(1, span.height * containerH)}px`;
      }
      fragment.append(el);
    }
    container.replaceChildren(fragment);
    if (target?.endBlock !== undefined && this.currentPageIndex === pageIdx && this.theme.flow === 'paginated') {
      container.querySelector(`[data-zr-block="${target.block}"]`)?.scrollIntoView?.({ block: 'center' });
    }
  }

  private startPageTextFetch(
    pageIndex: number,
    signal?: AbortSignal,
  ): Promise<RenderedPDFPageText | null> {
    const existing = this.pendingTextFetches.get(pageIndex);
    if (existing && !existing.signal?.aborted) return existing.promise;
    const promise = this.callbacks.fetchPageText(pageIndex, signal)
      .then((pageText) => {
        if (pageText && !this.destroyed) {
          this.cachePageText(pageIndex, pageText);
        }
        return pageText;
      })
      .catch(() => null)
      .finally(() => {
        if (this.pendingTextFetches.get(pageIndex)?.promise === promise) {
          this.pendingTextFetches.delete(pageIndex);
        }
      });
    this.pendingTextFetches.set(pageIndex, { promise, signal });
    return promise;
  }

  async goToReadyPage(
    pageIndex: number,
    highlight: ParsedPagedLocator | null,
    signal: AbortSignal,
    requireHighlight = false,
  ): Promise<void> {
    if (this.destroyed || !this.totalPages) throw new Error('无法加载页面');
    const clamped = clamp(pageIndex, 0, this.totalPages - 1);
    this.pageJump?.abort();
    const controller = new AbortController();
    this.pageJump = controller;
    const onAbort = () => controller.abort(signal.reason);
    if (signal.aborted) {
      controller.abort(signal.reason);
    } else {
      signal.addEventListener('abort', onAbort, { once: true });
    }
    const requestSignal = controller.signal;
    try {
      requestSignal.throwIfAborted();
      const highlightBlock = requireHighlight ? highlight?.block : undefined;
      let pageText: RenderedPDFPageText | null = null;
      if (this.textMode || highlightBlock !== undefined) {
        pageText = this.loadedTexts.get(clamped) ?? await this.startPageTextFetch(clamped, requestSignal);
      } else if (this.manifest.format !== 'cbz' && !this.loadedTexts.has(clamped)) {
        void this.startPageTextFetch(clamped, requestSignal);
      }
      requestSignal.throwIfAborted();
      if (highlightBlock !== undefined && !pageText?.spans.some((span) => span.index === highlightBlock)) {
        throw new Error('无法加载 PDF 匹配位置');
      }
      const hasText = this.textMode && pageText?.spans.some((span) => span.text.trim());
      const readyImage = hasText ? undefined : await this.preparePageImage(clamped, requestSignal);
      requestSignal.throwIfAborted();
      if (pageText) this.cachePageText(clamped, pageText);
      // A scrolled target may already contain a placeholder or an image that failed.
      const slot = this.pageSlots.get(clamped);
      if (slot) {
        this.textLayouts.get(clamped)?.reset();
        this.textLayouts.delete(clamped);
        this.mountedPages.delete(clamped);
        delete slot.dataset.zrPdfText;
      }
      this.commitPage(clamped, highlight, readyImage);
    } finally {
      signal.removeEventListener('abort', onAbort);
      if (this.pageJump === controller) this.pageJump = null;
    }
  }

  private preparePageImage(pageIndex: number, signal: AbortSignal): Promise<HTMLImageElement> {
    const sec = this.manifest.sections[pageIndex];
    const width = this.computeRequestImageWidth(this.computeTargetPageWidth(sec?.width || 612));
    const src = this.imageUrl(pageIndex, width);
    return new Promise((resolve, reject) => {
      const img = document.createElement('img');
      img.decoding = 'async';
      const timeout = setTimeout(fail, 30_000);
      function cleanup() {
        clearTimeout(timeout);
        img.onload = null;
        img.onerror = null;
        signal.removeEventListener('abort', abort);
      }
      function fail() {
        cleanup();
        img.removeAttribute('src');
        reject(new Error(`第 ${pageIndex + 1} 页加载失败`));
      }
      function abort() {
        cleanup();
        img.removeAttribute('src');
        reject(signal.reason);
      }
      img.onload = () => {
        cleanup();
        resolve(img);
      };
      img.onerror = fail;
      signal.addEventListener('abort', abort, { once: true });
      img.src = src;
    });
  }

  goToPage(pageIndex: number, highlight?: ParsedPagedLocator | null): void {
    this.pageJump?.abort();
    this.commitPage(pageIndex, highlight);
  }

  private removeHighlightClasses(): void {
    for (const el of this.pagesWrapperEl.querySelectorAll('.zr-pdf-image-highlight, .zr-pdf-reflow-highlight')) {
      el.classList.remove('zr-pdf-image-highlight', 'zr-pdf-reflow-highlight');
    }
  }

  private commitPage(
    pageIndex: number, highlight?: ParsedPagedLocator | null, readyImage?: HTMLImageElement,
  ): void {
    if (this.destroyed || this.manifest.sections.length === 0) return;
    if (this.scrollTimer !== null) clearTimeout(this.scrollTimer);
    this.scrollTimer = null;
    this.hasNavigated = true;
    const previousPage = this.currentPageIndex;
    const clamped = clamp(pageIndex, 0, this.manifest.sections.length - 1);
    this.currentPageIndex = clamped;
    this.highlightTarget = highlight ?? null;

    if (this.theme.flow === 'paginated') {
      this.resetTextLayouts();
      this.pageSlots.clear();
      this.mountedPages.clear();
      const sec = this.manifest.sections[clamped];
      const slot = this.createPageSlot(clamped, sec?.width || 612, sec?.height || 792);
      slot.dataset.zrPageTransition = 'enter';
      slot.dataset.zrPageDirection = clamped > previousPage
        ? 'next'
        : clamped < previousPage
          ? 'prev'
          : 'same';
      this.pageSlots.set(clamped, slot);
      this.pagesWrapperEl.replaceChildren(slot);
      this.scrollEl.scrollTop = 0;
      this.scrollEl.scrollLeft = 0;
      this.mountPageContent(clamped, readyImage);
    } else {
      this.removeHighlightClasses();
      const slot = this.pageSlots.get(clamped);
      const wasMounted = this.mountedPages.has(clamped);
      this.mountPageContent(clamped, readyImage);
      if (clamped + 1 < this.manifest.sections.length) this.mountPageContent(clamped + 1);
      if (clamped > 0) this.mountPageContent(clamped - 1);
      if (slot) {
        const destination = highlight?.endBlock !== undefined
          ? slot.querySelector(`.zr-pdf-text-layer span[data-zr-block="${highlight.block}"]`) : null;
        if (destination) destination.scrollIntoView?.({ block: 'center' });
        else slot.scrollIntoView?.({ block: 'start' });
        const textLayer = slot.querySelector('.zr-pdf-text-layer') as HTMLDivElement | null;
        if (wasMounted && textLayer) {
          this.updateTextLayerHighlight(textLayer, clamped);
        }
        if (slot.dataset.zrPdfText === 'ready') this.updateReflowHighlight(slot, clamped, true);
      }
    }

    this.reportLoadedPage(clamped);
  }

  clearHighlight(): void {
    this.highlightTarget = null;
    this.removeHighlightClasses();
  }

  next(): boolean {
    if (this.theme.flow === 'scrolled') return this.scrollViewport(1);
    if (this.currentPageIndex + 1 >= this.manifest.sections.length) return false;
    this.goToPage(this.currentPageIndex + 1);
    return true;
  }

  prev(): boolean {
    if (this.theme.flow === 'scrolled') return this.scrollViewport(-1);
    if (this.currentPageIndex <= 0) return false;
    this.goToPage(this.currentPageIndex - 1);
    return true;
  }

  private scrollViewport(direction: -1 | 1): boolean {
    const lineHeight = this.textMode ? this.theme.fontSize * this.theme.lineHeight : 0;
    if (!scrollReaderViewport(this.scrollEl, direction, lineHeight)) return false;
    this.pageJump?.abort();
    return true;
  }

  private handleScroll = (): void => {
    if (this.destroyed || !this.hasNavigated || this.theme.flow !== 'scrolled') return;
    if (this.scrollTimer !== null) clearTimeout(this.scrollTimer);
    this.scrollTimer = setTimeout(() => {
      this.scrollTimer = null;
      if (this.destroyed) return;
      const scrollRect = this.scrollEl.getBoundingClientRect();
      const midY = scrollRect.top + scrollRect.height * 0.35;
      // Scroll mode lays out one slot per page in order, even before its content loads.
      const pageCenter = (index: number) => {
        const rect = this.pageSlots.get(index)!.getBoundingClientRect();
        return rect.top + rect.height / 2;
      };
      let low = 0;
      let high = this.pageSlots.size - 1;
      if (high < 0) return;
      while (low < high) {
        const mid = Math.floor((low + high) / 2);
        if (pageCenter(mid) < midY) low = mid + 1;
        else high = mid;
      }
      let bestIdx = low;
      if (low > 0 && midY - pageCenter(low - 1) <= pageCenter(low) - midY) {
        bestIdx = low - 1;
      }
      if (bestIdx !== this.currentPageIndex) {
        this.pageJump?.abort();
        this.currentPageIndex = bestIdx;
        this.mountPageContent(bestIdx);
        this.reportLoadedPage(bestIdx);
      }
    }, 100);
  };

  getBookmarkExcerpt(): string {
    const loaded = this.loadedTexts.get(this.currentPageIndex);
    if (loaded?.spans.length) {
      const combined = loaded.spans.map((s) => s.text).join(' ');
      const normalized = normalizeBookmarkExcerpt(combined);
      if (normalized) return normalized;
    }
    return `第 ${this.currentPageIndex + 1} 页`;
  }

  private emitRelocate(): void {
    const total = Math.max(1, this.manifest.sections.length);
    const pct =
      total === 1
        ? 0
        : Math.round((this.currentPageIndex / (total - 1)) * 1000) / 10;
    this.callbacks.onRelocate({
      pageIndex: this.currentPageIndex,
      cfi: formatPagedLocator(this.currentPageIndex),
      percentage: clamp(pct, 0, 100),
      pageLabel: `第 ${this.currentPageIndex + 1}/${total} 页`,
      excerpt: this.getBookmarkExcerpt(),
    });
  }

  destroy(): void {
    this.destroyed = true;
    this.pageJump?.abort();
    if (this.scrollTimer !== null) {
      clearTimeout(this.scrollTimer);
      this.scrollTimer = null;
    }
    this.intersectionObserver?.disconnect();
    this.intersectionObserver = null;
    if (this.resizeFrame !== null) {
      window.cancelAnimationFrame(this.resizeFrame);
      this.resizeFrame = null;
    }
    this.resizeObserver?.disconnect();
    document.fonts?.removeEventListener?.('loadingdone', this.handleFontLoad);
    this.resetTextLayouts();
    this.unbindControls?.();
    this.unbindControls = undefined;
    this.scrollEl.removeEventListener('scroll', this.handleScroll);
    this.host.remove();
  }
}
