import { DEFAULT_TIMEOUT } from '@/lib/config';
import { getAccessGeneration } from '@/lib/library-access';
import {
  ApiError,
  assertCurrentAccess,
  fetchApi,
  handleAuthResponse,
  parseApiError,
} from '@/lib/auth-api';
import { t } from '@/locales';
import type {
  BatchReparseBooksResponse,
  Book,
  BookUploadResponse,
  ReadingStatus,
  ReparseMode,
} from '@/lib/api';

const REPARSE_PATH = '/api/books/batch/reparse';

type InvalidateBook = (id: string) => void;

function receiveReparseJob(
  job: BatchReparseBooksResponse,
  invalidateBook: InvalidateBook,
  generation: string | null,
) {
  // A reader may have prefetched an old manifest while this job was running.
  if (getAccessGeneration() === generation) {
    job.updated_ids.forEach(invalidateBook);
  }
  return job;
}

function isUploadedBook(value: unknown): value is Book {
  if (!value || typeof value !== 'object') return false;
  const book = value as Partial<Book>;
  return typeof book.id === 'string' && book.id.trim() !== '' &&
    typeof book.filename === 'string' && book.filename.trim() !== '' &&
    typeof book.title === 'string' && typeof book.author === 'string' &&
    typeof book.format === 'string' && typeof book.user_id === 'string' &&
    typeof book.created_at === 'string' && typeof book.size === 'number' &&
    Number.isSafeInteger(book.size) && book.size >= 0;
}

export async function renameBookCategory(
  from: string,
  to: string | null,
  generation: string | null = getAccessGeneration(),
): Promise<{
  updated_ids: string[];
  category?: string;
}> {
  assertCurrentAccess(generation);
  return fetchApi('/api/books/categories', {
    method: 'PATCH',
    body: JSON.stringify({ from, to }),
  });
}

