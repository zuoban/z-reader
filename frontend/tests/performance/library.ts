import { expect, test as base, type APIRequestContext } from '@playwright/test';

export const test = base.extend({
  storageState: process.env.Z_READER_PERF_STORAGE_STATE,
});

export async function unlockLibrary(request: APIRequestContext) {
  const login = await request.post('/api/login', {
    data: { password: 'Production-perf-12345' },
  });
  expect(login.ok(), `library login returned HTTP ${login.status()}`).toBeTruthy();
}

export async function uploadBook(
  request: APIRequestContext,
  name: string,
  mimeType: string,
  buffer: Buffer,
): Promise<string> {
  const upload = await request.post('/api/books', {
    multipart: { file: { name, mimeType, buffer } },
  });
  expect(upload.ok(), `upload for ${name} returned HTTP ${upload.status()}`).toBeTruthy();
  const book = await upload.json();
  const bookID = book.id ?? book.book?.id;
  expect(bookID).toBeTruthy();
  // A fresh Go process initializes the PDFium WebAssembly pool on the first PDF upload.
  const processingTimeout = mimeType === 'application/pdf' ? 30_000 : 5_000;
  await expect.poll(async () => {
    const response = await request.get(`/api/books/${bookID}`);
    expect(response.ok()).toBeTruthy();
    return (await response.json()).processing_state;
  }, { timeout: processingTimeout }).toBe('ready');
  return bookID;
}
