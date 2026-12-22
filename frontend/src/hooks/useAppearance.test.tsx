import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { useAppearance } from '@/hooks/useAppearance';

afterEach(() => {
  cleanup();
  localStorage.clear();
});

describe('useAppearance', () => {
  it('falls back to the legacy reader preset until an appearance is chosen', () => {
    localStorage.setItem('z-reader-theme', JSON.stringify({ preset: 'dark' }));
    const { result } = renderHook(() => useAppearance());
    expect(result.current.isDark).toBe(true);
    expect(result.current.appearance).toBe('dark');
  });

  it('stores the chosen appearance and keeps neutral reading themes aligned', () => {
    localStorage.setItem('z-reader-theme', JSON.stringify({ preset: 'light' }));
    const { result } = renderHook(() => useAppearance());
    act(() => result.current.setAppearance('dark'));
    expect(localStorage.getItem('z-reader-appearance')).toBe('dark');
    expect(JSON.parse(localStorage.getItem('z-reader-theme') ?? '{}').preset).toBe('dark');
    expect(result.current.isDark).toBe(true);
  });

  it('does not override sepia or green reading themes', () => {
    localStorage.setItem('z-reader-theme', JSON.stringify({ preset: 'sepia' }));
    const { result } = renderHook(() => useAppearance());
    act(() => result.current.setAppearance('dark'));
    expect(JSON.parse(localStorage.getItem('z-reader-theme') ?? '{}').preset).toBe('sepia');
    expect(result.current.isDark).toBe(true);
  });
});
