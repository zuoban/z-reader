import {
  formatReflowRange,
  type ParsedReflowLocator,
} from '@/lib/reader-locator';
import type { TTSSentence } from '@/lib/types';

const SSML_NS = 'http://www.w3.org/2001/10/synthesis';
const XML_NS = 'http://www.w3.org/XML/1998/namespace';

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

function isElementAllowedForTTS(el: Element): boolean {
  if (
    EXCLUDED_TAGS.has(el.localName.toLowerCase()) ||
    el.hasAttribute('hidden') ||
    el.getAttribute('aria-hidden')?.toLowerCase() === 'true'
  ) {
    return false;
  }
  const roles = (el.getAttribute('role') || '').split(/\s+/);
  const epubTypes = (
    el.getAttribute('data-epub-type') ||
    el.getAttribute('epub:type') ||
    ''
  ).split(/\s+/);
  if (
    roles.some((role) => EXCLUDED_ROLES.has(role)) ||
    epubTypes.some((type) => EXCLUDED_EPUB_TYPES.has(type))
  ) {
    return false;
  }
  const style = el.getAttribute('style') || '';
  return !/(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\s*(?:!important)?\s*(?:;|$)/i.test(
    style,
  );
}

interface TextRun {
  node: Text;
  start: number;
  end: number;
}

function collectBlockTextRuns(blockEl: Element): { runs: TextRun[]; fullText: string } {
  if (!isElementAllowedForTTS(blockEl)) {
    return { runs: [], fullText: '' };
  }
  const ownerDoc = blockEl.ownerDocument ?? document;
  const walker = ownerDoc.createTreeWalker(
    blockEl,
    NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT,
    {
      acceptNode: (node) => {
        if (node.nodeType === Node.ELEMENT_NODE) {
          const el = node as Element;
          if (!isElementAllowedForTTS(el)) return NodeFilter.FILTER_REJECT;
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
  const parts: string[] = [];
  for (let current = walker.nextNode(); current; current = walker.nextNode()) {
    if (current.nodeType === Node.ELEMENT_NODE) {
      // Align with backend extractNodeText, which emits '\n' (1 UTF-16 unit) for <br>.
      parts.push('\n');
      offset += 1;
      continue;
    }
    const textNode = current as Text;
    const text = textNode.nodeValue ?? '';
    if (!text) continue;
    runs.push({ node: textNode, start: offset, end: offset + text.length });
    parts.push(text);
    offset += text.length;
  }
  return { runs, fullText: parts.join('') };
}

function findBlockPosition(
  runs: TextRun[],
  utf16Offset: number,
  preferEnd = false,
): { node: Text; offset: number } | null {
  if (runs.length === 0) return null;
  const clamped = Math.max(0, Math.min(utf16Offset, runs[runs.length - 1].end));
  for (let i = 0; i < runs.length; i += 1) {
    const run = runs[i];
    const matches = preferEnd
      ? clamped <= run.end && (clamped >= run.start || i === 0)
      : clamped < run.end || (clamped === run.end && i === runs.length - 1);
    if (matches) {
      return { node: run.node, offset: Math.max(0, Math.min(run.node.length, clamped - run.start)) };
    }
  }
  const last = runs[runs.length - 1];
  return { node: last.node, offset: last.node.length };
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

  const startRuns = collectBlockTextRuns(startBlock).runs;
  const endRuns =
    endBlock === startBlock ? startRuns : collectBlockTextRuns(endBlock).runs;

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
        ? (startRuns ??= collectBlockTextRuns(block).runs)
        : collectBlockTextRuns(block).runs;
      const found = runs.find((run) => run.node === container);
      if (found) return found.start + containerOffset;
    }
    const ownerDoc = block.ownerDocument ?? document;
    const prefixRange = ownerDoc.createRange();
    prefixRange.selectNodeContents(block);
    try {
      prefixRange.setEnd(container, containerOffset);
      return prefixRange.toString().length;
    } catch {
      return 0;
    }
  };

  const startOffset = offsetInBlock(startBlock, range.startContainer, range.startOffset);
  const endOffset = range.collapsed
    ? startOffset
    : offsetInBlock(endBlock, range.endContainer, range.endOffset);
  if (root && startBlockIdx >= 0) {
    return formatReflowRange(sectionIndex, startBlockIdx, startOffset, endBlockIdx, endOffset);
  }
  return null;
}

interface TextSegment {
  index: number;
  segment: string;
  isWordLike?: boolean;
}

function* segmentText(
  text: string, lang: string | undefined, granularity: 'sentence' | 'word',
): IterableIterator<TextSegment> {
  if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
    let segmenter: Intl.Segmenter;
    try {
      segmenter = new Intl.Segmenter(lang || undefined, { granularity });
    } catch {
      segmenter = new Intl.Segmenter(undefined, { granularity });
    }
    yield* segmenter.segment(text);
    return;
  }

  // Fallback for environments without Intl.Segmenter
  const regex =
    granularity === 'sentence'
      ? /[^。.!！？?\n]+[。.!！？?\n]*/g
      : /[\p{L}\p{N}]+|[^\s]/gu;
  let found = false;
  for (const match of text.matchAll(regex)) {
    const seg = match[0];
    if (!seg) continue;
    found = true;
    yield {
      index: match.index ?? 0,
      segment: seg,
      isWordLike: granularity === 'word' ? /[\p{L}\p{N}]/u.test(seg) : undefined,
    };
  }
  if (!found) yield { index: 0, segment: text, isWordLike: true };
}

function getInheritedLang(el: Element | null): string | undefined {
  for (let cur = el; cur; cur = cur.parentElement) {
    const lang = cur.getAttribute('lang') || cur.getAttribute('xml:lang');
    if (lang) return lang;
  }
  return undefined;
}

function buildSentenceSSML(blockEl: Element, sliceText: string, lang?: string): string {
  const ownerDoc = blockEl.ownerDocument ?? document;
  const ssmlDoc = ownerDoc.implementation.createDocument(SSML_NS, 'speak');
  if (lang) {
    ssmlDoc.documentElement.setAttributeNS(XML_NS, 'lang', lang);
  }
  const ph = blockEl.getAttribute('data-ssml-ph');
  if (ph) {
    const phoneme = ssmlDoc.createElementNS(SSML_NS, 'phoneme');
    const alphabet = blockEl.getAttribute('data-ssml-alphabet');
    if (alphabet) phoneme.setAttribute('alphabet', alphabet);
    phoneme.setAttribute('ph', ph);
    phoneme.textContent = sliceText;
    ssmlDoc.documentElement.appendChild(phoneme);
  } else {
    ssmlDoc.documentElement.textContent = sliceText;
  }
  return new XMLSerializer().serializeToString(ssmlDoc);
}

/**
 * Yields TTS sentences and their zr:v1 locators on demand. Callers that pause
 * between reads should supply a detached snapshot of the section.
 */
export function* iterateSectionTTSSentences(
  sectionIndex: number,
  root: ParentNode,
  startLocator?: ParsedReflowLocator | null,
): IterableIterator<TTSSentence> {
  const blocks = root.querySelectorAll('[data-zr-block]');
  const startBlockIdx =
    startLocator && startLocator.section === sectionIndex && startLocator.block !== undefined
      ? startLocator.block
      : 0;
  const startOffset =
    startLocator && startLocator.section === sectionIndex && startLocator.offset !== undefined
      ? startLocator.offset
      : 0;

  for (const blockEl of blocks) {
    if (!isElementAllowedForTTS(blockEl)) continue;
    const blockIdx = Number.parseInt(blockEl.getAttribute('data-zr-block') ?? '', 10);
    if (!Number.isFinite(blockIdx) || blockIdx < startBlockIdx) continue;

    const { fullText } = collectBlockTextRuns(blockEl);
    if (!fullText.trim()) continue;

    const lang = getInheritedLang(blockEl);
    const rawSentences = segmentText(fullText, lang, 'sentence');

    for (const seg of rawSentences) {
      let segStart = seg.index;
      const segEnd = seg.index + seg.segment.length;
      if (blockIdx === startBlockIdx && startOffset > 0) {
        if (segEnd <= startOffset) continue;
        if (segStart < startOffset) segStart = startOffset;
      }

      const rawSlice = fullText.slice(segStart, segEnd);
      const leadingTrim = rawSlice.length - rawSlice.trimStart().length;
      const trailingTrim = rawSlice.length - rawSlice.trimEnd().length;
      const trimmedStart = segStart + leadingTrim;
      const trimmedEnd = segEnd - trailingTrim;
      if (trimmedEnd <= trimmedStart) continue;

      const text = fullText.slice(trimmedStart, trimmedEnd);
      const sentenceCfi = formatReflowRange(
        sectionIndex,
        blockIdx,
        trimmedStart,
        blockIdx,
        trimmedEnd,
      );

      const words: TTSSentence['words'] = [];
      for (const word of segmentText(text, lang, 'word')) {
        if (word.isWordLike === false || !word.segment.trim()) continue;
        const start = word.index;
        const end = start + word.segment.length;
        words.push({
          text: word.segment,
          cfi: formatReflowRange(sectionIndex, blockIdx, trimmedStart + start, blockIdx,
            trimmedStart + end),
          start,
          end,
        });
      }

      yield {
        ssml: buildSentenceSSML(blockEl, text, lang),
        text,
        cfi: sentenceCfi,
        sectionIndex,
        textRanges: [
          {
            start: 0,
            end: text.length,
            cfi: sentenceCfi,
          },
        ],
        words:
          words.length > 0
            ? words
            : [{ text, cfi: sentenceCfi, start: 0, end: text.length }],
      };
    }
  }
}

export function extractSectionTTSSentences(
  sectionIndex: number,
  root: ParentNode,
  startLocator?: ParsedReflowLocator | null,
): TTSSentence[] {
  return Array.from(iterateSectionTTSSentences(sectionIndex, root, startLocator));
}
