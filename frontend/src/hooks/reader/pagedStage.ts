import { api } from '@/lib/api';
import { formatPagedLocator, type ParsedPagedLocator } from '@/lib/reader-locator';
import { clamp, normalizeBookmarkExcerpt } from '@/lib/reader-page';
import type { ReaderTheme } from '@/hooks/useReaderTheme';
import type { BookManifest, RenderedPDFPageText } from '@/lib/types';
import type { ReaderBindTarget } from '@/hooks/useReaderControls';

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
  fetchPageText: (pageIndex: number) => Promise<RenderedPDFPageText | null>;
  onRelocate: (detail: PagedRelocateDetail) => void;
}

const PDF_ZOOM_STEPS = [1, 1.25, 1.5, 2, 2.5];

export class PagedPDFStage {
  readonly host: HTMLDivElement;

  private readonly scrollEl: HTMLDivElement;
  private readonly pagesWrapperEl: HTMLDivElement;
  private readonly zoomBarEl: HTMLDivElement;
  private readonly zoomLabelEl: HTMLSpanElement;

  private readonly bookId: string;
  private readonly manifest: BookManifest;
  private readonly callbacks: PagedStageCallbacks;

  private theme: ReaderTheme;
  private currentPageIndex = 0;
  private zoomScale = 1;
  private destroyed = false;
  private highlightTarget: ParsedPagedLocator | null = null;

  private pageSlots = new Map<number, HTMLDivElement>();
  private mountedPages = new Set<number>();
  private loadedTexts = new Map<number, RenderedPDFPageText>();
  private intersectionObserver: IntersectionObserver | null = null;
  private unbindControls: (() => void) | undefined;
  private scrollTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(container: HTMLElement, callbacks: PagedStageCallbacks) {
    this.bookId = callbacks.bookId;
    this.manifest = callbacks.manifest;
    this.callbacks = callbacks;
    this.theme = callbacks.theme;

    this.host = document.createElement('div');
    this.host.dataset.zrReader = 'paged';
    this.host.className = 'relative h-full w-full overflow-hidden';

    this.scrollEl = document.createElement('div');
    this.scrollEl.className =
      'zr-pdf-scroll h-full w-full overflow-auto px-3 py-4 sm:px-6';
    this.scrollEl.tabIndex = -1;

    this.pagesWrapperEl = document.createElement('div');
    this.pagesWrapperEl.className = 'mx-auto flex flex-col items-center gap-4';

    this.zoomBarEl = document.createElement('div');
    this.zoomBarEl.dataset.readerInteractive = 'true';
    this.zoomBarEl.className =
      'fixed bottom-12 right-4 z-30 flex items-center gap-1 rounded-full border border-black/15 bg-white/90 px-2 py-1 text-xs text-neutral-800 shadow-sm backdrop-blur-sm dark:border-white/15 dark:bg-neutral-900/90 dark:text-neutral-100';

    const zoomOutBtn = document.createElement('button');
    zoomOutBtn.type = 'button';
    zoomOutBtn.setAttribute('aria-label', '缩小页面');
    zoomOutBtn.className = 'px-1.5 py-0.5 font-semibold cursor-pointer';
    zoomOutBtn.textContent = '−';
    zoomOutBtn.addEventListener('click', () => this.stepZoom(-1));

    this.zoomLabelEl = document.createElement('span');
    this.zoomLabelEl.className = 'min-w-10 text-center font-mono tabular-nums';
    this.zoomLabelEl.textContent = '100%';

    const zoomInBtn = document.createElement('button');
    zoomInBtn.type = 'button';
    zoomInBtn.setAttribute('aria-label', '放大页面');
    zoomInBtn.className = 'px-1.5 py-0.5 font-semibold cursor-pointer';
    zoomInBtn.textContent = '+';
    zoomInBtn.addEventListener('click', () => this.stepZoom(1));

    this.zoomBarEl.append(zoomOutBtn, this.zoomLabelEl, zoomInBtn);

    this.scrollEl.append(this.pagesWrapperEl);
    this.host.append(this.scrollEl, this.zoomBarEl);
    container.replaceChildren(this.host);

    this.unbindControls = this.callbacks.bindReaderDocument(this.host);
    this.scrollEl.addEventListener('scroll', this.handleScroll, { passive: true });
    this.rebuildMode();
  }

  get pageIndex(): number {
    return this.currentPageIndex;
  }

  get totalPages(): number {
    return this.manifest.sections.length;
  }

  applyTheme(theme: ReaderTheme): void {
    const flowChanged = theme.flow !== this.theme.flow;
    this.theme = theme;
    if (flowChanged) {
      this.rebuildMode();
      this.goToPage(this.currentPageIndex, this.highlightTarget);
    }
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
    const prevScrollRatio =
      this.theme.flow === 'scrolled' && this.scrollEl.scrollHeight > 0
        ? this.scrollEl.scrollTop / this.scrollEl.scrollHeight
        : null;
    this.zoomScale = nextScale;
    this.zoomLabelEl.textContent = `${Math.round(this.zoomScale * 100)}%`;
    this.refreshMountedPageSizes();
    if (prevScrollRatio !== null && this.scrollEl.scrollHeight > 0) {
      this.scrollEl.scrollTop = Math.round(prevScrollRatio * this.scrollEl.scrollHeight);
    }
  }

