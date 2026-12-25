import { afterEach, expect, it, vi } from 'vitest';
import { localizeSection } from '@/lib/offline-download';
import {
  getOfflineBook, publishCopy, removeOfflineBook, stageCopy, updateOfflinePosition,
} from '@/lib/offline-books';
import { ACCESS_GENERATION_KEY } from '@/lib/library-access';

const token = crypto.randomUUID();

afterEach(() => {
  localStorage.clear();
  vi.unstubAllGlobals();
});

it('rewrites only the selected book’s resources without changing body text or locators', () => {
  const base = '/api/books/1/resources/';
  const urls = new Set<string>();
  const section = localizeSection({
    index: 0, char_count: 30, block_count: 1,
    html: `<p>${base}figure</p><img src="${base}pic?v=2" srcset="${base}pic?v=2 1x, ${base}hd 2x"><img src="/api/books/2/resources/private"><a href="zr:v1:sec=3">jump</a>`,
    css: `@font-face {src: url('${base}font.woff2')} .a {background:url(${base}../../private)}`,
  }, '1', token, urls);
  expect([...urls].sort()).toEqual(['font.woff2', 'hd', 'pic?v=2'].map(path => base + path));
  expect(section.html).toContain(`<p>${base}figure</p>`);
  expect(section.html).toContain(`/_zr_read/${token}/media${base}hd 2x`);
  expect(section.html).toContain('href="zr:v1:sec=3"');
  expect(section.css).toContain(`/_zr_read/${token}/media${base}font.woff2`);
});

it('keeps an existing copy while staging, isolates access and cancels pending writes on removal', async () => {
  const del = vi.fn().mockResolvedValue(true);
  vi.stubGlobal('caches', { delete: del });
  publishCopy({ id: 'a', title: 'Book', author: '', format: 'epub', token,
    paged: false, first: 0, last: 1, count: 2, bytes: 42, savedAt: 1 });
  const active = stageCopy('a', 'next');
  updateOfflinePosition('a', { cfi: 'zr:v1:sec=1', percentage: 60, updated_at: 'version', book_id: 'a', user_id: '' });
  expect(getOfflineBook('a')?.progress?.cfi).toBe('zr:v1:sec=1');
  localStorage.setItem(ACCESS_GENERATION_KEY, 'other');
  expect(getOfflineBook('a')).toBeUndefined();
  localStorage.removeItem(ACCESS_GENERATION_KEY);
  await removeOfflineBook('a');
  expect(active()).toBe(false);
  expect(getOfflineBook('a')).toBeUndefined();
  expect(del).toHaveBeenCalledWith(`z-reader-copy-v1-${token}`);
});
