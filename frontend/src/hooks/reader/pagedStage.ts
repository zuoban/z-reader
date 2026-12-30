import { api } from '@/lib/api';
import { formatPagedLocator, type ParsedPagedLocator } from '@/lib/reader-locator';
import { clamp, normalizeBookmarkExcerpt } from '@/lib/reader-page';
import { FONT_FAMILY_OPTIONS, type ReaderTheme } from '@/hooks/useReaderThemeState';
import { PRESET_STYLES } from '@/lib/reader-theme-presets';
import { t } from '@/locales';
import type { BookManifest, RenderedPDFPageText } from '@/lib/types';
import type { ReaderBindTarget } from '@/hooks/useReaderControls';
import { scrollReaderViewport } from './scrollPaging';
import { pdfSpanSeparator } from './pdfText';
import { decodedBytes, displayWidth, PageWindow, pageBudget, rasterWidth } from './pageWindow';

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

type PageDirection = 'next' | 'prev' | 'same';

interface PrefetchEntry {
  src: string;
  img: HTMLImageElement;
  ready: boolean;
  failed: boolean;
  onReady?: () => void;
  onFail?: () => void;
  cancel: () => void;
}

interface UpgradeLoad {
  src: string;
  img: HTMLImageElement;
  cancel: () => void;
}

