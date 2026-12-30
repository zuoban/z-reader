import {
  formatReflowRange,
  type ParsedReflowLocator,
} from '@/lib/reader-locator';

const EXCLUDED_ROLES = new Set([
  'doc-pagebreak',
  'doc-footnote',
  'doc-endnote',
  'doc-noteref',
  'doc-backlink',
]);
const EXCLUDED_EPUB_TYPES = new Set([
  'pagebreak',
  'footnote',
  'endnote',
  'rearnote',
  'noteref',
]);
const EXCLUDED_TAGS = new Set(['script', 'style', 'head', 'template', 'noscript']);
const WS_SPLIT_RE = /\s+/;
const HIDDEN_STYLE_RE =
  /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\s*(?:!important)?\s*(?:;|$)/i;

export function isElementAllowedForTTS(el: Element): boolean {
  if (
    EXCLUDED_TAGS.has(el.localName.toLowerCase()) ||
    el.hasAttribute('hidden') ||
    el.getAttribute('aria-hidden')?.toLowerCase() === 'true' ||
    el.getAttribute('data-zr-tts-ignore') === 'true'
  ) {
    return false;
  }
  const roleAttr = el.getAttribute('role');
  if (roleAttr && roleAttr.split(WS_SPLIT_RE).some((role) => EXCLUDED_ROLES.has(role))) {
    return false;
  }
  const epubTypeAttr = el.getAttribute('data-epub-type') || el.getAttribute('epub:type');
  if (
    epubTypeAttr &&
    epubTypeAttr.split(WS_SPLIT_RE).some((type) => EXCLUDED_EPUB_TYPES.has(type))
  ) {
    return false;
  }
  const style = el.getAttribute('style');
  return !style || !HIDDEN_STYLE_RE.test(style);
}

export interface TextRun {
  node: Text;
  start: number;
  end: number;
}

const blockTextRunsCache = new WeakMap<Element, TextRun[]>();
const blockSourceRunsCache = new WeakMap<Element, TextRun[]>();

function getCachedBlockTextRuns(blockEl: Element, sourceOffsets = false): TextRun[] {
  const cache = sourceOffsets ? blockSourceRunsCache : blockTextRunsCache;
  const cached = cache.get(blockEl);
  if (cached && (cached.length === 0 || blockEl.contains(cached[0].node))) {
    return cached;
  }
  const runs = collectBlockTextRuns(blockEl, sourceOffsets);
  cache.set(blockEl, runs);
  return runs;
}

export function collectBlockTextRuns(
  blockEl: Element,
  sourceOffsets = false,
  onText?: (text: string, offset: number, element: Element | null) => void,
): TextRun[] {
  if (!sourceOffsets && !isElementAllowedForTTS(blockEl)) return [];
  const ownerDoc = blockEl.ownerDocument ?? document;
  const walker = ownerDoc.createTreeWalker(
    blockEl,
    NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT,
    {
      acceptNode: (node) => {
        if (node.nodeType === Node.ELEMENT_NODE) {
          const el = node as Element;
          if (!sourceOffsets && !isElementAllowedForTTS(el)) return NodeFilter.FILTER_REJECT;
          return el.localName.toLowerCase() === 'br'
            ? NodeFilter.FILTER_ACCEPT
            : NodeFilter.FILTER_SKIP;
        }
        return NodeFilter.FILTER_ACCEPT;
      },
    },
  );
  const runs: TextRun[] = [];
  let offset = 0;
  for (let current = walker.nextNode(); current; current = walker.nextNode()) {
    if (current.nodeType === Node.ELEMENT_NODE) {
      // Match the reader's UTF-16 offsets, where <br> occupies one unit.
      onText?.('\n', offset, current as Element);
      offset += 1;
      continue;
    }
    const textNode = current as Text;
    const text = textNode.nodeValue ?? '';
    if (!text) continue;
    if (onText) onText(text, offset, textNode.parentElement);
    else runs.push({ node: textNode, start: offset, end: offset + text.length });
    offset += text.length;
  }
  return runs;
}

function findBlockPosition(
  runs: TextRun[],
  utf16Offset: number,
  preferEnd = false,
): { node: Text; offset: number } | null {
  if (runs.length === 0) return null;
  const lastIdx = runs.length - 1;
  const clamped = Math.max(0, Math.min(utf16Offset, runs[lastIdx].end));
  let lo = 0;
  let hi = lastIdx;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const run = runs[mid];
    if (preferEnd ? clamped > run.end : clamped >= run.end) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  const run = runs[lo];
  return { node: run.node, offset: Math.max(0, Math.min(run.node.length, clamped - run.start)) };
}

