import type { ReactNode } from 'react';
import { useMantineColorScheme } from '@mantine/core';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MantineAppProvider } from '@/components/MantineAppProvider';
import { ThemeProvider } from '@/components/ThemeProvider';
import { useReaderTheme } from '@/hooks/useReaderTheme';
import { useShelfTheme } from '@/hooks/useShelfTheme';

const STORAGE_KEY = 'z-reader-theme';
const CHANGE_EVENT = 'z-reader-theme-change';
const root = document.documentElement;

function Wrapper({ children }: { children: ReactNode }) {
  return (
    <ThemeProvider>
      <MantineAppProvider>{children}</MantineAppProvider>
    </ThemeProvider>
  );
}

function dispatchStorageChange(key: string | null, area = window.localStorage) {
  const event = new StorageEvent('storage', { key });
  // The test setup replaces localStorage with a plain object, which fails Web IDL checks.
  Object.defineProperty(event, 'storageArea', { value: area });
  window.dispatchEvent(event);
}

function expectAppTheme(preset: string, dark: boolean) {
  const scheme = dark ? 'dark' : 'light';
  expect(root.dataset.readerPreset).toBe(preset);
  expect(root.classList.contains('dark')).toBe(dark);
  expect(root.dataset.mantineColorScheme).toBe(scheme);
  expect(root.style.colorScheme).toBe(scheme);
  expect(document.querySelector('meta[data-z-reader-theme-color]')?.getAttribute('content'))
    .toBe(dark ? '#111317' : '#f8f9fb');
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  root.classList.remove('dark');
  root.style.removeProperty('color-scheme');
  delete root.dataset.readerPreset;
  delete root.dataset.mantineColorScheme;
  delete root.dataset.respectReducedMotion;
  document.querySelector('meta[data-z-reader-theme-color]')?.remove();
});

describe('shared theme settings', () => {
  it('updates the app, Mantine and reader together while retaining reader settings', () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      preset: 'sepia', fontFamily: 'humanist', gap: 0, punctuationSqueeze: false,
    }));
    localStorage.setItem('mantine-color-scheme-value', 'dark');

    const { result } = renderHook(() => ({
      shelf: useShelfTheme(), reader: useReaderTheme(), mantine: useMantineColorScheme(),
    }), { wrapper: Wrapper });
    expectAppTheme('sepia', false);
    expect(result.current.mantine.colorScheme).toBe('light');
    expect(result.current.reader.getStylesheet()).toContain('background: #f3ead7 !important;');

    act(() => result.current.shelf.toggleTheme());
    expectAppTheme('dark', true);
    expect(result.current.mantine.colorScheme).toBe('dark');
    expect(result.current.reader.theme.preset).toBe('dark');
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY)!)).toEqual({
      preset: 'dark', fontFamily: 'humanist', gap: 0, punctuationSqueeze: false,
    });

    const onChange = vi.fn();
    window.addEventListener(CHANGE_EVENT, onChange, { once: true });
    act(() => result.current.reader.setTheme({ fontSize: 24 }));
    expect(onChange).toHaveBeenCalledOnce();
    expect(result.current.reader.theme.fontSize).toBe(24);
    expectAppTheme('dark', true);
    act(() => result.current.reader.setTheme({ preset: 'green' }));
    expectAppTheme('green', false);
    expect(result.current.reader.theme).toMatchObject({
      fontFamily: 'humanist', fontSize: 24, gap: 0, punctuationSqueeze: false,
    });
  });

  it('handles local and cross-tab events for reader-only changes, preset changes and clear', () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ preset: 'sepia', fontSize: 19 }));
    const { result } = renderHook(() => ({ shelf: useShelfTheme(), reader: useReaderTheme() }));

    act(() => {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ preset: 'sepia', fontSize: 21 }));
      window.dispatchEvent(new Event(CHANGE_EVENT));
    });
    expect(result.current.reader.theme.fontSize).toBe(21);
    expect(result.current.shelf.preset).toBe('sepia');

    act(() => {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ preset: 'sepia', fontSize: 23 }));
      dispatchStorageChange('unrelated');
      dispatchStorageChange(STORAGE_KEY, sessionStorage);
    });
    expect(result.current.reader.theme.fontSize).toBe(21);
    act(() => {
      dispatchStorageChange(STORAGE_KEY);
    });
    expect(result.current.reader.theme.fontSize).toBe(23);

    act(() => {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ preset: 'dark', flow: 'scrolled' }));
      dispatchStorageChange(STORAGE_KEY);
    });
    expect(result.current.shelf.isDark).toBe(true);
    expect(result.current.reader.theme).toMatchObject({ preset: 'dark', flow: 'scrolled' });

    act(() => {
      localStorage.clear();
      dispatchStorageChange(null);
    });
    expect(result.current.shelf.preset).toBe('light');
    expect(result.current.reader.theme).toMatchObject({ preset: 'light', flow: 'paginated' });
  });

  it.each(['getItem', 'setItem'] as const)('keeps the tab in sync when %s throws', (method) => {
    const saved = JSON.stringify({
      preset: 'light', fontFamily: 'humanist', fontSize: method === 'getItem' ? 18 : 19,
    });
    localStorage.setItem(STORAGE_KEY, saved);
    const { result, unmount } = renderHook(() => ({
      shelf: useShelfTheme(), reader: useReaderTheme(), mantine: useMantineColorScheme(),
    }), { wrapper: Wrapper });
    const storage = vi.spyOn(window.localStorage, method).mockImplementation(() => {
      throw new DOMException('Storage unavailable', 'SecurityError');
    });

    act(() => {
      result.current.shelf.toggleTheme();
      result.current.reader.setTheme({ fontSize: 23 });
    });
    expectAppTheme('dark', true);
    expect(result.current.mantine.colorScheme).toBe('dark');
    expect(result.current.reader.theme).toMatchObject({
      preset: 'dark', fontFamily: 'humanist', fontSize: 23,
    });
    unmount();

    storage.mockRestore();
    expect(localStorage.getItem(STORAGE_KEY)).toBe(saved);
    const remounted = renderHook(() => useReaderTheme(), { wrapper: Wrapper });
    expect(remounted.result.current.theme).toMatchObject({ preset: 'dark', fontSize: 23 });
    expectAppTheme('dark', true);
  });

  it('defaults to the system color scheme when no preference is persisted', () => {
    vi.spyOn(window, 'matchMedia').mockImplementation((query) => ({
      matches: query === '(prefers-color-scheme: dark)',
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
    localStorage.clear();
    dispatchStorageChange(null);

    const { result } = renderHook(() => useShelfTheme(), { wrapper: Wrapper });
    expect(result.current.isDark).toBe(true);
    expectAppTheme('dark', true);
  });
});
