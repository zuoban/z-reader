export interface ReaderZoomImage {
  src: string;
  alt: string;
}

export interface BookSearchExcerpt {
  pre: string;
  match: string;
  post: string;
}

export interface BookSearchResultItem {
  cfi: string;
  excerpt: BookSearchExcerpt;
  sectionLabel: string;
}

export interface BookSearchCallbacks {
  onProgress?: (progress: number) => void;
  onResults?: (items: BookSearchResultItem[]) => void;
}

export interface BookSearchOutcome {
  total: number;
  supported: boolean;
  truncated: boolean;
  skippedSections?: number;
}
