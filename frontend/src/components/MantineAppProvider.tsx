import type { ReactNode } from 'react';
import { MantineProvider, type MantineColorSchemeManager } from '@mantine/core';
import '@/app/styles/mantine.css';
import { useEffectiveDark } from '@/components/ThemeProvider';
import {
  mantineCssVariablesResolver,
  mantineTheme,
} from '@/lib/mantine-theme';

// Mantine reads the initial DOM scheme before applying the forced scheme.
const colorSchemeManager: MantineColorSchemeManager = {
  get: (fallback) => {
    if (typeof document === 'undefined') return fallback;
    return document.documentElement.classList.contains('dark') ? 'dark' : 'light';
  },
  set: () => {},
  subscribe: () => {},
  unsubscribe: () => {},
  clear: () => {},
};

export function MantineAppProvider({ children }: { children: ReactNode }) {
  const isDark = useEffectiveDark();

  return (
    <MantineProvider
      theme={mantineTheme}
      cssVariablesResolver={mantineCssVariablesResolver}
      colorSchemeManager={colorSchemeManager}
      forceColorScheme={isDark ? 'dark' : 'light'}
    >
      {children}
    </MantineProvider>
  );
}
