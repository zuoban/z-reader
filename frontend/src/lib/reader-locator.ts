import type { TTSSentence } from '@/lib/types';

export interface ParsedReflowLocator {
  kind: 'reflow';
  section: number;
  block?: number;
  offset?: number;
  endBlock?: number;
  endOffset?: number;
  /** Offsets include original inline text omitted from narration. */
  sourceOffsets?: boolean;
  anchor?: string;
}

export interface ParsedPagedLocator {
  kind: 'paged';
  page: number;
  block?: number;
  offset?: number;
  endPage?: number;
  endBlock?: number;
  endOffset?: number;
}

export interface ParsedLegacyCFILocator {
  kind: 'legacy-cfi';
  section: number;
}

export type ParsedReaderLocator =
  | ParsedReflowLocator
  | ParsedPagedLocator
  | ParsedLegacyCFILocator;

const REFLOW_PREFIX = 'zr:v1:sec=';
const PAGED_PREFIX = 'zr:v1:page=';
const LEGACY_CFI_SPINE_RE = /^epubcfi\(\/\d+(?:\[[^\]]*\])?\/(\d+)/i;

function parseNonNegativeInt(raw: string | null): number | undefined {
  if (raw === null || raw.length === 0) return undefined;
  let value = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code < 48 || code > 57) return undefined;
    value = value * 10 + (code - 48);
  }
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function parseQueryParams(query: string): {
  sec?: number;
  page?: number;
  epage?: number;
  blk?: number;
  off?: number;
  eblk?: number;
  eoff?: number;
  src?: boolean;
} {
  if (query.indexOf('%') >= 0 || query.indexOf('+') >= 0) {
    const params = new URLSearchParams(query);
    return {
      sec: parseNonNegativeInt(params.get('sec')),
      page: parseNonNegativeInt(params.get('page')),
      epage: parseNonNegativeInt(params.get('epage')),
      blk: parseNonNegativeInt(params.get('blk')),
      off: parseNonNegativeInt(params.get('off')),
      eblk: parseNonNegativeInt(params.get('eblk')),
      eoff: parseNonNegativeInt(params.get('eoff')),
      src: params.get('src') === '1',
    };
  }
  let sec: number | undefined;
  let page: number | undefined;
  let epage: number | undefined;
  let blk: number | undefined;
  let off: number | undefined;
  let eblk: number | undefined;
  let eoff: number | undefined;
  let src = false;
  let start = 0;
  while (start < query.length) {
    const amp = query.indexOf('&', start);
    const end = amp < 0 ? query.length : amp;
    const eq = query.indexOf('=', start);
    if (eq > start && eq < end) {
      const key = query.slice(start, eq);
      const val = query.slice(eq + 1, end);
      switch (key) {
        case 'sec':
          if (sec === undefined) sec = parseNonNegativeInt(val);
          break;
        case 'page':
          if (page === undefined) page = parseNonNegativeInt(val);
          break;
        case 'epage':
          if (epage === undefined) epage = parseNonNegativeInt(val);
          break;
        case 'blk':
          if (blk === undefined) blk = parseNonNegativeInt(val);
          break;
        case 'off':
          if (off === undefined) off = parseNonNegativeInt(val);
          break;
        case 'eblk':
          if (eblk === undefined) eblk = parseNonNegativeInt(val);
          break;
        case 'eoff':
          if (eoff === undefined) eoff = parseNonNegativeInt(val);
          break;
        case 'src':
          src = val === '1';
          break;
      }
    }
    start = end + 1;
  }
  return { sec, page, epage, blk, off, eblk, eoff, src };
}

function locatorIndex(value: number): number {
  const index = Math.floor(value);
  return Number.isSafeInteger(index) && index >= 0 ? index : 0;
}

export function formatReflowSection(section: number, anchor?: string): string {
  const base = `${REFLOW_PREFIX}${locatorIndex(section)}`;
  return anchor ? `${base}#${encodeURIComponent(anchor.replace(/\p{Cs}/gu, '\uFFFD'))}` : base;
}

export function formatReflowPoint(section: number, block: number, offset = 0): string {
  return `${formatReflowSection(section)}&blk=${locatorIndex(block)}&off=${locatorIndex(offset)}`;
}

export function formatReflowRange(
  section: number,
  startBlock: number,
  startOffset: number,
  endBlock: number,
  endOffset: number,
  sourceOffsets = false,
): string {
  return (
    formatReflowPoint(section, startBlock, startOffset) +
    (sourceOffsets ? '&src=1' : '') +
    `&eblk=${locatorIndex(endBlock)}&eoff=${locatorIndex(endOffset)}`
  );
}

export function formatPagedLocator(
  page: number,
  spanIndex?: number,
  startOffset?: number,
  endOffset?: number,
): string {
  const base = `${PAGED_PREFIX}${locatorIndex(page)}`;
  if (spanIndex === undefined) return base;
  let out = `${base}&blk=${locatorIndex(spanIndex)}`;
  if (startOffset !== undefined) {
    out += `&off=${locatorIndex(startOffset)}`;
  }
  if (endOffset !== undefined) {
    out += `&eoff=${locatorIndex(endOffset)}`;
  }
  return out;
}

