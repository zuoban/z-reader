import type { Bookmark, BookmarkMark } from '@/lib/api';
import { annotationStyles } from '@/lib/reader-annotations';
import { formatPagedRange, parseReaderLocator, type ParsedPagedLocator } from '@/lib/reader-locator';
import { computeLocatorFromDomRange, resolveDomRangeFromLocator } from './ttsSentences';
import { pdfSpanSeparator } from './pdfText';

export interface SelectedPassage {
  cfi: string;
  quote: string;
  percentage?: number;
  page?: number;
  bottom?: number;
}

// A document selection can be retargeted to the shadow host. Use the actual
// composed endpoints, including in browsers without ShadowRoot.getSelection.
function selectionRange(host: HTMLElement): Range | null {
  const shadow = host.shadowRoot;
  const selection = host.ownerDocument.getSelection();
  if (shadow && selection?.getComposedRanges) {
    const [composed] = selection.getComposedRanges({ shadowRoots: [shadow] });
    if (!composed || composed.collapsed) return null;
    const range = host.ownerDocument.createRange();
    range.setStart(composed.startContainer, composed.startOffset);
    range.setEnd(composed.endContainer, composed.endOffset);
    return range;
  }
  const scoped = shadow && 'getSelection' in shadow && typeof shadow.getSelection === 'function'
    ? shadow.getSelection() as Selection | null : selection;
  return scoped?.rangeCount && !scoped.isCollapsed ? scoped.getRangeAt(0) : null;
}

// Element endpoints are common after double-clicks, Shift selections and Select All.
// Restrict both locator and geometry to text, excluding fully selected element boxes.
function forSelectedText(range: Range, visit: (text: Text, start: number, end: number) => void) {
  const root = range.commonAncestorContainer;
  if (root instanceof Text) {
    visit(root, range.startOffset, range.endOffset);
    return;
  }
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  if (range.startContainer instanceof Text) walker.currentNode = range.startContainer;
  let node = range.startContainer instanceof Text ? range.startContainer : walker.nextNode();
  for (; node; node = walker.nextNode()) {
    const text = node as Text;
    if (text !== range.startContainer && range.comparePoint(text, 0) > 0) break;
    if (!range.intersectsNode(text)) continue;
    const start = node === range.startContainer ? range.startOffset : 0;
    const end = node === range.endContainer ? range.endOffset : text.length;
    if (start < end && !text.parentElement?.closest('.zr-code-header, button, script, style')) {
      visit(text, start, end);
    }
    if (node === range.endContainer) break;
  }
}

export function readPassage(host: HTMLElement, range = selectionRange(host)): SelectedPassage | null {
  const chapter = host.shadowRoot?.querySelector<HTMLElement>('.zr-chapter-body');
  const root = chapter ?? host.querySelector('.zr-pdf-scroll');
  if (!range || range.collapsed || !root?.contains(range.commonAncestorContainer)) return null;

  const selected = document.createRange();
  const fragments: string[] = [];
  let previous: Element | null = null;
  forSelectedText(range, (text, start, end) => {
    const block = text.parentElement?.closest(chapter ? '[data-zr-block]' : 'span[data-zr-block]');
    if (!block) return;
    const value = text.data.slice(start, end);
    if (!previous && !value.trim()) return;
    if (!previous) selected.setStart(text, start);
    else if (previous !== block) {
      fragments.push(chapter ? '\n' : pdfSpanSeparator(fragments[fragments.length - 1], value));
    } else if (text.previousSibling instanceof HTMLBRElement) fragments.push('\n');
    selected.setEnd(text, end);
    fragments.push(value);
    previous = block;
  });
  const quote = fragments.join('').trim();
  if (!quote) return null;
  const bottom = selected.getBoundingClientRect?.().bottom;
  if (chapter) {
    const section = Number(chapter.dataset.zrSection);
    if (!Number.isSafeInteger(section)) return null;
    const cfi = computeLocatorFromDomRange(section, chapter, selected);
    return cfi ? { cfi, quote, bottom } : null;
  }

  const start = selected.startContainer.parentElement!;
  const end = selected.endContainer.parentElement!;
  const page = Number(start.closest<HTMLElement>('[data-page-index]')?.dataset.pageIndex);
  const endPage = Number(end.closest<HTMLElement>('[data-page-index]')?.dataset.pageIndex);
  const block = Number(start.dataset.zrBlock);
  const endBlock = Number(end.dataset.zrBlock);
  const total = Number(host.dataset.zrPages);
  if (![page, block, endPage, endBlock, total].every(Number.isSafeInteger)) return null;
  return {
    cfi: formatPagedRange(page, block, selected.startOffset, endPage, endBlock, selected.endOffset),
    quote,
    bottom,
    page,
    percentage: Math.round(page * 1000 / Math.max(1, total - 1)) / 10,
  };
}