interface PaginatedSwapContext {
  pendingSwap: boolean;
  direction: PageDirection;
  generation: number;
  atEnd?: boolean;
}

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
  private readonly budget = pageBudget();
  private layout: PageWindow | null = null;
  private available = 0;
  private viewportHeight = 0;
  private paddingTop = 0;
  private dpr = 1;
  private scrollFrame: number | null = null;
  private positionedTop: number | null = null;
  private lastRelocateSignature: string | null = null;
  private reducedMotionQuery: MediaQueryList | null = null;
  private prefersReducedMotion = false;
  private readonly handleReducedMotionChange = (event: MediaQueryListEvent): void => {
    this.prefersReducedMotion = event.matches;
    if (event.matches) {
      this.clearPageTransitions();
    }
  };
  private readonly imageQueue = new Map<HTMLImageElement, string>();
  private readonly loading = new Set<HTMLImageElement>();
  private readonly prefetches = new Map<number, PrefetchEntry>();
  private readonly upgradeLoads = new Map<HTMLDivElement, UpgradeLoad>();
  private readonly activeLoadCancels = new Map<HTMLImageElement, () => void>();
  private outgoingSlot: HTMLDivElement | null = null;
  private outgoingPageIndex: number | null = null;
  private pendingSwapAtEnd = false;
  private turnGeneration = 0;
  private lastWheelZoomAt = 0;
  private loadedTexts = new Map<number, RenderedPDFPageText>();
  private pendingTextFetches = new Map<number, { promise: Promise<RenderedPDFPageText | null>; signal?: AbortSignal }>();
  private textObserver: ResizeObserver | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private resizeFrame: number | null = null;
  private unbindControls: (() => void) | undefined;

  constructor(container: HTMLElement, callbacks: PagedStageCallbacks) {
    this.bookId = callbacks.bookId;
    this.manifest = callbacks.manifest;
    this.callbacks = callbacks;
    this.theme = callbacks.theme;

    this.host = document.createElement('div');
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      this.reducedMotionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
      this.prefersReducedMotion = this.reducedMotionQuery.matches;
      this.reducedMotionQuery.addEventListener?.('change', this.handleReducedMotionChange);
    }
    this.host.dataset.zrReader = 'paged';
    this.host.dataset.zrPages = String(this.totalPages);
    this.host.className = 'relative h-full w-full overflow-hidden';

    this.scrollEl = document.createElement('div');
    this.scrollEl.className =
      'zr-pdf-scroll h-full w-full overflow-auto px-3 py-4 sm:px-6';
    this.scrollEl.tabIndex = -1;

    this.pagesWrapperEl = document.createElement('div');
    this.pagesWrapperEl.className = 'relative mx-auto w-max min-w-full';
    this.scrollEl.style.overflowAnchor = 'none';

    this.zoomBarEl = document.createElement('div');
    this.zoomBarEl.dataset.readerInteractive = 'true';
    this.zoomBarEl.setAttribute('role', 'toolbar');
    this.zoomBarEl.setAttribute('aria-label', t('页面缩放'));
    this.zoomBarEl.className =
      'zr-pdf-zoom-bar fixed bottom-[calc(var(--reader-frame-bottom-space,var(--status-bar-reserved,2.75rem))+0.75rem)] right-[max(1rem,env(safe-area-inset-right,0px))] z-30 flex items-center gap-1 rounded-lg border border-border bg-popover px-2 py-1 text-xs tabular-nums text-popover-foreground shadow-sm';

    this.zoomOutBtn = document.createElement('button');
    this.zoomOutBtn.type = 'button';
    this.zoomOutBtn.setAttribute('aria-label', t('缩小页面'));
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
    this.zoomInBtn.setAttribute('aria-label', t('放大页面'));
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
    this.scrollEl.addEventListener('wheel', this.handleWheelZoom, { passive: false });
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(this.scheduleResize);
      this.resizeObserver.observe(this.host);
      this.textObserver = new ResizeObserver(this.measureText);
    }
    window.addEventListener('resize', this.scheduleResize);
    this.updateTextTheme();
    this.rebuildMode();
  }

  private addTextModeButton() {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'zr-pdf-text-mode cursor-pointer rounded-full px-2 py-1 aria-pressed:bg-black/10 dark:aria-pressed:bg-white/15';
    button.textContent = t('文本重排');
    button.title = t('切换文本重排');
    button.setAttribute('aria-label', t('切换文本重排'));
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
    if (!theme.animated) this.clearPageTransitions();
    this.updateTextTheme();
    if (flowChanged) {
      this.rebuildMode();
      this.goToPage(this.currentPageIndex, this.highlightTarget);
    } else if (this.textMode && textMetricsChanged) {
      this.resizePages(true);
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

  private updateZoomButtons(): void {
    this.zoomOutBtn.disabled = this.zoomScale <= PDF_ZOOM_STEPS[0] + 0.01;
    this.zoomInBtn.disabled = this.zoomScale >= PDF_ZOOM_STEPS[PDF_ZOOM_STEPS.length - 1] - 0.01;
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
    this.zoomScale = nextScale;
    this.zoomLabelEl.textContent = `${Math.round(this.zoomScale * 100)}%`;
    this.updateZoomButtons();
    this.resizePages(true);
  }

  private handleWheelZoom = (event: WheelEvent): void => {
    if (this.destroyed || this.textMode || (!event.ctrlKey && !event.metaKey)) return;
    if (event.deltaY === 0) return;
    event.preventDefault();
    const now = performance.now();
    if (now - this.lastWheelZoomAt < 120) return;
    this.lastWheelZoomAt = now;
    this.stepZoom(event.deltaY < 0 ? 1 : -1);
  };

  private scheduleResize = () => {
    if (this.resizeFrame !== null) return;
    this.resizeFrame = window.requestAnimationFrame(() => {
      this.resizeFrame = null;
      if (this.destroyed) return;
      this.resizePages();
    });
  };

  private cancelScheduledResize(): void {
    if (this.resizeFrame !== null) {
      window.cancelAnimationFrame(this.resizeFrame);
      this.resizeFrame = null;
    }
  }

  private clearPageTransitions(): void {
    for (const slot of this.pageSlots.values()) {
      delete slot.dataset.zrPageTransition;
      delete slot.dataset.zrPageDirection;
    }
  }

  private applyPageTransition(slot: HTMLDivElement, direction: PageDirection): void {
    if (this.prefersReducedMotion || !this.theme.animated || direction === 'same') {
      delete slot.dataset.zrPageTransition;
      delete slot.dataset.zrPageDirection;
      return;
    }
    slot.dataset.zrPageTransition = 'enter';
    slot.dataset.zrPageDirection = direction;
  }

  private rebuildMode(): void {
    this.clearPages();
    this.layout = null;
    this.lastRelocateSignature = null;
    this.resizePages(true);
  }

  private clearPages() {
    if (this.scrollFrame !== null) window.cancelAnimationFrame(this.scrollFrame);
    this.scrollFrame = null;
    this.turnGeneration += 1;
    this.pendingSwapAtEnd = false;
    this.clearPrefetches();
    this.clearOutgoing(false);
    for (const [index, slot] of this.pageSlots) this.evict(index, slot);
  }

  private clearPrefetches() {
    for (const entry of this.prefetches.values()) entry.cancel();
    this.prefetches.clear();
  }

  private prunePrefetches(keepInFlight = true) {
    if (this.layout || this.textMode || !this.budget.neighbors) {
      this.clearPrefetches();
      return;
    }
    for (const [page, entry] of this.prefetches) {
      const expectedSrc = this.imageUrl(page, rasterWidth(this.pageWidth(page), this.dpr));
      if (entry.failed || entry.src !== expectedSrc || (!keepInFlight && !entry.ready)) {
        entry.cancel();
        this.prefetches.delete(page);
      }
    }
  }

  private enforcePrefetchBudget(activePages: number[]) {
    if (this.prefetches.size === 0) return;
    let used = 0;
    for (const page of activePages) {
      if (page < 0 || page >= this.totalPages) continue;
      used += decodedBytes(this.manifest, page, rasterWidth(this.pageWidth(page), this.dpr));
    }
    for (const [page, entry] of this.prefetches) {
      const cost = decodedBytes(this.manifest, page, rasterWidth(this.pageWidth(page), this.dpr));
      if (used + cost > this.budget.bytes) {
        entry.cancel();
        this.prefetches.delete(page);
      } else {
        used += cost;
      }
    }
  }

  private createPrefetch(pageIdx: number, src: string): PrefetchEntry {
    const img = document.createElement('img');
    img.decoding = 'async';
    img.fetchPriority = 'low';
    let settled = false;
    const entry: PrefetchEntry = {
      src,
      img,
      ready: false,
      failed: false,
      cancel: () => {
        if (settled) return;
        settled = true;
        entry.onReady = entry.onFail = undefined;
        img.onload = img.onerror = null;
        img.removeAttribute('src');
      },
    };
    const finish = () => {
      if (settled) return;
      settled = true;
      img.onload = img.onerror = null;
      entry.ready = true;
      img.dataset.loaded = 'true';
      const cb = entry.onReady;
      entry.onReady = entry.onFail = undefined;
      cb?.();
    };
    const fail = () => {
      if (settled) return;
      settled = true;
      img.onload = img.onerror = null;
      entry.failed = true;
      img.removeAttribute('src');
      if (this.prefetches.get(pageIdx) === entry) this.prefetches.delete(pageIdx);
      const cb = entry.onFail;
      entry.onReady = entry.onFail = undefined;
      cb?.();
    };
    img.onload = () => {
      if (settled) return;
      if (img.decode) void img.decode().then(finish, fail);
      else finish();
    };
    img.onerror = fail;
    img.src = src;
    return entry;
  }

  private storeReadyPrefetch(pageIdx: number, img: HTMLImageElement): boolean {
    if (this.layout || this.textMode || !this.budget.neighbors || img.dataset.loaded !== 'true') {
      return false;
    }
    const src = img.getAttribute('src');
    if (!src || src !== this.imageUrl(pageIdx, rasterWidth(this.pageWidth(pageIdx), this.dpr))) {
      return false;
    }
    if (this.prefetches.has(pageIdx)) return false;
    img.onload = img.onerror = null;
    img.remove();
    this.prefetches.set(pageIdx, {
      src,
      img,
      ready: true,
      failed: false,
      cancel: () => {
        img.onload = img.onerror = null;
        img.removeAttribute('src');
      },
    });
    return true;
  }

  private takePrefetch(pageIdx: number, src: string): PrefetchEntry | null {
    const entry = this.prefetches.get(pageIdx);
    if (!entry) return null;
    this.prefetches.delete(pageIdx);
    if (entry.failed || entry.src !== src) {
      entry.cancel();
      return null;
    }
    return entry;
  }

  private clearOutgoing(preserveAsPrefetch: boolean) {
    const slot = this.outgoingSlot;
    if (!slot) return;
    const pageIdx = this.outgoingPageIndex;
    this.outgoingSlot = null;
    this.outgoingPageIndex = null;
    this.pendingSwapAtEnd = false;
    this.cancelUpgrade(slot);
    const img = slot.querySelector<HTMLImageElement>('img');
    if (img) {
      const preserved = preserveAsPrefetch &&
        pageIdx !== null &&
        Math.abs(pageIdx - this.currentPageIndex) === 1 &&
        this.storeReadyPrefetch(pageIdx, img);
      if (!preserved) {
        img.onload = img.onerror = null;
        img.removeAttribute('src');
      }
    }
    slot.remove();
  }

  private demoteToOutgoing(pageIdx: number, slot: HTMLDivElement) {
    this.cancelUpgrade(slot);
    this.textObserver?.unobserve(slot);
    this.pageSlots.delete(pageIdx);
    slot.querySelector('.zr-pdf-text-layer')?.remove();
    slot.querySelector('.zr-annotation-layer')?.remove();
    slot.querySelector('.zr-pdf-retry')?.remove();
    delete slot.dataset.pageIndex;
    delete slot.dataset.zrPageTransition;
    delete slot.dataset.zrPageDirection;
    slot.dataset.zrPageOutgoing = String(pageIdx);
    slot.setAttribute('aria-hidden', 'true');
    slot.style.position = 'absolute';
    slot.style.top = '0';
    slot.style.left = '50%';
    slot.style.transform = 'translateX(-50%)';
    slot.style.pointerEvents = 'none';
    slot.style.zIndex = '0';
    this.outgoingSlot = slot;
    this.outgoingPageIndex = pageIdx;
  }

  private cancelUpgrade(slot: HTMLDivElement) {
    const pending = this.upgradeLoads.get(slot);
    if (!pending) return;
    this.upgradeLoads.delete(slot);
    pending.cancel();
  }

  private evict(index: number, slot: HTMLDivElement, keepLoadedImage = false) {
    this.cancelUpgrade(slot);
    this.textObserver?.unobserve(slot);
    const img = slot.querySelector<HTMLImageElement>('img');
    if (img) {
      this.imageQueue.delete(img);
      this.loading.delete(img);
      const cancelAdopted = this.activeLoadCancels.get(img);
      if (cancelAdopted) {
        this.activeLoadCancels.delete(img);
        cancelAdopted();
      } else {
        const preserved = keepLoadedImage && this.storeReadyPrefetch(index, img);
        if (!preserved) {
          img.onload = img.onerror = null;
          img.removeAttribute('src');
        }
      }
    }
    this.pageSlots.delete(index);
    slot.remove();
  }

  private pageWidth(index: number) {
    if (this.layout) return this.layout.widths[index];
    if (this.textMode) return Math.min(this.available, this.theme.maxInlineSize);
    return displayWidth(this.manifest.sections[index].width || 612, this.available, this.zoomScale);
  }

  private resizePages(force = false) {
    this.cancelScheduledResize();
    const scroll = this.scrollEl;
    const css = getComputedStyle(scroll);
    const available = Math.max(1, (scroll.clientWidth || window.innerWidth) -
      (parseFloat(css.paddingLeft) || 0) - (parseFloat(css.paddingRight) || 0));
    const clientHeight = scroll.clientHeight;
    const prevScrollTop = scroll.scrollTop;
    this.paddingTop = parseFloat(css.paddingTop) || 0;
    const dpr = Math.max(1, window.devicePixelRatio || 1);
    const changed = force || this.available !== available || this.dpr !== dpr;
    const viewportHeightChanged = this.viewportHeight !== clientHeight;
    this.available = available;
    this.viewportHeight = clientHeight;
    this.dpr = dpr;
    const previous = this.layout;
    if (this.theme.flow === 'scrolled' && this.totalPages) {
      let nextScrollTop = prevScrollTop;
      if (changed) {
        this.layout = new PageWindow(this.manifest, available, this.zoomScale,
          this.textMode ? Math.min(this.theme.maxInlineSize, available) : undefined);
        const width = `${this.layout.maxWidth}px`;
        const height = `${this.layout.height}px`;
        if (this.pagesWrapperEl.style.width !== width) this.pagesWrapperEl.style.width = width;
        if (this.pagesWrapperEl.style.height !== height) this.pagesWrapperEl.style.height = height;
        if (previous) {
          const anchor = previous.pageAt(prevScrollTop);
          const fraction = (prevScrollTop - previous.tops[anchor]) / previous.heights[anchor];
          this.position(this.layout.tops[anchor] + fraction * this.layout.heights[anchor]);
          nextScrollTop = this.positionedTop ?? prevScrollTop;
        }
      }
      if (previous && this.hasNavigated && (changed || viewportHeightChanged)) {
        this.renderWindow(undefined, undefined, nextScrollTop, clientHeight);
      }
    } else {
      if (this.pagesWrapperEl.style.width) this.pagesWrapperEl.style.width = '';
      if (this.pagesWrapperEl.style.height) this.pagesWrapperEl.style.height = '';
    }
    if (!changed) return;
    this.prunePrefetches();
    if (this.outgoingSlot && this.outgoingPageIndex !== null) {
      this.sizeSlot(this.outgoingPageIndex, this.outgoingSlot);
    }
    for (const [index, slot] of this.pageSlots) {
      if (this.layout && slot.dataset.zrPdfText === 'ready') {
        // Request a fresh measurement even if this page kept its previous height.
        this.textObserver?.unobserve(slot);
        this.textObserver?.observe(slot);
      }
      this.sizeSlot(index, slot);
      const img = slot.querySelector<HTMLImageElement>('img');
      if (!img || slot.querySelector('.zr-pdf-retry')) continue;
      const src = this.imageUrl(index, rasterWidth(this.pageWidth(index), dpr));
      if (img.dataset.loaded === 'true') {
        if (img.getAttribute('src') === src) {
          this.cancelUpgrade(slot);
        } else {
          this.upgradePageImage(slot, img, index, src);
        }
      } else {
        this.cancelUpgrade(slot);
        if ((this.imageQueue.get(img) ?? img.getAttribute('src')) !== src) {
          const cancelAdopted = this.activeLoadCancels.get(img);
          if (cancelAdopted) {
            this.activeLoadCancels.delete(img);
            cancelAdopted();
          }
          const isPendingSwap = !this.layout && Boolean(this.outgoingSlot);
          const dir: PageDirection =
            this.outgoingPageIndex !== null && index < this.outgoingPageIndex ? 'prev' : 'next';
          this.loadPageImage(slot, img, index, src, isPendingSwap
            ? {
                pendingSwap: true,
                direction: dir,
                generation: this.turnGeneration,
                atEnd: this.pendingSwapAtEnd,
              }
            : undefined);
        }
      }
    }
    if (this.hasNavigated && !this.layout && !this.textMode &&
        this.loading.size === 0 && this.upgradeLoads.size === 0) {
      this.warmNeighbors(this.currentPageIndex);
    }
  }

  private position(top: number) {
    this.scrollEl.scrollTop = top;
    this.positionedTop = this.scrollEl.scrollTop;
  }

  private measureText = (entries: ResizeObserverEntry[]) => {
    const layout = this.layout;
    if (!layout || !this.textMode) return;
    let first = this.totalPages;
    for (const { target, contentRect } of entries) {
      const index = Number((target as HTMLElement).dataset.pageIndex);
      if (this.pageSlots.get(index) !== target || !contentRect.height ||
          layout.heights[index] === contentRect.height) continue;
      layout.heights[index] = contentRect.height;
      first = Math.min(first, index);
    }
    if (first === this.totalPages) return;
    const scrollTop = this.scrollEl.scrollTop;
    const clientHeight = this.scrollEl.clientHeight;
    const anchor = layout.pageAt(scrollTop);
    const offset = scrollTop - layout.tops[anchor];
    layout.reindex(first);
    this.pagesWrapperEl.style.height = `${layout.height}px`;
    for (const [index, slot] of this.pageSlots) {
      const top = `${layout.tops[index]}px`;
      if (slot.style.top !== top) slot.style.top = top;
    }
    let nextScrollTop = scrollTop;
    if (first < anchor) {
      this.position(layout.tops[anchor] + offset);
      nextScrollTop = this.positionedTop ?? scrollTop;
    }
    this.renderWindow(undefined, undefined, nextScrollTop, clientHeight);
  };

  private sizeSlot(index: number, slot: HTMLDivElement) {
    const section = this.manifest.sections[index];
    const width = `${this.pageWidth(index)}px`;
    if (slot.style.width !== width) slot.style.width = width;
    if (this.layout) {
      if (slot.style.position !== 'absolute') slot.style.position = 'absolute';
      if (slot.style.insetInline !== '0') slot.style.insetInline = '0';
      const top = `${this.layout.tops[index]}px`;
      if (slot.style.top !== top) slot.style.top = top;
    }
    if (slot.dataset.zrPdfText !== 'ready') {
      const ratio = `${section.width || 612} / ${section.height || 792}`;
      if (slot.style.aspectRatio !== ratio) slot.style.aspectRatio = ratio;
    }
  }

  private renderWindow(
    target?: number,
    readyImage?: HTMLImageElement,
    scrollTop = this.scrollEl.scrollTop,
    clientHeight = this.scrollEl.clientHeight,
  ) {
    const layout = this.layout!;
    const top = scrollTop - this.paddingTop;
    const bottom = top + clientHeight;
    const { first, last } = layout.range(top, bottom, this.manifest, this.dpr, this.budget);
    for (const [index, slot] of this.pageSlots) {
      if (index < first || index > last) this.evict(index, slot);
    }
    if (target !== undefined) this.mountPage(target, readyImage);
    const visible = Math.max(first, layout.pageAt(top));
    for (let i = visible; i <= last; i++) this.mountPage(i);
    for (let i = visible - 1; i >= first; i--) this.mountPage(i);
    this.pumpImages();
  }

  private mountPage(
    index: number,
    readyImage?: HTMLImageElement,
    adoptedPrefetch?: PrefetchEntry,
    swap?: PaginatedSwapContext,
    atEnd = false,
  ) {
    if (this.pageSlots.has(index)) return;
    const slot = document.createElement('div');
    slot.dataset.pageIndex = String(index);
    slot.className =
      'zr-pdf-page relative mx-auto overflow-hidden rounded-sm bg-white shadow-md select-text';
    if (swap?.pendingSwap) {
      slot.style.zIndex = '1';
      slot.style.opacity = '0';
      slot.style.pointerEvents = 'none';
    }
    this.sizeSlot(index, slot);
    this.pageSlots.set(index, slot);
    let next = this.pagesWrapperEl.firstElementChild as HTMLElement | null;
    while (next && next.dataset.pageIndex !== undefined && Number(next.dataset.pageIndex) < index) {
      next = next.nextElementSibling as HTMLElement | null;
    }
    this.pagesWrapperEl.insertBefore(slot, next);
    if (this.textMode && !readyImage && !adoptedPrefetch) {
      void this.mountReflowedPage(slot, index, atEnd);
    } else {
      this.mountOriginalPage(slot, index, undefined, readyImage, adoptedPrefetch, swap);
    }
  }

  private async mountReflowedPage(
    slot: HTMLDivElement,
    pageIdx: number,
    atEnd = false,
  ): Promise<void> {
    const pending = document.createComment('');
    slot.append(pending);
    const pageText = this.loadedTexts.get(pageIdx) ?? await this.startPageTextFetch(pageIdx);
    if (this.destroyed || this.pageSlots.get(pageIdx) !== slot ||
        pending.parentNode !== slot) return;
    if (!pageText?.spans.some((span) => span.text.trim())) {
      this.mountOriginalPage(slot, pageIdx, pageText);
      if (atEnd && !this.layout && pageIdx === this.currentPageIndex) {
        this.scrollToPageEnd();
      }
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

    const sentenceEndRe = /[.!?。！？；：:”’"）)\]]$/;
    let paragraph = document.createElement('p');
    paragraph.dataset.zrBlock = '-1';
    let previous = '';
    let prevBottom = 0;
    let prevHeight = 0;
    for (const span of pageText.spans) {
      const text = span.text.trim();
      if (!text) continue;
      const verticalGap = prevHeight > 0 ? span.top - prevBottom : 0;
      const startsNewParagraph =
        Boolean(previous) &&
        prevHeight > 0 &&
        ((verticalGap > prevHeight * 0.65 && sentenceEndRe.test(previous)) ||
          verticalGap > prevHeight * 1.85);
      if (startsNewParagraph) {
        container.append(paragraph);
        paragraph = document.createElement('p');
        paragraph.dataset.zrBlock = '-1';
      } else if (previous && pdfSpanSeparator(previous, text)) {
        paragraph.append(' ');
      }
      const element = document.createElement('span');
      element.dataset.zrBlock = String(span.index);
      element.textContent = span.text;
      paragraph.append(element);
      previous = text;
      prevBottom = span.top + span.height;
      prevHeight = span.height;
    }
    if (paragraph.childNodes.length > 0) container.append(paragraph);
    slot.replaceChildren(container);
    slot.style.aspectRatio = 'auto';
    slot.style.minHeight = '';
    slot.dataset.zrPdfText = 'ready';
    if (this.layout) this.textObserver?.observe(slot);
    this.updateReflowHighlight(slot, pageIdx, pageIdx === this.currentPageIndex);
    if (atEnd && !this.layout && pageIdx === this.currentPageIndex &&
        this.highlightTarget?.page !== pageIdx) {
      this.scrollToPageEnd();
    }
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
    adoptedPrefetch?: PrefetchEntry,
    swap?: PaginatedSwapContext,
  ): void {
    const imageW = rasterWidth(this.pageWidth(pageIdx), this.dpr);
    const img = readyImage ?? adoptedPrefetch?.img ?? document.createElement('img');
    img.alt = t('第 {0} 页', pageIdx + 1);
    img.decoding = 'async';
    img.fetchPriority = !this.layout || pageIdx === this.currentPageIndex ? 'high' : 'auto';
    img.draggable = false;
    img.className = 'block h-full w-full object-contain pointer-events-none';
    img.style.visibility = '';

    slot.replaceChildren(img);
    if (readyImage) {
      img.dataset.loaded = 'true';
    } else if (adoptedPrefetch) {
      this.adoptPrefetchImage(slot, adoptedPrefetch, pageIdx, swap);
    } else {
      this.loadPageImage(slot, img, pageIdx, this.imageUrl(pageIdx, imageW), swap);
    }
    const deferTextLayer = Boolean(
      swap?.pendingSwap &&
      text === undefined &&
      !this.loadedTexts.has(pageIdx) &&
      !this.pendingTextFetches.has(pageIdx),
    );
    if (this.manifest.format !== 'cbz' && !deferTextLayer) {
      this.mountTextLayer(slot, pageIdx, text);
    }

    if (readyImage) this.warmNeighbors(pageIdx);
  }

  private warmNeighbors(index: number): void {
    if (this.destroyed || this.layout || this.textMode || this.loading.size ||
        this.upgradeLoads.size || !this.budget.neighbors || !this.totalPages) {
      if (this.layout || this.textMode || !this.budget.neighbors) this.clearPrefetches();
      return;
    }
    const current = rasterWidth(this.pageWidth(index), this.dpr);
    let remaining = this.budget.bytes - decodedBytes(this.manifest, index, current);
    const targets = new Map<number, string>();
    for (const candidate of [index + 1, index - 1]) {
      if (targets.size >= this.budget.neighbors) break;
      if (candidate < 0 || candidate >= this.totalPages || candidate === index) continue;
      const width = rasterWidth(this.pageWidth(candidate), this.dpr);
      const cost = decodedBytes(this.manifest, candidate, width);
      if (cost > remaining) continue;
      remaining -= cost;
      targets.set(candidate, this.imageUrl(candidate, width));
    }
    for (const [page, entry] of this.prefetches) {
      const wanted = targets.get(page);
      if (!wanted || entry.failed || entry.src !== wanted) {
        entry.cancel();
        this.prefetches.delete(page);
      }
    }
    for (const [page, src] of targets) {
      if (!this.prefetches.has(page)) {
        this.prefetches.set(page, this.createPrefetch(page, src));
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

  private finalizeLoadedImage(
    slot: HTMLDivElement,
    img: HTMLImageElement,
    pageIdx: number,
    swap?: PaginatedSwapContext,
  ): void {
    if (this.destroyed || this.pageSlots.get(pageIdx) !== slot) return;
    if (!this.layout && swap && swap.generation !== this.turnGeneration) return;
    img.dataset.loaded = 'true';
    if (!this.layout && swap?.pendingSwap) {
      slot.style.opacity = '';
      slot.style.pointerEvents = '';
      slot.style.zIndex = '';
      this.applyPageTransition(slot, swap.direction);
      this.clearOutgoing(true);
      this.scrollEl.scrollLeft = 0;
      this.scrollEl.scrollTop = swap.atEnd ? this.maxScrollTop() : 0;
    }
    const existingTextLayer = slot.querySelector<HTMLDivElement>('.zr-pdf-text-layer');
    if (this.manifest.format !== 'cbz' && !existingTextLayer) {
      this.mountTextLayer(slot, pageIdx);
    } else if (!this.layout && swap?.pendingSwap && existingTextLayer &&
        this.highlightTarget?.page === pageIdx && this.highlightTarget.block !== undefined) {
      existingTextLayer
        .querySelector(`[data-zr-block="${this.highlightTarget.block}"]`)
        ?.scrollIntoView?.({ block: 'center' });
    }
    this.reportLoadedPage(pageIdx);
    this.warmNeighbors(pageIdx);
    this.pumpImages();
  }

  private finalizeFailedImage(
    slot: HTMLDivElement,
    img: HTMLImageElement,
    pageIdx: number,
    swap?: PaginatedSwapContext,
  ): void {
    if (this.destroyed || this.pageSlots.get(pageIdx) !== slot) return;
    if (!this.layout && swap?.pendingSwap) {
      slot.style.opacity = '';
      slot.style.pointerEvents = '';
      slot.style.zIndex = '';
      this.clearOutgoing(false);
    }
    this.pumpImages();
    img.style.visibility = 'hidden';
    img.removeAttribute('src');
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'zr-pdf-retry absolute inset-0 z-10 m-auto size-fit rounded border border-border bg-popover px-3 py-2 text-sm text-popover-foreground shadow-sm';
    retry.title = t('重新加载页面');
    retry.dataset.readerInteractive = 'true';
    retry.textContent = t('第 {0} 页加载失败，点击重试', pageIdx + 1);
    retry.addEventListener('click', () => this.loadPageImage(slot, img, pageIdx,
      this.imageUrl(pageIdx, rasterWidth(this.pageWidth(pageIdx), this.dpr))));
    slot.append(retry);
  }

  private adoptPrefetchImage(
    slot: HTMLDivElement,
    entry: PrefetchEntry,
    pageIdx: number,
    swap?: PaginatedSwapContext,
  ): void {
    const { img } = entry;
    slot.querySelector('.zr-pdf-retry')?.remove();
    delete img.dataset.loaded;
    img.style.visibility = '';
    this.loading.add(img);
    this.activeLoadCancels.set(img, entry.cancel);
    entry.onReady = () => {
      this.loading.delete(img);
      this.activeLoadCancels.delete(img);
      this.finalizeLoadedImage(slot, img, pageIdx, swap);
    };
    entry.onFail = () => {
      this.loading.delete(img);
      this.activeLoadCancels.delete(img);
      this.finalizeFailedImage(slot, img, pageIdx, swap);
    };
  }

  private upgradePageImage(
    slot: HTMLDivElement,
    currentImg: HTMLImageElement,
    pageIdx: number,
    src: string,
  ): void {
    const existing = this.upgradeLoads.get(slot);
    if (existing) {
      if (existing.src === src) return;
      this.cancelUpgrade(slot);
    }
    const nextImg = document.createElement('img');
    nextImg.alt = currentImg.alt;
    nextImg.decoding = 'async';
    nextImg.draggable = false;
    nextImg.className = currentImg.className;

    let cancelled = false;
    const upgrade: UpgradeLoad = {
      src,
      img: nextImg,
      cancel: () => {
        if (cancelled) return;
        cancelled = true;
        this.imageQueue.delete(nextImg);
        this.loading.delete(nextImg);
        nextImg.onload = nextImg.onerror = null;
        nextImg.removeAttribute('src');
      },
    };
    const done = () => {
      if (cancelled || this.destroyed || this.upgradeLoads.get(slot) !== upgrade ||
          this.pageSlots.get(pageIdx) !== slot) {
        upgrade.cancel();
        return;
      }
      this.loading.delete(nextImg);
      this.upgradeLoads.delete(slot);
      nextImg.onload = nextImg.onerror = null;
      nextImg.dataset.loaded = 'true';
      if (currentImg.parentElement === slot) {
        currentImg.replaceWith(nextImg);
        currentImg.onload = currentImg.onerror = null;
        currentImg.removeAttribute('src');
      } else {
        nextImg.removeAttribute('src');
      }
      this.warmNeighbors(pageIdx);
      this.pumpImages();
    };
    const fail = () => {
      if (cancelled) return;
      cancelled = true;
      this.loading.delete(nextImg);
      if (this.upgradeLoads.get(slot) === upgrade) this.upgradeLoads.delete(slot);
      nextImg.onload = nextImg.onerror = null;
      nextImg.removeAttribute('src');
      this.pumpImages();
    };
    nextImg.onload = () => {
      if (cancelled) return;
      if (nextImg.decode) void nextImg.decode().then(done, fail);
      else done();
    };
    nextImg.onerror = fail;
    this.upgradeLoads.set(slot, upgrade);
    this.imageQueue.set(nextImg, src);
    this.pumpImages();
  }

  private loadPageImage(
    slot: HTMLDivElement,
    img: HTMLImageElement,
    pageIdx: number,
    src: string,
    swap?: PaginatedSwapContext,
  ): void {
    if (this.loading.delete(img)) img.removeAttribute('src');
    slot.querySelector('.zr-pdf-retry')?.remove();
    delete img.dataset.loaded;
    img.style.visibility = '';
    const loaded = () => {
      if (img.onload !== onLoad) return;
      this.loading.delete(img);
      img.onload = img.onerror = null;
      this.finalizeLoadedImage(slot, img, pageIdx, swap);
    };
    const onLoad = () => {
      if (img.decode) void img.decode().then(loaded, failed);
      else loaded();
    };
    const failed = () => {
      if (img.onload !== onLoad) return;
      this.loading.delete(img);
      img.onload = img.onerror = null;
      this.finalizeFailedImage(slot, img, pageIdx, swap);
    };
    img.onload = onLoad;
    img.onerror = failed;
    this.imageQueue.set(img, src);
    this.pumpImages();
  }

  private pumpImages() {
    for (const [image, src] of this.imageQueue) {
      if (this.loading.size >= this.budget.concurrency) break;
      this.imageQueue.delete(image);
      this.loading.add(image);
      image.src = src;
    }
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
      el.style.setProperty('--zr-h', String(span.height));
      fragment.append(el);
    }
    container.replaceChildren(fragment);
    if (target?.block !== undefined && this.currentPageIndex === pageIdx && this.theme.flow === 'paginated') {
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
    if (this.destroyed || !this.totalPages) throw new Error(t('无法加载页面'));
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
      } else if (!this.hasNavigated && this.manifest.format !== 'cbz' && !this.loadedTexts.has(clamped)) {
        // Parallelize first open. Later jumps let mountTextLayer fetch text after
        // the image is ready, so superseded jumps never compete for PDF workers.
        void this.startPageTextFetch(clamped, requestSignal);
      }
      requestSignal.throwIfAborted();
      if (highlightBlock !== undefined && !pageText?.spans.some((span) => span.index === highlightBlock)) {
        throw new Error(t('无法加载 PDF 匹配位置'));
      }
      if (pageText) this.cachePageText(clamped, pageText);
      const hasText = this.textMode && pageText?.spans.some((span) => span.text.trim());
      const expectedSrc = this.imageUrl(clamped, rasterWidth(this.pageWidth(clamped), this.dpr));
      const existingSlot = this.pageSlots.get(clamped);
      const existingImg = existingSlot?.querySelector<HTMLImageElement>('img');
      const canReuseMountedImage = Boolean(
        !hasText &&
        existingSlot &&
        !existingSlot.querySelector('.zr-pdf-retry') &&
        existingSlot.dataset.zrPdfText !== 'ready' &&
        existingImg?.dataset.loaded === 'true' &&
        existingImg.getAttribute('src') === expectedSrc &&
        (this.layout || (clamped === this.currentPageIndex && !this.outgoingSlot)),
      );
      if (canReuseMountedImage && existingSlot) {
        this.reuseMountedPage(clamped, existingSlot, highlight, pageText);
        return;
      }
      const readyImage = hasText ? undefined : await this.preparePageImage(clamped, requestSignal);
      requestSignal.throwIfAborted();
      // A scrolled target may already contain a placeholder or an image that failed.
      const slot = this.pageSlots.get(clamped);
      if (slot) this.evict(clamped, slot);
      this.commitPage(clamped, highlight, readyImage);
    } finally {
      signal.removeEventListener('abort', onAbort);
      if (this.pageJump === controller) this.pageJump = null;
      if (!this.destroyed) this.pumpImages();
    }
  }

  private reuseMountedPage(
    clamped: number,
    slot: HTMLDivElement,
    highlight?: ParsedPagedLocator | null,
    pageText?: RenderedPDFPageText | null,
  ): void {
    this.hasNavigated = true;
    this.currentPageIndex = clamped;
    this.highlightTarget = highlight ?? null;
    this.removeHighlightClasses();
    if (this.layout) {
      this.position(this.layout.tops[clamped]);
      this.renderWindow();
    }
    if (slot.dataset.zrPdfText === 'ready') {
      this.updateReflowHighlight(slot, clamped, true);
    } else {
      const textLayer = slot.querySelector<HTMLDivElement>('.zr-pdf-text-layer');
      if (textLayer) {
        const resolvedText = pageText ?? this.loadedTexts.get(clamped);
        const renderedNow = textLayer.children.length === 0 && Boolean(resolvedText);
        if (renderedNow && resolvedText) {
          this.renderTextLayer(textLayer, clamped, resolvedText);
        } else {
          this.updateTextLayerHighlight(textLayer, clamped);
        }
        if (
          highlight?.page === clamped &&
          highlight.block !== undefined &&
          !(renderedNow && this.theme.flow === 'paginated')
        ) {
          textLayer.querySelector(`[data-zr-block="${highlight.block}"]`)?.scrollIntoView?.({ block: 'center' });
        }
      }
    }
    this.reportLoadedPage(clamped);
    this.warmNeighbors(clamped);
  }

  private pauseSpeculativeLoad(exceptImg: HTMLImageElement): void {
    const candidates = Array.from(this.loading).filter((el) => el !== exceptImg);
    const last = candidates.at(-1);
    if (!last) return;
    for (const [slot, upgrade] of this.upgradeLoads) {
      if (upgrade.img === last) {
        const previous = upgrade.src;
        const currentImg = slot.querySelector<HTMLImageElement>('img');
        const pageIdx = Number(slot.dataset.pageIndex);
        this.cancelUpgrade(slot);
        if (currentImg && Number.isFinite(pageIdx)) {
          this.upgradePageImage(slot, currentImg, pageIdx, previous);
        }
        return;
      }
    }
    const slot = last.parentElement as HTMLDivElement | null;
    if (!slot || slot.dataset.pageIndex === undefined) return;
    const pageIdx = Number(slot.dataset.pageIndex);
    const previous = last.getAttribute('src');
    if (!previous) return;
    const replacement = last.cloneNode(false) as HTMLImageElement;
    this.loading.delete(last);
    const cancelAdopted = this.activeLoadCancels.get(last);
    if (cancelAdopted) {
      this.activeLoadCancels.delete(last);
      cancelAdopted();
    } else {
      last.onload = last.onerror = null;
    }
    replacement.removeAttribute('src');
    last.replaceWith(replacement);
    last.removeAttribute('src');
    this.loadPageImage(slot, replacement, pageIdx, previous);
  }

  private preparePageImage(pageIndex: number, signal: AbortSignal): Promise<HTMLImageElement> {
    const width = rasterWidth(this.pageWidth(pageIndex), this.dpr);
    const src = this.imageUrl(pageIndex, width);
    const prefetched = this.takePrefetch(pageIndex, src);
    if (prefetched?.ready) {
      prefetched.img.fetchPriority = 'high';
      return Promise.resolve(prefetched.img);
    }
    this.prunePrefetches(false);
    return new Promise((resolve, reject) => {
      const img = prefetched ? prefetched.img : document.createElement('img');
      img.decoding = 'async';
      img.fetchPriority = 'high';
      const timeout = setTimeout(fail, 30_000);
      const cleanup = () => {
        this.loading.delete(img);
        clearTimeout(timeout);
        if (prefetched) {
          prefetched.onReady = prefetched.onFail = undefined;
        } else {
          img.onload = null;
          img.onerror = null;
        }
        signal.removeEventListener('abort', abort);
      };
      function fail() {
        cleanup();
        if (prefetched) prefetched.cancel();
        else img.removeAttribute('src');
        reject(new Error(t('第 {0} 页加载失败', pageIndex + 1)));
      }
      function abort() {
        cleanup();
        if (prefetched) prefetched.cancel();
        else img.removeAttribute('src');
        reject(signal.reason);
      }
      signal.addEventListener('abort', abort, { once: true });
      this.loading.add(img);
      if (prefetched) {
        prefetched.onReady = () => {
          cleanup();
          resolve(img);
        };
        prefetched.onFail = fail;
      } else {
        img.onload = () => {
          const ready = () => {
            cleanup();
            resolve(img);
          };
          if (img.decode) void img.decode().then(ready, fail);
          else ready();
        };
        img.onerror = fail;
        img.src = src;
      }
      // A slow speculative neighbor must not block an explicit jump. Resume on
      // cancellation, or discard the old slot once the new page is committed.
      if (this.loading.size > this.budget.concurrency) {
        this.pauseSpeculativeLoad(img);
      }
    });
  }

  goToPage(
    pageIndex: number,
    highlight?: ParsedPagedLocator | null,
    options?: { atEnd?: boolean },
  ): void {
    this.pageJump?.abort();
    this.commitPage(pageIndex, highlight, undefined, Boolean(options?.atEnd));
  }

  private removeHighlightClasses(): void {
    for (const el of this.pagesWrapperEl.querySelectorAll('.zr-pdf-image-highlight, .zr-pdf-reflow-highlight')) {
      el.classList.remove('zr-pdf-image-highlight', 'zr-pdf-reflow-highlight');
    }
  }

  private commitPage(
    pageIndex: number,
    highlight?: ParsedPagedLocator | null,
    readyImage?: HTMLImageElement,
    atEnd = false,
  ): void {
    if (this.destroyed || this.manifest.sections.length === 0) return;
    const wasNavigated = this.hasNavigated;
    this.hasNavigated = true;
    const previousPage = this.currentPageIndex;
    const clamped = clamp(pageIndex, 0, this.manifest.sections.length - 1);
    const originPage = this.outgoingPageIndex ?? previousPage;
    const direction: PageDirection = clamped > originPage
      ? 'next'
      : clamped < originPage
        ? 'prev'
        : 'same';
    this.currentPageIndex = clamped;
    this.highlightTarget = highlight ?? null;

    if (this.theme.flow === 'paginated') {
      const expectedSrc = this.imageUrl(clamped, rasterWidth(this.pageWidth(clamped), this.dpr));
      const existingSlot = this.pageSlots.get(clamped);
      const existingImg = existingSlot?.querySelector<HTMLImageElement>('img');
      if (wasNavigated && !readyImage && existingSlot && !existingSlot.querySelector('.zr-pdf-retry')) {
        const matchingText = this.textMode && existingSlot.dataset.zrPdfText === 'ready';
        const matchingImage = !this.textMode &&
          existingSlot.dataset.zrPdfText !== 'ready' &&
          existingImg?.dataset.loaded === 'true' &&
          existingImg.getAttribute('src') === expectedSrc;
        if ((matchingText || matchingImage) && !this.outgoingSlot) {
          this.reuseMountedPage(clamped, existingSlot, highlight);
          return;
        }
        if (!this.textMode && existingImg &&
            (this.loading.has(existingImg) || this.imageQueue.has(existingImg)) &&
            (this.imageQueue.get(existingImg) ?? existingImg.getAttribute('src')) === expectedSrc) {
          return;
        }
      }

      let resolvedImage = readyImage;
      let adoptedPrefetch: PrefetchEntry | undefined;
      if (!resolvedImage && !this.textMode) {
        if (this.outgoingSlot && this.outgoingPageIndex === clamped) {
          const outImg = this.outgoingSlot.querySelector<HTMLImageElement>('img');
          if (outImg?.dataset.loaded === 'true' && outImg.getAttribute('src') === expectedSrc) {
            outImg.remove();
            resolvedImage = outImg;
            this.clearOutgoing(false);
          }
        }
        if (!resolvedImage) {
          const entry = this.takePrefetch(clamped, expectedSrc);
          if (entry?.ready) resolvedImage = entry.img;
          else if (entry) adoptedPrefetch = entry;
        }
      }

      const generation = ++this.turnGeneration;
      if (resolvedImage || this.textMode) {
        for (const [index, slot] of this.pageSlots) {
          this.evict(index, slot, !this.textMode && Math.abs(index - clamped) === 1);
        }
        this.clearOutgoing(!this.textMode);
        this.scrollEl.scrollTop = 0;
        this.scrollEl.scrollLeft = 0;
        this.mountPage(clamped, resolvedImage, undefined, undefined, atEnd);
        if (atEnd && !this.textMode) {
          this.scrollToPageEnd();
        }
        const slot = this.pageSlots.get(clamped)!;
        this.applyPageTransition(slot, direction);
      } else {
        this.prunePrefetches(false);
        if (!this.outgoingSlot) {
          for (const [index, slot] of this.pageSlots) {
            const loadedImg = slot.querySelector<HTMLImageElement>('img');
            if (slot.dataset.zrPdfText !== 'ready' && !slot.querySelector('.zr-pdf-retry') &&
                loadedImg?.dataset.loaded === 'true') {
              this.demoteToOutgoing(index, slot);
              break;
            }
          }
        }
        for (const [index, slot] of this.pageSlots) this.evict(index, slot);
        this.enforcePrefetchBudget(
          this.outgoingPageIndex !== null ? [this.outgoingPageIndex, clamped] : [clamped],
        );
        const pendingSwap = Boolean(this.outgoingSlot);
        this.pendingSwapAtEnd = pendingSwap && atEnd;
        if (!pendingSwap) {
          this.scrollEl.scrollTop = 0;
          this.scrollEl.scrollLeft = 0;
        }
        this.mountPage(clamped, undefined, adoptedPrefetch, {
          pendingSwap,
          direction,
          generation,
          atEnd,
        });
        const slot = this.pageSlots.get(clamped)!;
        if (!pendingSwap) {
          if (atEnd) this.scrollToPageEnd();
          this.applyPageTransition(slot, direction);
        }
      }
    } else {
      this.removeHighlightClasses();
      const wasMounted = this.pageSlots.has(clamped);
      this.position(this.layout!.tops[clamped]);
      this.renderWindow(clamped, readyImage);
      const slot = this.pageSlots.get(clamped);
      if (slot) {
        const destination = highlight?.page === clamped && highlight.block !== undefined
          ? slot.querySelector(`.zr-pdf-text-layer span[data-zr-block="${highlight.block}"]`) : null;
        if (destination) destination.scrollIntoView?.({ block: 'center' });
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
    if (!this.outgoingSlot && this.scrollViewport(1)) return true;
    if (this.currentPageIndex + 1 >= this.manifest.sections.length) return false;
    this.goToPage(this.currentPageIndex + 1);
    return true;
  }

  prev(): boolean {
    if (this.theme.flow === 'scrolled') return this.scrollViewport(-1);
    if (!this.outgoingSlot && this.scrollViewport(-1)) return true;
    if (this.currentPageIndex <= 0) return false;
    this.goToPage(this.currentPageIndex - 1, undefined, { atEnd: true });
    return true;
  }

  private maxScrollTop(): number {
    return Math.max(0, this.scrollEl.scrollHeight - this.scrollEl.clientHeight);
  }

  private scrollToPageEnd(): void {
    const max = this.maxScrollTop();
    if (max > 0) this.scrollEl.scrollTop = max;
  }

  private scrollViewport(direction: -1 | 1): boolean {
    const lineHeight = this.textMode ? this.theme.fontSize * this.theme.lineHeight : 0;
    if (!scrollReaderViewport(this.scrollEl, direction, lineHeight)) return false;
    this.pageJump?.abort();
    return true;
  }

  private handleScroll = (): void => {
    if (this.destroyed || !this.hasNavigated || this.theme.flow !== 'scrolled') return;
    if (this.scrollFrame !== null) return;
    this.scrollFrame = window.requestAnimationFrame(() => {
      this.scrollFrame = null;
      const layout = this.layout;
      if (!layout || this.destroyed) return;
      const { scrollTop, clientHeight, scrollHeight } = this.scrollEl;
      if (scrollTop === this.positionedTop) return;
      this.positionedTop = null;
      const index = scrollTop <= 0 ? 0 : scrollTop + clientHeight >= scrollHeight - 1
        ? this.totalPages - 1 : layout.pageAt(scrollTop + clientHeight * 0.35 - this.paddingTop);
      const changed = index !== this.currentPageIndex;
      if (changed) {
        this.pageJump?.abort();
        this.currentPageIndex = index;
      }
      this.renderWindow(undefined, undefined, scrollTop, clientHeight);
      if (changed) this.reportLoadedPage(index);
    });
  };

  getBookmarkExcerpt(): string {
    const loaded = this.loadedTexts.get(this.currentPageIndex);
    if (loaded?.spans.length) {
      const combined = loaded.spans.map((s) => s.text).join(' ');
      const normalized = normalizeBookmarkExcerpt(combined);
      if (normalized) return normalized;
    }
    return t('第 {0} 页', this.currentPageIndex + 1);
  }

  private emitRelocate(): void {
    const total = Math.max(1, this.manifest.sections.length);
    const pct =
      total === 1
        ? 0
        : Math.round((this.currentPageIndex / (total - 1)) * 1000) / 10;
    const cfi = formatPagedLocator(this.currentPageIndex);
    const percentage = clamp(pct, 0, 100);
    const pageLabel = t('第 {0}/{1} 页', this.currentPageIndex + 1, total);
    const signature = `${this.currentPageIndex}|${cfi}|${percentage}|${pageLabel}`;
    if (signature === this.lastRelocateSignature) return;
    this.lastRelocateSignature = signature;
    this.callbacks.onRelocate({
      pageIndex: this.currentPageIndex,
      cfi,
      percentage,
      pageLabel,
      excerpt: this.getBookmarkExcerpt(),
    });
  }

  destroy(): void {
    this.destroyed = true;
    this.lastRelocateSignature = null;
    this.pageJump?.abort();
    this.clearPages();
    this.reducedMotionQuery?.removeEventListener?.('change', this.handleReducedMotionChange);
    this.reducedMotionQuery = null;
    this.textObserver?.disconnect();
    window.removeEventListener('resize', this.scheduleResize);
    this.cancelScheduledResize();
    this.resizeObserver?.disconnect();
    this.unbindControls?.();
    this.unbindControls = undefined;
    this.scrollEl.removeEventListener('scroll', this.handleScroll);
    this.scrollEl.removeEventListener('wheel', this.handleWheelZoom);
    this.host.remove();
  }
}
