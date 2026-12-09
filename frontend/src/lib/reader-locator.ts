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

export function formatReflowSection(section: number, anchor?: string): string {
  const safeSec = Math.max(0, Math.floor(section));
  if (anchor) {
    return `${REFLOW_PREFIX}${safeSec}#${encodeURIComponent(anchor)}`;
  }
  return `${REFLOW_PREFIX}${safeSec}`;
}

export function formatReflowPoint(section: number, block: number, offset = 0): string {
  return `${REFLOW_PREFIX}${Math.max(0, Math.floor(section))}&blk=${Math.max(0, Math.floor(block))}&off=${Math.max(0, Math.floor(offset))}`;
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
    `${REFLOW_PREFIX}${Math.max(0, Math.floor(section))}` +
    `&blk=${Math.max(0, Math.floor(startBlock))}` +
    `&off=${Math.max(0, Math.floor(startOffset))}` +
    (sourceOffsets ? '&src=1' : '') +
    `&eblk=${Math.max(0, Math.floor(endBlock))}` +
    `&eoff=${Math.max(0, Math.floor(endOffset))}`
  );
}

export function formatPagedLocator(
  page: number,
  spanIndex?: number,
  startOffset?: number,
  endOffset?: number,
): string {
  const base = `${PAGED_PREFIX}${Math.max(0, Math.floor(page))}`;
  if (spanIndex === undefined) return base;
  let out = `${base}&blk=${Math.max(0, Math.floor(spanIndex))}`;
  if (startOffset !== undefined) {
    out += `&off=${Math.max(0, Math.floor(startOffset))}`;
  }
  if (endOffset !== undefined) {
    out += `&eoff=${Math.max(0, Math.floor(endOffset))}`;
  }
  return out;
}

export function parseLegacyEpubCFI(raw: string): ParsedLegacyCFILocator | null {
  const trimmed = raw.trim();
  const match = LEGACY_CFI_SPINE_RE.exec(trimmed);
  if (!match) return null;
  const step = Number.parseInt(match[1], 10);
  if (!Number.isFinite(step) || step < 2) return { kind: 'legacy-cfi', section: 0 };
  return {
    kind: 'legacy-cfi',
    section: Math.max(0, Math.floor(step / 2) - 1),
  };
}

export function parseReaderLocator(raw: string | null | undefined): ParsedReaderLocator | null {
  if (!raw) return null;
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

function firstEndingAfter<T extends { end: number }>(
  entries: T[],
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
  if (!ranges?.length) return sentence.cfi;
  const first = ranges[firstEndingAfter(ranges, start)];
  const last = ranges[firstEndingAfter(ranges, end, true)];
  if (!first || !last) return sentence.cfi;

  const firstParsed = parseReaderLocator(first.cfi);
  const lastParsed = parseReaderLocator(last.cfi);
  if (
    firstParsed?.kind !== 'reflow' ||
    lastParsed?.kind !== 'reflow' ||
    firstParsed.block === undefined ||
    lastParsed.block === undefined
  ) {
    return sentence.cfi;
  }

  const startOffset = Math.max(0, (firstParsed.offset ?? 0) + (start - first.start));
  const endOffset = Math.max(0, (lastParsed.offset ?? 0) + (end - last.start));
  return formatReflowRange(
    firstParsed.section,
    firstParsed.block,
    startOffset,
    lastParsed.block,
    endOffset,
    firstParsed.sourceOffsets,
  );
}
