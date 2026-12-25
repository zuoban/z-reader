import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useReaderHistory } from '@/hooks/useReaderHistory';
import { ACCESS_GENERATION_KEY } from '@/lib/library-access';

const position = (index: number) => ({
  cfi: `zr:v1:sec=${index}`, percentage: index, chapter: `第 ${index} 章`,
});

describe('reader history', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it('pops in reverse order, keeps prior locations on reopen and clears only this book', () => {
    const open = (id: string) => renderHook((index: number) => useReaderHistory(id, position(index)),
      { initialProps: 1 });
    const reader = open('book');
    act(() => reader.result.current.capture());
    reader.rerender(2);
    act(() => reader.result.current.capture());
    reader.rerender(3);
    const origin = reader.result.current.previous!;
    expect(origin.cfi).toBe('zr:v1:sec=2');
    act(() => reader.result.current.pop(origin));
    expect(reader.result.current.previous?.cfi).toBe('zr:v1:sec=1');
    act(() => reader.result.current.pop(origin));
    expect(reader.result.current.previous?.cfi).toBe('zr:v1:sec=1');
    reader.unmount();
    const reopened = open('book');
    expect(reopened.result.current.entries.map(item => item.cfi)).toEqual([
      'zr:v1:sec=3', 'zr:v1:sec=2', 'zr:v1:sec=1',
    ]);
    const other = open('other');
    expect(other.result.current.entries).toEqual([]);
    act(() => other.result.current.capture());
    act(() => reopened.result.current.clear());
    reopened.unmount();
    expect(open('book').result.current.entries).toEqual([]);
    expect(open('other').result.current.entries[0].cfi).toBe('zr:v1:sec=1');
  });

  it('limits retained history, partitions by access session and survives blocked storage', () => {
    const open = () => renderHook((index: number) => useReaderHistory('book', position(index)),
      { initialProps: 0 });
    const reader = open();
    for (let index = 1; index <= 52; index++) {
      reader.rerender(index);
      act(() => reader.result.current.capture());
    }
    expect(reader.result.current.entries).toHaveLength(50);
    expect(reader.result.current.entries.at(-1)?.cfi).toBe('zr:v1:sec=3');
    localStorage.setItem(ACCESS_GENERATION_KEY, 'next');
    const next = open();
    expect(next.result.current.entries).toEqual([]);
    vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('full'); });
    act(() => next.result.current.capture());
    expect(next.result.current.temporary).toBe(true);
    expect(next.result.current.previous?.cfi).toBe('zr:v1:sec=0');
    reader.unmount();
    next.unmount();
  });
});
