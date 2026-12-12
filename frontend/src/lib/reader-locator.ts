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
  if (raw === null || !/^\d+$/.test(raw)) return undefined;
  const parsed = Number.parseInt(raw, 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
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
    const params = new URLSearchParams(queryPart);
    const section = parseNonNegativeInt(params.get('sec'));
    if (section === undefined) return null;
    const block = parseNonNegativeInt(params.get('blk'));
    const offset = parseNonNegativeInt(params.get('off'));
    const endBlock = parseNonNegativeInt(params.get('eblk'));
    const endOffset = parseNonNegativeInt(params.get('eoff'));
    return {
      kind: 'reflow',
      section,
      ...(block !== undefined ? { block } : {}),
      ...(offset !== undefined ? { offset } : {}),
      ...(endBlock !== undefined ? { endBlock } : {}),
      ...(endOffset !== undefined ? { endOffset } : {}),
      ...(params.get('src') === '1' ? { sourceOffsets: true } : {}),
      ...(anchor ? { anchor } : {}),
    };
  }

  if (trimmed.startsWith(PAGED_PREFIX)) {
    const params = new URLSearchParams(trimmed.slice('zr:v1:'.length));
    const page = parseNonNegativeInt(params.get('page'));
    if (page === undefined) return null;
    const block = parseNonNegativeInt(params.get('blk'));
    const offset = parseNonNegativeInt(params.get('off'));
    const endOffset = parseNonNegativeInt(params.get('eoff'));
    return {
      kind: 'paged',
      page,
      ...(block !== undefined ? { block } : {}),
      ...(offset !== undefined ? { offset } : {}),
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
