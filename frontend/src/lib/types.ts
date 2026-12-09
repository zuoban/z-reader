export interface TOCItem {
  label: string;
  href: string;
  section?: number;
  anchor?: string;
  subitems?: TOCItem[];
}

export interface ManifestSection {
  index: number;
  id: string;
  label?: string;
  weight: number;
  start_frac: number;
  end_frac: number;
  linear: boolean;
  width?: number;
  height?: number;
}

export interface BookManifest {
  book_id: string;
  content_hash?: string;
  format: string;
  mode: 'reflow' | 'paged';
  title: string;
  author: string;
  dir?: 'ltr' | 'rtl';
  language?: string;
  total_weight: number;
  toc: TOCItem[];
  sections: ManifestSection[];
}

export interface RenderedSection {
  index: number;
  html: string;
  css: string;
  block_count: number;
  char_count: number;
  anchors?: Record<string, number>;
}

export interface PDFTextSpan {
  index: number;
  text: string;
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface RenderedPDFPageText {
  page: number;
  width: number;
  height: number;
  spans: PDFTextSpan[];
}

export interface LastLocation {
  cfi: string;
  range?: Range;
  excerpt?: string;
  tocItem?: TOCItem;
  pageItem?: { label: string };
  location?: { current?: number };
}

export interface TTSSentence {
  ssml: string;
  text: string;
  cfi: string;
  sectionIndex: number;
  /** Full sentence when narration starts partway through it. */
  originalSentence?: { cfi: string; text: string };
  /** UTF-16 offsets into text, materialized while the source section DOM is available. */
  textRanges?: Array<{ start: number; end: number; cfi: string }>;
  words: Array<{ text: string; cfi: string; start?: number; end?: number }>;
}

export interface TTSSentenceIterator extends AsyncIterator<TTSSentence> {
  /** Returns undefined when reading the next sentence requires loading a section. */
  nextAvailable?: () => IteratorResult<TTSSentence> | undefined;
}

export interface TTSSentenceSource extends AsyncIterable<TTSSentence> {
  [Symbol.asyncIterator](): TTSSentenceIterator;
}

export interface ReaderRendererHandle {
  scrollToAnchor?: (range: Range, highlight?: boolean) => void;
  clearHighlight?: () => void;
  next?: () => Promise<void>;
  prev?: () => Promise<void>;
  getContents?: () => Array<{ doc: Document; root?: ParentNode; index: number }>;
  page?: number;
  pages?: number;
}

export interface ReaderViewHandle {
  mode?: 'reflow' | 'paged';
  book?: {
    metadata?: {
      title?: string;
      author?: string | string[];
    };
    toc?: TOCItem[];
  };
  renderer?: ReaderRendererHandle;
  lastLocation?: LastLocation;
  getTTSSentences?: (cfi?: string) => TTSSentenceSource;
  getTTSPreviousCFI?: (cfi: string) => Promise<string | null>;
  resolveCFI?: (cfi: string) => { index: number; anchor: (doc: Document, root?: ParentNode) => Range | null };
  goTo?: (target: string | number, signal?: AbortSignal) => Promise<void>;
  goToFraction?: (fraction: number) => Promise<void>;
  prev?: () => Promise<void>;
  next?: () => Promise<void>;
  close?: () => void;
  getBookmarkExcerpt?: () => string;
}