export async function updateBook(
  id: string,
  data: {
    title?: string;
    author?: string;
    category?: string | null;
    series?: string | null;
    series_index?: number | null;
    tags?: string[] | null;
    reading_status?: ReadingStatus | null;
    favorite?: boolean;
  },
  invalidateBook: InvalidateBook,
  generation: string | null = getAccessGeneration(),
): Promise<Book> {
  assertCurrentAccess(generation);
  const book = await fetchApi<Book>(`/api/books/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(data),
  });
  if ((data.title !== undefined || data.author !== undefined) && getAccessGeneration() === generation) {
    invalidateBook(id);
  }
  return book;
}

export async function uploadBook(
  file: File,
  signal?: AbortSignal,
  onProgress?: (bytes: number) => void,
  generation: string | null = getAccessGeneration(),
): Promise<BookUploadResponse> {
  assertCurrentAccess(generation);
  signal?.throwIfAborted();
  const { postBookFile } = await import('@/lib/book-upload');
  assertCurrentAccess(generation);
  signal?.throwIfAborted();
  const res = await postBookFile(file, signal, onProgress);
  assertCurrentAccess(generation);
  handleAuthResponse(res, generation);
  if (!res.ok) {
    const error = await parseApiError(res, t('上传失败'));
    const retryAfter = res.headers.get('Retry-After')?.trim();
    if (retryAfter) {
      const delay = /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000
        : /^[a-z]{3}/i.test(retryAfter) ? Date.parse(retryAfter) - Date.now() : NaN;
      if (Number.isSafeInteger(delay)) error.retryAfterMs = Math.max(0, delay);
    }
    if (res.status === 401) throw error;
    assertCurrentAccess(generation);
    signal?.throwIfAborted();
    const duplicate = (error.details as { book?: unknown } | null)?.book;
    if (res.status === 409 && isUploadedBook(duplicate)) {
      return { book: duplicate, duplicate: true };
    }
    throw error;
  }
  const body = await res.text();
  assertCurrentAccess(generation);
  signal?.throwIfAborted();
  if (!body.trim()) throw new ApiError(t('上传成功但响应为空，请先检查书架'), res.status);
  let book: unknown;
  try {
    book = JSON.parse(body);
  } catch {
    throw new ApiError(t('上传响应格式错误，请先检查书架'), res.status);
  }
  if (!isUploadedBook(book)) throw new ApiError(t('上传响应缺少书籍信息，请先检查书架'), res.status);
  return { book, duplicate: false };
}

export async function deleteBook(
  id: string,
  invalidateBook: InvalidateBook,
  generation: string | null = getAccessGeneration(),
): Promise<void> {
  assertCurrentAccess(generation);
  await fetchApi(`/api/books/${encodeURIComponent(id)}`, { method: 'DELETE' });
  if (getAccessGeneration() === generation) {
    invalidateBook(id);
  }
}

export async function deleteBooks(
  ids: string[],
  invalidateBook: InvalidateBook,
  generation: string | null = getAccessGeneration(),
): Promise<{ deleted_ids: string[] }> {
  assertCurrentAccess(generation);
  const result = await fetchApi<{ deleted_ids: string[] }>('/api/books/batch/delete', {
    method: 'POST',
    body: JSON.stringify({ ids }),
  });
  if (getAccessGeneration() === generation) {
    (result.deleted_ids ?? ids).forEach(invalidateBook);
  }
  return result;
}

export async function updateBooksCategory(
  ids: string[],
  category: string | null,
  generation: string | null = getAccessGeneration(),
): Promise<{ books: Book[] }> {
  assertCurrentAccess(generation);
  return fetchApi<{ books: Book[] }>('/api/books/batch/category', {
    method: 'POST',
    body: JSON.stringify({ ids, category }),
  });
}

export async function reparseBook(
  id: string,
  mode: ReparseMode = 'missing',
  invalidateBook: InvalidateBook,
  generation: string | null = getAccessGeneration(),
): Promise<Book> {
  assertCurrentAccess(generation);
  const path = `/api/books/${encodeURIComponent(id)}/reparse?mode=${mode}`;
  try {
    return await fetchApi<Book>(path, { method: 'POST' }, undefined, {
      emptyError: t('无法确认元数据解析结果，请刷新书架'),
    });
  } finally {
    if (getAccessGeneration() === generation) {
      invalidateBook(id);
    }
  }
}

export async function batchReparseBooks(
  ids: string[],
  mode: ReparseMode = 'missing',
  invalidateBook: InvalidateBook,
  generation: string | null = getAccessGeneration(),
): Promise<BatchReparseBooksResponse> {
  assertCurrentAccess(generation);
  const job = await fetchApi<BatchReparseBooksResponse>(REPARSE_PATH, {
    method: 'POST',
    body: JSON.stringify({ ids, mode }),
  });
  return receiveReparseJob(job, invalidateBook, generation);
}

export async function getReparseJob(
  id: string,
  signal: AbortSignal | undefined,
  invalidateBook: InvalidateBook,
  generation: string | null = getAccessGeneration(),
): Promise<BatchReparseBooksResponse> {
  assertCurrentAccess(generation);
  signal?.throwIfAborted();
  const job = await fetchApi<BatchReparseBooksResponse>(
    `${REPARSE_PATH}/${encodeURIComponent(id)}`,
    { signal },
  );
  return receiveReparseJob(job, invalidateBook, generation);
}

export async function cancelReparseJob(
  id: string,
  invalidateBook: InvalidateBook,
  generation: string | null = getAccessGeneration(),
): Promise<BatchReparseBooksResponse> {
  assertCurrentAccess(generation);
  const job = await fetchApi<BatchReparseBooksResponse>(
    `${REPARSE_PATH}/${encodeURIComponent(id)}/cancel`,
    { method: 'POST' },
  );
  return receiveReparseJob(job, invalidateBook, generation);
}

export async function uploadCover(
  id: string,
  file: Blob,
  filename = 'cover.png',
  generation: string | null = getAccessGeneration(),
): Promise<Book> {
  assertCurrentAccess(generation);
  const formData = new FormData();
  formData.append('file', file, filename);

  return fetchApi<Book>(
    `/api/books/${encodeURIComponent(id)}/cover`,
    { method: 'POST', body: formData },
    DEFAULT_TIMEOUT,
    { errorFallback: t('上传封面失败'), emptyError: t('上传封面成功但响应为空') },
  );
}

export async function deleteBookCover(
  id: string,
  generation: string | null = getAccessGeneration(),
): Promise<Book> {
  assertCurrentAccess(generation);
  return fetchApi<Book>(
    `/api/books/${encodeURIComponent(id)}/cover`,
    { method: 'DELETE' },
    DEFAULT_TIMEOUT,
    { errorFallback: t('移除封面失败'), emptyError: t('移除封面成功但响应为空') },
  );
}