export function resolveDomRangeFromLocator(
  root: ParentNode,
  locator: ParsedReflowLocator,
  blocksByID?: ReadonlyMap<string, Element>,
): Range | null {
  const ownerDoc =
    root instanceof Document
      ? root
      : (root as Node).ownerDocument ?? (typeof document !== 'undefined' ? document : null);
  if (!ownerDoc) return null;

  if (locator.anchor) {
    const target = root.querySelector(`[id="${CSS.escape(locator.anchor)}"]`);
    if (target) {
      const range = ownerDoc.createRange();
      range.selectNodeContents(target);
      range.collapse(true);
      return range;
    }
  }

  const findBlock = (index: number) => blocksByID
    ? blocksByID.get(String(index))
    : root.querySelector(`[data-zr-block="${index}"]`);
  const startBlockIdx = locator.block ?? 0;
  const startBlock = findBlock(startBlockIdx);
  if (!startBlock) return null;

  const endBlockIdx = locator.endBlock ?? startBlockIdx;
  const endBlock =
    endBlockIdx === startBlockIdx
      ? startBlock
      : findBlock(endBlockIdx) ?? startBlock;

  const startRuns = getCachedBlockTextRuns(startBlock, locator.sourceOffsets);
  const endRuns =
    endBlock === startBlock ? startRuns : getCachedBlockTextRuns(endBlock, locator.sourceOffsets);

  if (startRuns.length === 0 || endRuns.length === 0) {
    const range = ownerDoc.createRange();
    range.selectNodeContents(startBlock);
    return range;
  }

  const startPos = findBlockPosition(startRuns, locator.offset ?? 0, false);
  const endTargetOffset =
    locator.endOffset !== undefined
      ? locator.endOffset
      : locator.offset !== undefined
        ? locator.offset
        : endRuns[endRuns.length - 1].end;
  const endPos = findBlockPosition(endRuns, endTargetOffset, true);
  if (!startPos || !endPos) return null;

  const range = ownerDoc.createRange();
  range.setStart(startPos.node, startPos.offset);
  range.setEnd(endPos.node, endPos.offset);
  return range;
}

export function computeLocatorFromDomRange(
  sectionIndex: number,
  root: ParentNode,
  range: Range,
): string | null {
  const startEl =
    range.startContainer.nodeType === Node.ELEMENT_NODE
      ? (range.startContainer as Element)
      : range.startContainer.parentElement;
  const endEl =
    range.endContainer.nodeType === Node.ELEMENT_NODE
      ? (range.endContainer as Element)
      : range.endContainer.parentElement;
  const startBlock = startEl?.closest('[data-zr-block]');
  const endBlock = endEl?.closest('[data-zr-block]') ?? startBlock;
  if (!startBlock || !endBlock) return null;

  const startBlockIdx = Number.parseInt(startBlock.getAttribute('data-zr-block') ?? '', 10);
  const endBlockIdx = Number.parseInt(endBlock.getAttribute('data-zr-block') ?? '', 10);
  if (!Number.isFinite(startBlockIdx) || !Number.isFinite(endBlockIdx)) return null;

  let startRuns: TextRun[] | undefined;
  const offsetInBlock = (block: Element, container: Node, containerOffset: number): number => {
    if (container.nodeType === Node.TEXT_NODE) {
      const runs = block === startBlock
        ? (startRuns ??= collectBlockTextRuns(block, true))
        : collectBlockTextRuns(block, true);
      const found = runs.find((run) => run.node === container);
      if (found) return found.start + containerOffset;
    }
    const ownerDoc = block.ownerDocument ?? document;
    const prefixRange = ownerDoc.createRange();
    prefixRange.selectNodeContents(block);
    try {
      prefixRange.setEnd(container, containerOffset);
      const prefix = prefixRange.cloneContents();
      return (prefix.textContent?.length ?? 0) + prefix.querySelectorAll('br').length;
    } catch {
      return 0;
    }
  };

  const startOffset = offsetInBlock(startBlock, range.startContainer, range.startOffset);
  const endOffset = range.collapsed
    ? startOffset
    : offsetInBlock(endBlock, range.endContainer, range.endOffset);
  if (root && startBlockIdx >= 0) {
    return formatReflowRange(sectionIndex, startBlockIdx, startOffset, endBlockIdx, endOffset, true);
  }
  return null;
}