// Resolve each mounted PDF page separately. Scroll mode prunes distant pages,
// and original and reflowed text layers share only span IDs and source offsets.
function pageRange(root: HTMLElement, page: number, locator: ParsedPagedLocator) {
  const last = locator.endPage ?? locator.page;
  if (page < locator.page || page > last) return null;
  const range = document.createRange();
  range.selectNodeContents(root);
  if (page === locator.page) {
    const start = root.querySelector(`span[data-zr-block="${locator.block}"]`)?.firstChild;
    if (!(start instanceof Text) || locator.offset === undefined || locator.offset > start.length) return null;
    range.setStart(start, locator.offset);
  }
  if (page === last) {
    const end = root.querySelector(`span[data-zr-block="${locator.endBlock}"]`)?.firstChild;
    if (!(end instanceof Text) || locator.endOffset === undefined || locator.endOffset > end.length) return null;
    range.setEnd(end, locator.endOffset);
  }
  return range;
}

interface PaintedMarkBox {
  mark: BookmarkMark;
  left: number;
  top: number;
  width: number;
  height: number;
}

function collectRangeBoxes(
  boxes: PaintedMarkBox[], origin: DOMRect, range: Range, mark: BookmarkMark, pdfImage: boolean,
) {
  const slice = document.createRange();
  const underline = mark === 'underline';
  function draw(rect: DOMRect, left = rect.left, width = rect.width) {
    if (!width || !rect.height) return;
    boxes.push({
      mark,
      left: left - origin.left,
      top: (underline ? rect.bottom - 2 : rect.top) - origin.top,
      width,
      height: underline ? 2 : rect.height,
    });
  }
  forSelectedText(range, (text, start, end) => {
    // The transparent PDF text uses browser fonts. Map their advances back to
    // the printed span, leaving reflowed lines in their native DOM coordinates.
    const printed = pdfImage ? text.parentElement!.getBoundingClientRect() : null;
    if (printed && start === 0 && end === text.length) {
      draw(printed);
      return;
    }
    slice.setStart(text, start);
    slice.setEnd(text, end);
    const rects = slice.getClientRects();
    if (!printed) {
      for (const rect of rects) draw(rect);
      return;
    }
    slice.selectNodeContents(text);
    const line = slice.getBoundingClientRect();
    if (!line.width) return;
    const scale = printed.width / line.width;
    for (const rect of rects) {
      draw(printed, printed.left + (rect.left - line.left) * scale, rect.width * scale);
    }
  });
}

function syncAnnotationLayer(layer: HTMLElement, boxes: PaintedMarkBox[]) {
  for (let i = 0; i < boxes.length; i += 1) {
    const box = boxes[i];
    let el = layer.children[i] as HTMLElement | undefined;
    if (!el) {
      el = document.createElement('span');
      el.style.position = 'absolute';
      layer.append(el);
    }
    if (el.dataset.zrMark !== box.mark) {
      el.dataset.zrMark = box.mark;
      el.style.background = annotationStyles[box.mark].color;
      el.style.opacity = box.mark === 'underline' ? '' : '0.36';
    }
    const left = `${box.left}px`;
    const top = `${box.top}px`;
    const width = `${box.width}px`;
    const height = `${box.height}px`;
    if (el.style.left !== left) el.style.left = left;
    if (el.style.top !== top) el.style.top = top;
    if (el.style.width !== width) el.style.width = width;
    if (el.style.height !== height) el.style.height = height;
  }
  while (layer.children.length > boxes.length) {
    layer.lastElementChild?.remove();
  }
}

