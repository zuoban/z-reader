import { beforeEach, describe, expect, it, vi } from 'vitest';
import { api, type ContentSearchStreamEvent } from '@/lib/api';
import {
  MAX_BOOK_SEARCH_RESULTS,
  normalizeSearchExcerpt,
  searchBookContent,
} from '../search';

describe('reader search helper', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('normalizes structured, string, and missing excerpts', () => {
    expect(normalizeSearchExcerpt({ pre: 'a', match: 'b', post: 'c' }, 'q')).toEqual({
      pre: 'a',
      match: 'b',
      post: 'c',
    });
    expect(normalizeSearchExcerpt({}, 'q')).toEqual({ pre: '', match: '', post: '' });
    expect(normalizeSearchExcerpt('Hello World!', 'world')).toEqual({
      pre: 'Hello ',
      match: 'World',
      post: '!',
    });
    expect(normalizeSearchExcerpt('İ📖 [A+b].', '[a+B]')).toEqual({
      pre: 'İ📖 ', match: '[A+b]', post: '.',
    });
    expect(normalizeSearchExcerpt('No match here', 'xyz')).toEqual({
      pre: 'No match here',
      match: '',
      post: '',
    });
    expect(normalizeSearchExcerpt('plain', '')).toEqual({
      pre: 'plain',
      match: '',
      post: '',
    });
    expect(normalizeSearchExcerpt(undefined, 'query')).toEqual({
      pre: '',
      match: 'query',
      post: '',
    });
  });

  it('returns early for blank query or pre-aborted signal', async () => {
    const spy = vi.spyOn(api, 'streamBookContentSearch');
    await expect(searchBookContent('book-1', '   ')).resolves.toEqual({
      total: 0,
      supported: true,
      truncated: false,
    });

    const controller = new AbortController();
    controller.abort();
    await expect(searchBookContent('book-1', 'hello', undefined, controller.signal)).resolves.toEqual({
      total: 0,
      supported: true,
      truncated: false,
    });
    expect(spy).not.toHaveBeenCalled();
  });

  it('streams progress, grouped results, and server truncation flag', async () => {
    vi.spyOn(api, 'streamBookContentSearch').mockImplementation(
      async (_bookId, _query, callbacks) => {
        const events: ContentSearchStreamEvent[] = [
          { type: 'progress', progress: 0.4 },
          { type: 'progress', progress: Number.NaN },
          { type: 'progress', progress: 2.5 },
          {
            type: 'results',
            section: 0,
            section_label: 'Chapter 1',
            items: [
              { cfi: '', excerpt: { pre: '', match: 'skip', post: '' } },
              { cfi: 'zr:v1:sec=0&blk=1&off=0&eblk=1&eoff=4', excerpt: { pre: 'a ', match: 'test', post: ' b' } },
            ],
          },
          {
            type: 'results',
            section: 1,
            items: [{ cfi: '', excerpt: { pre: '', match: '', post: '' } }],
          },
          { type: 'done', total: 1, truncated: true },
        ];
        for (const ev of events) {
          callbacks.onEvent(ev);
        }
      },
    );

    const progressValues: number[] = [];
    const results: Array<{ cfi: string; sectionLabel: string }> = [];

    const outcome = await searchBookContent('book-1', ' test ', {
      onProgress: (p) => progressValues.push(p),
      onResults: (items) => {
        for (const item of items) {
          results.push({ cfi: item.cfi, sectionLabel: item.sectionLabel });
        }
      },
    });

    expect(progressValues).toEqual([0.4, 0, 1]);
    expect(results).toEqual([
      { cfi: 'zr:v1:sec=0&blk=1&off=0&eblk=1&eoff=4', sectionLabel: 'Chapter 1' },
    ]);
    expect(outcome).toEqual({ total: 1, supported: true, truncated: true });
  });

  it('enforces MAX_BOOK_SEARCH_RESULTS cap and ignores events after abort', async () => {
    const controller = new AbortController();
    vi.spyOn(api, 'streamBookContentSearch').mockImplementation(
      async (_bookId, _query, callbacks) => {
        const manyItems = Array.from({ length: MAX_BOOK_SEARCH_RESULTS + 5 }, (_, idx) => ({
          cfi: `zr:v1:sec=0&blk=${idx}&off=0&eblk=${idx}&eoff=1`,
          excerpt: { pre: '', match: 'x', post: '' },
        }));
        callbacks.onEvent({ type: 'results', section: 0, section_label: 'Ch 1', items: manyItems });
        callbacks.onEvent({
          type: 'results',
          section: 1,
          section_label: 'Ch 2',
          items: [{ cfi: 'zr:v1:sec=1&blk=0&off=0&eblk=0&eoff=1', excerpt: { pre: '', match: 'x', post: '' } }],
        });
        controller.abort();
        callbacks.onEvent({ type: 'progress', progress: 1 });
        callbacks.onEvent({ type: 'done', total: MAX_BOOK_SEARCH_RESULTS + 6, truncated: false });
      },
    );

    const onProgress = vi.fn();
    const collected: unknown[] = [];
    const outcome = await searchBookContent(
      'book-1',
      'x',
      {
        onProgress,
        onResults: (batch) => collected.push(...batch),
      },
      controller.signal,
    );

    expect(collected).toHaveLength(MAX_BOOK_SEARCH_RESULTS);
    expect(onProgress).not.toHaveBeenCalled();
    expect(outcome).toEqual({
      total: MAX_BOOK_SEARCH_RESULTS,
      supported: true,
      truncated: true,
    });
  });

  it('reports skipped sections and rejects a stream that ends before completion', async () => {
    const stream = vi.spyOn(api, 'streamBookContentSearch');
    stream.mockImplementationOnce(async (_bookId, _query, callbacks) => {
      callbacks.onEvent({ type: 'done', total: 0, skipped_sections: 2 });
    });
    await expect(searchBookContent('book-1', 'test')).resolves.toMatchObject({
      total: 0, skippedSections: 2,
    });

    stream.mockImplementationOnce(async (_bookId, _query, callbacks) => {
      callbacks.onEvent({ type: 'progress', progress: 0.5 });
    });
    await expect(searchBookContent('book-1', 'test')).rejects.toThrow('书内搜索中断');
  });

  it('ignores malformed locators, non-integer counters and events after completion', async () => {
    const onResults = vi.fn();
    vi.spyOn(api, 'streamBookContentSearch').mockImplementation(async (_id, _query, callbacks) => {
      const excerpt = { pre: '', match: 'ok', post: '' };
      callbacks.onEvent({ type: 'results', items: [{ cfi: 'unknown', excerpt }] });
      callbacks.onEvent({ type: 'done', skipped_sections: 2.5 });
      callbacks.onEvent({ type: 'results', items: [{ cfi: 'zr:v1:page=0', excerpt }] });
      callbacks.onEvent({ type: 'done', skipped_sections: 1, truncated: true });
    });
    await expect(searchBookContent('id', 'ok', { onResults })).resolves.toEqual({
      total: 0, supported: true, truncated: false,
    });
    expect(onResults).not.toHaveBeenCalled();
  });

  it('does not normalize excerpts beyond the result limit', async () => {
    const extra = vi.fn(() => ({ pre: '', match: 'x', post: '' }));
    vi.spyOn(api, 'streamBookContentSearch').mockImplementation(async (_id, _query, callbacks) => {
      const item = { cfi: 'zr:v1:sec=1', excerpt: { pre: '', match: 'x', post: '' } };
      callbacks.onEvent({
        type: 'results',
        items: [
          ...Array.from({ length: MAX_BOOK_SEARCH_RESULTS }, () => item),
          { cfi: item.cfi, get excerpt() { return extra(); } },
        ],
      });
      callbacks.onEvent({ type: 'done' });
    });
    await expect(searchBookContent('id', 'x')).resolves.toMatchObject({
      total: MAX_BOOK_SEARCH_RESULTS, truncated: true,
    });
    expect(extra).not.toHaveBeenCalled();
  });
});