  private computeTargetPageWidth(sectionWidth = 612): number {
    const containerW = this.host.getBoundingClientRect().width || window.innerWidth || 960;
    const baseW = Math.min(Math.max(280, containerW - 32), Math.max(sectionWidth * 1.35, 860));
    return Math.round(baseW * this.zoomScale);
  }

  private rebuildMode(): void {
    this.intersectionObserver?.disconnect();
    this.intersectionObserver = null;
    this.pageSlots.clear();
    this.mountedPages.clear();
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

      for (const sec of this.manifest.sections) {
        const slot = this.createPageSlot(sec.index, sec.width || 612, sec.height || 792);
        this.pageSlots.set(sec.index, slot);
        this.pagesWrapperEl.append(slot);
        this.intersectionObserver?.observe(slot);
      }
    }
  }

  private createPageSlot(pageIdx: number, ptW: number, ptH: number): HTMLDivElement {
    const slot = document.createElement('div');
    slot.dataset.pageIndex = String(pageIdx);
    slot.className =
      'zr-pdf-page relative overflow-hidden rounded-sm bg-white shadow-md select-text';
    const w = this.computeTargetPageWidth(ptW);
    const ratio = ptW > 0 && ptH > 0 ? ptW / ptH : 612 / 792;
    slot.style.width = `${w}px`;
    slot.style.aspectRatio = `${ratio}`;
    return slot;
  }

  private refreshMountedPageSizes(): void {
    const imageW = this.zoomScale > 1.25 ? 2000 : 1200;
    for (const [pageIdx, slot] of this.pageSlots) {
      const sec = this.manifest.sections[pageIdx];
      const w = this.computeTargetPageWidth(sec?.width || 612);
      slot.style.width = `${w}px`;
      const img = slot.querySelector('img');
      if (img) {
        const nextSrc = api.getBookPDFPageImageUrl(this.bookId, pageIdx, imageW);
        if (img.getAttribute('src') !== nextSrc) {
          this.loadPageImage(slot, img, pageIdx, nextSrc);
        }
      }
    }
  }

  private pruneOffscreenPages(anchorPage: number): void {
    if (this.theme.flow !== 'scrolled' || this.mountedPages.size <= 12) return;
    for (const mountedIdx of Array.from(this.mountedPages)) {
      if (Math.abs(mountedIdx - anchorPage) > 6) {
        this.pageSlots.get(mountedIdx)?.replaceChildren();
        this.mountedPages.delete(mountedIdx);
      }
    }
  }

  private mountPageContent(pageIdx: number): void {
    if (this.destroyed || this.mountedPages.has(pageIdx)) return;
    const slot = this.pageSlots.get(pageIdx);
    if (!slot) return;
    this.mountedPages.add(pageIdx);
    this.pruneOffscreenPages(this.currentPageIndex);

    const imageW = this.zoomScale > 1.25 ? 2000 : 1200;
    const img = document.createElement('img');
    img.alt = `第 ${pageIdx + 1} 页`;
    img.decoding = 'async';
    img.draggable = false;
    img.className = 'block h-full w-full object-contain pointer-events-none';

    const textLayer = document.createElement('div');
    textLayer.className = 'zr-pdf-text-layer absolute inset-0 overflow-hidden';

    slot.replaceChildren(img, textLayer);
    this.loadPageImage(slot, img, pageIdx, api.getBookPDFPageImageUrl(this.bookId, pageIdx, imageW));

    void this.callbacks.fetchPageText(pageIdx).then((pageText) => {
      if (this.destroyed || !pageText || this.pageSlots.get(pageIdx) !== slot ||
        textLayer.parentElement !== slot) return;
      if (this.loadedTexts.has(pageIdx)) this.loadedTexts.delete(pageIdx);
      this.loadedTexts.set(pageIdx, pageText);
      while (this.loadedTexts.size > 24) {
        const oldest = this.loadedTexts.keys().next().value;
        if (oldest !== undefined) this.loadedTexts.delete(oldest);
        else break;
      }
      this.renderTextLayer(textLayer, pageIdx, pageText);
      this.reportLoadedPage(pageIdx);
    });

    // Warm next page image silently.
    if (pageIdx + 1 < this.manifest.sections.length && typeof Image !== 'undefined') {
      const pre = new Image();
      pre.src = api.getBookPDFPageImageUrl(this.bookId, pageIdx + 1, imageW);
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
      retry.className = 'zr-pdf-retry absolute inset-0 z-10 m-auto size-fit rounded border bg-white px-3 py-2 text-sm text-neutral-800';
      retry.dataset.readerInteractive = 'true';
      retry.textContent = `第 ${pageIdx + 1} 页加载失败，点击重试`;
      retry.addEventListener('click', () => this.loadPageImage(slot, img, pageIdx, src));
      slot.append(retry);
    };
    img.src = src;
  }

  private reportLoadedPage(pageIdx: number): void {
    const img = this.pageSlots.get(pageIdx)?.querySelector('img');
    if (pageIdx === this.currentPageIndex && img?.dataset.loaded === 'true') {
      this.emitRelocate();
    }
  }

  private renderTextLayer(
    container: HTMLDivElement,
    pageIdx: number,
    pageText: RenderedPDFPageText,
  ): void {
    container.replaceChildren();
    const highlightedBlock =
      this.highlightTarget?.page === pageIdx ? this.highlightTarget.block : undefined;

    for (const span of pageText.spans) {
      const el = document.createElement('span');
      el.dataset.zrBlock = String(span.index);
      el.textContent = span.text;
      el.style.position = 'absolute';
      el.style.left = `${span.left * 100}%`;
      el.style.top = `${span.top * 100}%`;
      el.style.width = `${Math.max(span.width * 100, 1)}%`;
      el.style.height = `${Math.max(span.height * 100, 1)}%`;
      el.style.color = 'transparent';
      el.style.whiteSpace = 'pre';
      el.style.lineHeight = '1';
      el.style.userSelect = 'text';
      if (highlightedBlock !== undefined && span.index === highlightedBlock) {
        el.style.background = 'rgba(250, 204, 21, 0.42)';
        el.style.borderRadius = '2px';
      }
      container.append(el);
    }
  }

  goToPage(pageIndex: number, highlight?: ParsedPagedLocator | null): void {
    if (this.destroyed || this.manifest.sections.length === 0) return;
    const clamped = clamp(pageIndex, 0, this.manifest.sections.length - 1);
    this.currentPageIndex = clamped;
    this.highlightTarget = highlight ?? null;

    if (this.theme.flow === 'paginated') {
      this.pageSlots.clear();
      this.mountedPages.clear();
      const sec = this.manifest.sections[clamped];
      const slot = this.createPageSlot(clamped, sec?.width || 612, sec?.height || 792);
      this.pageSlots.set(clamped, slot);
      this.pagesWrapperEl.replaceChildren(slot);
      this.mountPageContent(clamped);
      this.scrollEl.scrollTop = 0;
    } else {
      const slot = this.pageSlots.get(clamped);
      this.mountPageContent(clamped);
      if (clamped + 1 < this.manifest.sections.length) this.mountPageContent(clamped + 1);
      if (clamped > 0) this.mountPageContent(clamped - 1);
      if (slot) {
        slot.scrollIntoView?.({ block: 'start' });
        const loaded = this.loadedTexts.get(clamped);
        const textLayer = slot.querySelector('.zr-pdf-text-layer') as HTMLDivElement | null;
        if (loaded && textLayer) {
          this.renderTextLayer(textLayer, clamped, loaded);
        }
      }
    }

    this.reportLoadedPage(clamped);
  }

  clearHighlight(): void {
    this.highlightTarget = null;
    for (const [pageIdx, slot] of this.pageSlots) {
      const loaded = this.loadedTexts.get(pageIdx);
      const textLayer = slot.querySelector('.zr-pdf-text-layer') as HTMLDivElement | null;
      if (loaded && textLayer) {
        this.renderTextLayer(textLayer, pageIdx, loaded);
      }
    }
  }

  next(): boolean {
    if (this.currentPageIndex + 1 >= this.manifest.sections.length) return false;
    this.goToPage(this.currentPageIndex + 1);
    return true;
  }

  prev(): boolean {
    if (this.currentPageIndex <= 0) return false;
    this.goToPage(this.currentPageIndex - 1);
    return true;
  }

  private handleScroll = (): void => {
    if (this.destroyed || this.theme.flow !== 'scrolled') return;
    if (this.scrollTimer !== null) clearTimeout(this.scrollTimer);
    this.scrollTimer = setTimeout(() => {
      this.scrollTimer = null;
      if (this.destroyed) return;
      const scrollRect = this.scrollEl.getBoundingClientRect();
      const midY = scrollRect.top + scrollRect.height * 0.35;
      let bestIdx = this.currentPageIndex;
      let bestDist = Infinity;
      for (const [idx, slot] of this.pageSlots) {
        const r = slot.getBoundingClientRect();
        const dist = Math.abs(r.top + r.height / 2 - midY);
        if (dist < bestDist) {
          bestDist = dist;
          bestIdx = idx;
        }
      }
      if (bestIdx !== this.currentPageIndex) {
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
      pageLabel: `${this.currentPageIndex + 1} / ${total}`,
      excerpt: this.getBookmarkExcerpt(),
    });
  }

  destroy(): void {
    this.destroyed = true;
    if (this.scrollTimer !== null) {
      clearTimeout(this.scrollTimer);
      this.scrollTimer = null;
    }
    this.intersectionObserver?.disconnect();
    this.intersectionObserver = null;
    this.unbindControls?.();
    this.unbindControls = undefined;
    this.scrollEl.removeEventListener('scroll', this.handleScroll);
    this.host.remove();
  }
}