export function observeAnnotations(host: HTMLElement, bookmarks: Bookmark[]) {
  const reflowBySection = new Map<number, Array<{ locator: Extract<ReturnType<typeof parseReaderLocator>, { kind: 'reflow' }>; mark: BookmarkMark }>>();
  const pagedByPage = new Map<number, Array<{ locator: ParsedPagedLocator; mark: BookmarkMark }>>();
  let entryCount = 0;
  for (const { cfi, mark, quote } of bookmarks) {
    if (!mark || !quote || !Object.hasOwn(annotationStyles, mark)) continue;
    const locator = parseReaderLocator(cfi);
    if (!locator || locator.kind === 'legacy-cfi' || locator.endOffset === undefined) continue;
    entryCount += 1;
    if (locator.kind === 'reflow') {
      const list = reflowBySection.get(locator.section);
      if (list) list.push({ locator, mark });
      else reflowBySection.set(locator.section, [{ locator, mark }]);
    } else {
      const startPage = locator.page;
      const endPage = locator.endPage ?? locator.page;
      const from = Math.min(startPage, endPage);
      const to = Math.max(startPage, endPage);
      for (let p = from; p <= to; p += 1) {
        const list = pagedByPage.get(p);
        if (list) list.push({ locator, mark });
        else pagedByPage.set(p, [{ locator, mark }]);
      }
    }
  }
  if (!entryCount) return;

  const chapter = host.shadowRoot?.querySelector<HTMLElement>('.zr-chapter-body');
  const surface = chapter ?? host.querySelector<HTMLElement>('.zr-pdf-scroll');
  if (!surface) return;
  const layers = new Map<HTMLElement, HTMLElement>();
  let pending: number | undefined;
  let paintedSurfaceSize: string | null = null;
  const measureSurfaceSize = () => {
    const rect = surface.getBoundingClientRect();
    return rect.width > 0 || rect.height > 0 ? `${rect.width}x${rect.height}` : null;
  };
  const refresh = () => { pending ??= requestAnimationFrame(paint); };
  const mutations = new MutationObserver(refresh);
  const resize = typeof ResizeObserver !== 'undefined'
    ? new ResizeObserver(() => {
        const currentSize = measureSurfaceSize();
        if (currentSize !== null && currentSize === paintedSurfaceSize) return;
        refresh();
      })
    : null;

  function clear() {
    mutations.disconnect();
    for (const layer of layers.values()) layer.remove();
    layers.clear();
  }

  function paint() {
    pending = undefined;
    mutations.disconnect();
    paintedSurfaceSize = measureSurfaceSize();
    const roots = chapter ? [chapter] : host.querySelectorAll<HTMLElement>(
      '.zr-pdf-text-layer, .zr-pdf-reflow-text',
    );
    const boxesByParent = new Map<HTMLElement, PaintedMarkBox[]>();
    for (const root of roots) {
      const parent = root.parentElement!;
      const index = Number(chapter ? chapter.dataset.zrSection : parent.dataset.pageIndex);
      const pdfImage = !chapter && root.classList.contains('zr-pdf-text-layer');
      let origin: DOMRect | undefined;
      const boxes: PaintedMarkBox[] = [];
      if (chapter) {
        const sectionEntries = reflowBySection.get(index);
        if (sectionEntries) {
          for (const { locator, mark } of sectionEntries) {
            const range = resolveDomRangeFromLocator(chapter, locator);
            if (!range || range.collapsed) continue;
            origin ??= parent.getBoundingClientRect();
            collectRangeBoxes(boxes, origin, range, mark, false);
          }
        }
      } else {
        const pageEntries = pagedByPage.get(index);
        if (pageEntries) {
          for (const { locator, mark } of pageEntries) {
            const range = pageRange(root, index, locator);
            if (!range || range.collapsed) continue;
            origin ??= parent.getBoundingClientRect();
            collectRangeBoxes(boxes, origin, range, mark, pdfImage);
          }
        }
      }
      if (!boxes.length) continue;
      const existing = boxesByParent.get(parent);
      if (existing) existing.push(...boxes);
      else boxesByParent.set(parent, boxes);
    }
    for (const [parent, layer] of layers) {
      if (!boxesByParent.has(parent)) {
        layer.remove();
        layers.delete(parent);
      }
    }
    for (const [parent, boxes] of boxesByParent) {
      let layer = layers.get(parent);
      if (!layer || layer.parentElement !== parent) {
        // A sibling of the source, independent of temporary search / TTS layers.
        layer = document.createElement('div');
        layer.className = 'zr-annotation-layer';
        layer.setAttribute('aria-hidden', 'true');
        layer.style.cssText = 'position:absolute;inset:0;pointer-events:none;z-index:3';
        parent.append(layer);
        layers.set(parent, layer);
      }
      syncAnnotationLayer(layer, boxes);
    }
    mutations.observe(surface!, {
      childList: true, subtree: true, attributeFilter: ['style', 'data-zr-pretext-pages'],
    });
    if (host.shadowRoot) {
      for (const style of host.shadowRoot.querySelectorAll('#zr-theme-style, #zr-layout-style')) {
        mutations.observe(style, { childList: true });
      }
    }
  }

  resize?.observe(surface);
  surface.addEventListener('load', refresh, true);
  document.fonts?.addEventListener('loadingdone', refresh);
  refresh();
  return () => {
    if (pending !== undefined) cancelAnimationFrame(pending);
    resize?.disconnect();
    surface.removeEventListener('load', refresh, true);
    document.fonts?.removeEventListener('loadingdone', refresh);
    clear();
  };
}
