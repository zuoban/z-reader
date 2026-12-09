export const SUPPORTED_FORMATS_ACCEPT = [
  '.epub',
  '.mobi',
  '.azw3',
  '.pdf',
  'application/epub+zip',
  'application/pdf',
  'application/x-mobipocket-ebook',
].join(',');

// Category names are trimmed and nonempty. null means all books; '' means no category.
export const UNCATEGORIZED_FILTER_ID = '';
export const MAX_BATCH_BOOKS = 500;

export const SUPPORTED_FORMAT_LABELS = ['EPUB', 'MOBI', 'AZW3', 'PDF'] as const;
