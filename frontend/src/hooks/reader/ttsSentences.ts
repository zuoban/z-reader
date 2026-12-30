import {
  formatReflowRange,
  sliceReaderLocator,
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
const WS_SPLIT_RE = /\s+/;
const HIDDEN_STYLE_RE =
  /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\s*(?:!important)?\s*(?:;|$)/i;

function isElementAllowedForTTS(el: Element): boolean {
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

interface TextRun {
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

function collectBlockTextRuns(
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

interface TextSegment {
  index: number;
  segment: string;
  isWordLike?: boolean;
}

const segmenterCache = new Map<string, Intl.Segmenter>();

function getSegmenter(lang: string | undefined, granularity: 'sentence' | 'word'): Intl.Segmenter {
  const key = `${granularity}:${lang || ''}`;
  let cached = segmenterCache.get(key);
  if (!cached) {
    try {
      cached = new Intl.Segmenter(lang || undefined, { granularity });
    } catch {
      cached = new Intl.Segmenter(undefined, { granularity });
    }
    if (segmenterCache.size >= 32) {
      const oldest = segmenterCache.keys().next().value;
      if (oldest !== undefined) segmenterCache.delete(oldest);
    }
    segmenterCache.set(key, cached);
  }
  return cached;
}

function escapeXML(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case '&': return '&amp;';
      case '<': return '&lt;';
      case '>': return '&gt;';
      case '"': return '&quot;';
      default: return '&apos;';
    }
  });
}

function* segmentText(
  text: string, lang: string | undefined, granularity: 'sentence' | 'word',
): IterableIterator<TextSegment> {
  if (typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function') {
    yield* getSegmenter(lang, granularity).segment(text);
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

interface SpeechRange {
  start: number;
  end: number;
  sourceStart: number;
  legacyStart: number;
}

interface Pronunciation {
  start: number;
  end: number;
  element: Element;
  ph: string;
}

function collectSpeechText(block: Element) {
  const parts: string[] = [];
  const ranges: SpeechRange[] = [];
  const pronunciations: Pronunciation[] = [];
  let length = 0;
  let legacyLength = 0;
  const allowedParents = new WeakMap<Element, boolean>();
  const isAllowedParent = (element: Element | null): boolean => {
    if (!element || element === block) return true;
    const cached = allowedParents.get(element);
    if (cached !== undefined) return cached;
    const allowed = isElementAllowedForTTS(element) && isAllowedParent(element.parentElement);
    allowedParents.set(element, allowed);
    return allowed;
  };
  const hasRuby = Boolean(block.querySelector('rt, rp'));
  const hasPronunciations = Boolean(block.hasAttribute('data-ssml-ph') || block.querySelector('[data-ssml-ph]'));
  collectBlockTextRuns(block, true, (text, sourceStart, parent) => {
    if (!isAllowedParent(parent)) return;
    const legacyStart = legacyLength;
    legacyLength += text.length;
    // Existing saved locations counted ruby annotations but omitted excluded nodes.
    if (hasRuby && parent?.closest('rt, rp')) return;
    const start = length;
    length += text.length;
    parts.push(text);
    const previous = ranges.at(-1);
    if (previous && previous.sourceStart + previous.end - previous.start === sourceStart &&
        previous.legacyStart + previous.end - previous.start === legacyStart) {
      previous.end = length;
    } else {
      ranges.push({ start, end: length, sourceStart, legacyStart });
    }

    if (!hasPronunciations) return;
    const element = parent?.closest('[data-ssml-ph]');
    const ph = element?.getAttribute('data-ssml-ph');
    if (!element || !ph || !block.contains(element)) return;
    const previousPronunciation = pronunciations.at(-1);
    if (previousPronunciation?.element === element && previousPronunciation.end === start) {
      previousPronunciation.end = length;
    } else {
      pronunciations.push({ start, end: length, element, ph });
    }
  });
  return { text: parts.join(''), ranges, pronunciations };
}

function buildSentenceSSML(
  block: Element, text: string, start: number, end: number,
  pronunciations: Pronunciation[], firstPronunciation: number, lang?: string,
): string {
  if (firstPronunciation >= pronunciations.length || pronunciations[firstPronunciation].start >= end) {
    const langAttr = lang ? ` xml:lang="${escapeXML(lang)}"` : '';
    return `<speak xmlns="${SSML_NS}"${langAttr}>${escapeXML(text.slice(start, end))}</speak>`;
  }
  const ssmlDoc = block.ownerDocument.implementation.createDocument(SSML_NS, 'speak');
  const speak = ssmlDoc.documentElement;
  if (lang) speak.setAttributeNS(XML_NS, 'lang', lang);
  let cursor = start;
  for (let index = firstPronunciation; index < pronunciations.length; index += 1) {
    const pronunciation = pronunciations[index];
    if (pronunciation.start >= end) break;
    // An inline override applies to its full text. Resume inside it with plain text.
    if (pronunciation.element !== block && (pronunciation.start < start || pronunciation.end > end)) {
      continue;
    }
    const from = Math.max(start, pronunciation.start);
    const to = Math.min(end, pronunciation.end);
    if (from > cursor) speak.append(text.slice(cursor, from));
    const phoneme = ssmlDoc.createElementNS(SSML_NS, 'phoneme');
    const alphabet = pronunciation.element.getAttribute('data-ssml-alphabet');
    if (alphabet) phoneme.setAttribute('alphabet', alphabet);
    phoneme.setAttribute('ph', pronunciation.ph);
    phoneme.textContent = text.slice(from, to);
    speak.append(phoneme);
    cursor = to;
  }
  if (cursor < end) speak.append(text.slice(cursor, end));
  return new XMLSerializer().serializeToString(ssmlDoc);
}

export function hasAllowedTTSAncestors(block: Element, root: ParentNode): boolean {
  let ancestor: Element | null = block;
  while (ancestor && ancestor !== root && isElementAllowedForTTS(ancestor)) {
    ancestor = ancestor.parentElement;
  }
  return !(ancestor && ancestor !== root);
}

/**
 * Yields TTS sentences and their zr:v1 locators on demand. Callers that pause
 * between reads should supply a detached snapshot of the section.
 */
export function* iterateSectionTTSSentences(
  sectionIndex: number,
  root: ParentNode,
  startLocator?: ParsedReflowLocator | null,
  options?: { locatorsOnly?: boolean },
): IterableIterator<TTSSentence> {
  const locatorsOnly = options?.locatorsOnly === true;
  const blocks = root.querySelectorAll('[data-zr-block]');
  const startBlockIdx =
    startLocator && startLocator.section === sectionIndex && startLocator.block !== undefined
      ? startLocator.block
      : 0;
  const startOffset =
    startLocator && startLocator.section === sectionIndex && startLocator.offset !== undefined
      ? startLocator.offset
      : 0;

  for (const block of blocks) {
    const blockIdx = Number.parseInt(block.getAttribute('data-zr-block') ?? '', 10);
    if (!Number.isFinite(blockIdx) || blockIdx < startBlockIdx) continue;
    if (!hasAllowedTTSAncestors(block, root)) continue;

    const { text: fullText, ranges, pronunciations } = collectSpeechText(block);
    if (!fullText.trim()) continue;
    const formatRange = (start: number, end: number) =>
      formatReflowRange(sectionIndex, blockIdx, start, blockIdx, end, true);
    const blockLocation = {
      cfi: formatRange(0, 0),
      textRanges: ranges.map(({ start, end, sourceStart }) => ({
        start, end, cfi: formatRange(sourceStart, sourceStart + end - start),
      })),
    };
    const locate = (start: number, end: number) => ranges.length === 1
      ? formatRange(ranges[0].sourceStart + start, ranges[0].sourceStart + end)
      : sliceReaderLocator(blockLocation, start, end);
    let startInSpeech = 0;
    if (blockIdx === startBlockIdx && startOffset > 0) {
      const rangeStart = startLocator?.sourceOffsets ? 'sourceStart' : 'legacyStart';
      const range = ranges.find(item => startOffset < item[rangeStart] + item.end - item.start);
      startInSpeech = range
        ? range.start + Math.max(0, startOffset - range[rangeStart]) : fullText.length;
    }

    const lang = getInheritedLang(block);
    let rangeIndex = 0;
    let pronunciationIndex = 0;
    for (const seg of segmentText(fullText, lang, 'sentence')) {
      const originalStart = seg.index + seg.segment.length - seg.segment.trimStart().length;
      const end = seg.index + seg.segment.trimEnd().length;
      const from = Math.max(originalStart, startInSpeech);
      const text = fullText.slice(from, end).trimStart();
      if (!text) continue;
      const start = end - text.length;
      const cfi = locate(start, end);
      if (locatorsOnly) {
        yield {
          ssml: '',
          text,
          cfi,
          sectionIndex,
          words: [],
        };
        continue;
      }
      const textRanges: NonNullable<TTSSentence['textRanges']> = [];
      while (rangeIndex < ranges.length && ranges[rangeIndex].end <= start) rangeIndex += 1;
      for (let index = rangeIndex; index < ranges.length && ranges[index].start < end; index += 1) {
        const range = ranges[index];
        const a = Math.max(start, range.start);
        const b = Math.min(end, range.end);
        textRanges.push({ start: a - start, end: b - start,
          cfi: formatRange(range.sourceStart + a - range.start, range.sourceStart + b - range.start) });
      }

      const words: TTSSentence['words'] = [];
      for (const word of segmentText(text, lang, 'word')) {
        if (word.isWordLike === false || !word.segment.trim()) continue;
        const wordEnd = word.index + word.segment.length;
        words.push({ text: word.segment, cfi: locate(start + word.index, start + wordEnd),
          start: word.index, end: wordEnd });
      }

      while (pronunciationIndex < pronunciations.length && pronunciations[pronunciationIndex].end <= start) {
        pronunciationIndex += 1;
      }
      yield {
        ssml: buildSentenceSSML(block, fullText, start, end, pronunciations, pronunciationIndex, lang),
        text,
        cfi,
        sectionIndex,
        ...(start > originalStart && { originalSentence: {
          cfi: locate(originalStart, end), text: fullText.slice(originalStart, end),
        } }),
        textRanges,
        words: words.length > 0 ? words : [{ text, cfi, start: 0, end: text.length }],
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