export function formatPagedRange(
  page: number, block: number, offset: number,
  endPage: number, endBlock: number, endOffset: number,
): string {
  return formatPagedLocator(page, block, offset) +
    (endPage === page ? '' : `&epage=${locatorIndex(endPage)}`) +
    `&eblk=${locatorIndex(endBlock)}&eoff=${locatorIndex(endOffset)}`;
}

export function parseLegacyEpubCFI(raw: string): ParsedLegacyCFILocator | null {
  const trimmed = raw.trim();
  const match = LEGACY_CFI_SPINE_RE.exec(trimmed);
  if (!match) return null;
  const step = parseNonNegativeInt(match[1]);
  if (step === undefined) return null;
  return {
    kind: 'legacy-cfi',
    section: Math.max(0, Math.floor(step / 2) - 1),
  };
}

export function parseReaderLocator(raw: unknown): ParsedReaderLocator | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith(REFLOW_PREFIX)) {
    const body = trimmed.slice('zr:v1:'.length);
    const hashIdx = body.indexOf('#');
    const queryPart = hashIdx >= 0 ? body.slice(0, hashIdx) : body;
    let anchor: string | undefined;
    if (hashIdx >= 0) {
      const rawAnchor = body.slice(hashIdx + 1);
      if (rawAnchor) {
        try {
          anchor = decodeURIComponent(rawAnchor);
        } catch {
          anchor = rawAnchor;
        }
      }
    }
    const { sec: section, blk: block, off: offset, eblk: endBlock, eoff: endOffset, src } =
      parseQueryParams(queryPart);
    if (section === undefined) return null;
    return {
      kind: 'reflow',
      section,
      ...(block !== undefined ? { block } : {}),
      ...(offset !== undefined ? { offset } : {}),
      ...(endBlock !== undefined ? { endBlock } : {}),
      ...(endOffset !== undefined ? { endOffset } : {}),
      ...(src ? { sourceOffsets: true } : {}),
      ...(anchor ? { anchor } : {}),
    };
  }

  if (trimmed.startsWith(PAGED_PREFIX)) {
    const { page, blk: block, off: offset, epage: endPage, eblk: endBlock, eoff: endOffset } =
      parseQueryParams(trimmed.slice('zr:v1:'.length));
    if (page === undefined) return null;
    return {
      kind: 'paged',
      page,
      ...(block !== undefined ? { block } : {}),
      ...(offset !== undefined ? { offset } : {}),
      ...(endPage !== undefined ? { endPage } : {}),
      ...(endBlock !== undefined ? { endBlock } : {}),
      ...(endOffset !== undefined ? { endOffset } : {}),
    };
  }

  return parseLegacyEpubCFI(trimmed);
}

export function firstEndingAfter(
  entries: readonly { end: number }[],
  offset: number,
  inclusive = false,
): number {
  let low = 0;
  let high = entries.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (inclusive ? entries[middle].end >= offset : entries[middle].end > offset) {
      high = middle;
    } else {
      low = middle + 1;
    }
  }
  return low;
}

/**
 * Slices a deterministic zr:v1 reflow range locator across a sentence's materialized textRanges
 * without relying on EPUB CFI parsing.
 */
export function sliceReaderLocator(
  sentence: Pick<TTSSentence, 'cfi' | 'textRanges'>,
  start: number,
  end: number,
): string {
  const ranges = sentence.textRanges;
  if (!ranges?.length || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
      start < 0 || start >= end) return sentence.cfi;
  const first = ranges[firstEndingAfter(ranges, start)];
  const last = ranges[firstEndingAfter(ranges, end, true)];
  if (!first || !last || start < first.start || end <= last.start) return sentence.cfi;

  const firstParsed = parseReaderLocator(first.cfi);
  const lastParsed = first === last ? firstParsed : parseReaderLocator(last.cfi);
  if (
    firstParsed?.kind !== 'reflow' ||
    lastParsed?.kind !== 'reflow' ||
    firstParsed.block === undefined ||
    lastParsed.block === undefined ||
    firstParsed.section !== lastParsed.section ||
    firstParsed.sourceOffsets !== lastParsed.sourceOffsets ||
    firstParsed.block > lastParsed.block
  ) {
    return sentence.cfi;
  }

  const startOffset = (firstParsed.offset ?? 0) + (start - first.start);
  const endOffset = (lastParsed.offset ?? 0) + (end - last.start);
  if (!Number.isSafeInteger(startOffset) || !Number.isSafeInteger(endOffset) ||
      (firstParsed.block === lastParsed.block && startOffset >= endOffset)) return sentence.cfi;
  return formatReflowRange(
    firstParsed.section,
    firstParsed.block,
    startOffset,
    lastParsed.block,
    endOffset,
    firstParsed.sourceOffsets,
  );
}
